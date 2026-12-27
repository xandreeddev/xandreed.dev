---
title: 'One agent spec, four backends: Postgres, crash-replay, foreign SDKs, and time-travel'
description: 'Why Effect 4 sits in the middle runtime (Tier 2), and how one untouched AgentSpec runs across native journals, durable step checkpoints, foreign Promise drivers, and a sub-millisecond counterfactual simulator.'
pubDate: 2026-12-24
tags: [effect, agents, architecture, evals]
series:
  name: 'Free-algebra agents, from scratch'
  order: 4
---

Across the first three parts of this series, we saw [why async-loop agents crack under production requirements](/posts/free-algebra-agents-why/), [how twelve lines of `[Symbol.iterator]` turn `function*` generators into a typed free algebra](/posts/generators-as-free-algebras/), and [how `defineTool`, `.aroundTool`, `.on`, and `promptParts` eliminate `throw` and hook soup](/posts/errors-as-values-and-kleisli-middleware/).

Now it is time to collect the payoff.

Why did we go to the trouble of keeping `AgentSpec` completely disconnected from storage and model streaming? Because once your agent is pure Tier 1 data, you can put **Effect 4 in the middle runtime (Tier 2)** and swap **any execution engine underneath (`StepBackend`, Tier 3)** without editing a single tool, skill, prompt part, UI view, or `.aroundTool` guard.

## Why Effect 4 sits in Tier 2 (`interpretAgent`)

A natural question when people first see Efferent's 3-tier architecture ([ADR 0053](https://xandreeddev.github.io/efferent/docs/decisions/)) is: *"Why not translate `AgentSpec` directly into each backend? Why have a Tier 2 middle runtime in Effect?"*

Because there are five hard runtime jobs you want **implemented once, tested once, and guaranteed identically** no matter which backend executes the raw steps:

1. **Structured fiber supervision & `Scope` finalizers.** Opening a turn claims a resource that *must* close cleanly on completion, error, timeout, or user cancellation (`AbortSignal`).
2. **Outside-in `.around*` chains and fault-isolated `.on` observers.** An external Promise SDK shouldn't get to decide whether your `"tier-gate"` interceptor runs in the right order or whether a broken telemetry callback crashes the turn.
3. **Deterministic parallel tool ordering (`Law D3`).** When `step.executeTools(calls, { concurrency: 4 })` runs four read tools in parallel and tool #3 finishes before tool #1, Tier 2 still commits their `ToolResult` records in exact `calls[0], calls[1], calls[2], calls[3]` order so prompt history stays deterministic and cache-stable.
4. **Progressive `skills` and `promptParts` folding.** Computing which skill tools are unlocked (`loadedOf(records)`) and which `promptParts` belong in the tail `[Host note: ...]` happens in Tier 2, so even a 20-line foreign Promise driver gets progressive disclosure for free.
5. **Hierarchical sub-agent budgets (`step.subturn` + `makeScopedModelSpend`).** When a `customLoop` spawns a `"child"` or `"branch"` sub-agent with `budgetUsd: 0.05`, Tier 2 carves a child spend scope out of the parent's `ModelSpend` ledger. If the sub-agent hits five cents, it returns `{ outcome: "budget-exhausted" }` as a **value** — sibling subturns and the parent synthesis step keep running instead of crashing the whole request!

All Tier 3 has to implement is one small `Context.Service` port: **`StepBackend`**.

## One `AgentSpec`, four `StepBackend` layers

Take a single domain agent — say, `releaseReviewer`, equipped with `defineTool` tools, progressive `skills`, `promptParts`, `ctx.emitView` cards, and `.aroundTool` safety guards — and look at the four stock `StepBackend` adapters shipped in `@xandreed/sdk` `0.31.0`:

### 1. `nativeStepBackend` (and `plannedStepBackend`) — production kernel stack

```ts title="adapter-a-native.ts"
import { Effect, Layer } from "effect"
import { kernel, modelSpendMemory } from "@xandreed/core"
import { interpretAgent, nativeStepBackend, sessions, summaryMemory, withOwnedKnowledgeByMeaning } from "@xandreed/sdk"
import { anthropicModel, erasablePostgresJournal, postgresVectors } from "@xandreed/sdk/node"

const prodTurn = interpretAgent(releaseReviewer, {
  session: conversationId,
  message: "Audit the migration diff in PR #412.",
}).pipe(Effect.provide(nativeStepBackend))
```

`nativeStepBackend` executes steps directly over Efferent's fenced `Sessions` journals (`erasablePostgresJournal`, `sqliteJournal`, `directoryJournal`, or browser `webStorageJournal`), `Memory` wrappers (`summaryMemory`, `withOwnedKnowledgeByMeaning`), two-phase `ModelSpend` holds (`plannedStepBackend`), `modelAnswer`, and `callTool`.

### 2. `durableReplayStepBackend` — crash recovery without re-billing or duplicate side effects

What if a Kubernetes pod gets evicted on Step 4 of an 8-step agent run after the model already ran two expensive queries and posted a comment?

Instead of rewriting your agent inside a proprietary workflow DSL (`workflow.sleep`, special proxy imports, deterministic bundler sandboxes), you wrap `durableReplayStepBackend({ runId })` around **any** `StepBackend`:

```ts title="adapter-b-durable-replay.ts"
import { Layer } from "effect"
import {
  durableReplayStepBackend,
  DurableRunId,
  inMemoryStepCheckpoints,
  interpretAgent,
  nativeStepBackend,
} from "@xandreed/sdk"

const durableBackend = durableReplayStepBackend({
  runId: DurableRunId.make("review-pr-412-attempt-1"),
}).pipe(
  Layer.provide(nativeStepBackend),
  Layer.provide(inMemoryStepCheckpoints()), // or a Postgres/SQLite StepCheckpointStore! // [!code highlight]
)

const resumableTurn = interpretAgent(releaseReviewer, {
  message: "Audit the migration diff in PR #412.",
}).pipe(Effect.provide(durableBackend))
```

At every `Infer` and `ExecuteTools` boundary, Tier 2 computes a deterministic FNV-1a **`opFingerprint`** over the step index, opcode, prompt/tool inputs, and call parameters, and saves a receipt (`CommittedInferReceipt` / `CommittedToolsReceipt`) in `StepCheckpointStore`.

When a restarted worker resumes `review-pr-412-attempt-1`:

- Steps 1–3 hit `StepCheckpointStore`, verify `hit.opFingerprint === input.opFingerprint`, replay their exact stored records in memory with **zero LLM calls and zero duplicate tool executions**, and resume live IO at Step 4.
- If someone accidentally introduced nondeterminism into a `customLoop` so Step 2 now asks for different tools than it did before the crash, `durableReplayStepBackend` catches the mismatch immediately and fails with `AgentEngineError({ reason: "ReplayDiverged" })` rather than silently corrupting state.

### 3. `promiseForeignStepBackend` — run on external SDKs and benchmark fairly in `@xandreed/evals`

Suppose you want to run `releaseReviewer` over an external `async`/`await` driver (Vercel AI SDK, LangGraph, an internal enterprise gateway, or an MCP host) — or benchmark Efferent's native stack head-to-head against a foreign runtime inside `@xandreed/evals` without rewriting a single tool:

```ts title="adapter-c-foreign-promise.ts"
import { Effect } from "effect"
import { interpretAgent, promiseForeignStepBackend } from "@xandreed/sdk"

const foreignLayer = promiseForeignStepBackend(async (req) => {
  // `req.tools` are already bridged to JSON Schema + async execute(params, { signal })!
  // `req.signal` aborts automatically if Effect times out or interrupts the turn fiber! // [!code highlight]
  return await externalSdkStep({
    system: req.system,
    messages: req.messages,
    tailNote: req.tailNote,
    tools: req.tools,
    toolChoice: req.toolsCallable ? "auto" : "none",
    signal: req.signal,
    onTextDelta: req.onText,
  })
})

const onForeignRuntime = interpretAgent(releaseReviewer, {
  message: "Audit the migration diff in PR #412.",
}).pipe(Effect.provide(foreignLayer))
```

Even better: when `Sessions` is present in the Effect context around `foreignStepBackend`, it reads and writes **that exact `Sessions` journal**. You can run Turn 1 on `nativeStepBackend`, swap to `promiseForeignStepBackend` for Turn 2 on the same `sessionId`, and swap back on Turn 3 without losing a single message, skill unlock, approval grant, or UI view.

In `@xandreed/evals`, that makes engine benchmarking genuinely scientific: both candidate `A` (`nativeStepBackend`) and candidate `B` (`promiseForeignStepBackend`) run the **identical `releaseReviewer` value**, so your paired Wilson score intervals measure the execution backend rather than accidental differences between two tool implementations.

### 4. `simulateAgent` — `< 0.2ms` zero-IO simulation and counterfactual time-travel

Finally, because `releaseReviewer` needs zero sockets or databases to step, `simulateAgent` runs full multi-step scenarios in under `0.2 milliseconds` — and returns `trace.forkAtStep(k, ...)` so tests can rewind to Step $k$, inject a counterfactual tool failure, and assert that `.aroundTool` state invariants still hold:

```ts title="adapter-d-counterfactual-simulator.ts"
import { Effect } from "effect"
import { simulateAgent } from "@xandreed/sdk"

const program = Effect.gen(function* () {
  const trace = yield* simulateAgent(mathTutor, {
    message: "Solve 2x + 5 = 17",
    rules: [
      { _tag: "CallTools", calls: [{ id: "c1", name: "giveHint", params: { tier: 1, hint: "Subtract 5." } }] },
      { _tag: "CallTools", calls: [{ id: "c2", name: "giveHint", params: { tier: 2, hint: "Divide by 2." } }] },
      { _tag: "Answer", text: "Now divide 12 by 2!" },
    ],
  })
  // Happy path unlocked tier 3:
  // trace.result.state.allowedTier === 3

  // Counterfactual branch: rewind to Step 2 and inject a failure on `giveHint`!
  const alternate = yield* trace.forkAtStep(2, { // [!code highlight]
    injectToolFailure: { tool: "giveHint", error: "Spoiler checker timed out" }, // [!code highlight]
    nextRules: [{ _tag: "Answer", text: "Let's stay on tier 1 for a moment." }],
  })
  // Because Step 2 failed, `allowedTier` stayed at 2 instead of advancing to 3!
  // alternate.state.allowedTier === 2
})
```

Five hundred counterfactual branches run in under a tenth of a second in `bun test`, with zero flakiness and zero API keys.

## Trust, verified: the 7-check `stepBackendConformance` kit

Claiming four backends are interchangeable means nothing unless a machine can catch a backend that cheats.

In `@xandreed/sdk`, `stepBackendConformance` (`contracts/engine/step-backend.conformance.ts`) turns Tier 1 and Tier 2's algebraic laws into **seven runnable checks** that every `StepBackend` must pass:

1. **`direct-answer`** — streams text deltas, preserves the base `system` prompt, fires `.on()` observers in order, and completes in 1 step.
2. **`kleisli-outside-in`** — composes `.aroundTool` outside-in (`outer(inner(tool))`) and records `ctx.refuse(...)` values as failed tool results without throwing.
3. **`parallel-pair-order`** — runs concurrent tool calls (`concurrency: 3`) where call 3 finishes fastest and call 1 slowest, proving `ToolResult` records still commit in `calls[0..2]` order.
4. **`view-orthogonality`** — proves `EmitView` / `ctx.emitView` folds last-write-wins into `result.views` while adding **zero tokens** to model prompts.
5. **`progressive-prompts`** — proves matched `promptParts` attach at the prompt tail without mutating `system`, and `loadPromptPart` unlocks unloaded parts mid-turn.
6. **`step-cap-courtesy`** — proves hitting `maxSteps` sends `[Host note: ...]` with `toolChoice: "none"` (`toolsCallable === false`) and exits with `"step-cap"`.
7. **`multi-turn`** — proves conversation history survives across turns when `result.session` is passed back.

Just like `journalStorageConformance`, `stepBackendConformance` is tested in CI against broken mutant backends (for instance, a backend that commits parallel tool results in completion order rather than `calls[]` order) to prove each check fails on the exact bug it names.

You don't even have to install Node or Bun to watch that happen: open **[Lesson 21: Portable agents](https://xandreeddev.github.io/efferent/learn/portable-agents/)** in your browser, press **Run kit**, swap `engine.ts` from `nativeStepBackend` to `promiseForeignStepBackend` or `durableReplayStepBackend` with one click, and break `parallel-pair-order` live in the tab.

## Next: from one portable agent to an organization SDK

Running one `AgentSpec` across four backends solves portability for a single agent. What happens when **several teams** need to share stateful guardrails without colliding on turn `State`, stage multi-phase verify-and-harvest statecharts without busting KV prompt caches, enforce non-bypassable SOC2 ceilings outside `.replaceDefaults()`, and hot-bind visual Studio blueprints from Postgres with zero `unknown` in Effect's `R` channel?

In **[Part 5: Capabilities, staged flows, and minting your own agent SDK](/posts/capabilities-staged-flows-and-agent-sdks/)**, we scale this exact 10-opcode step algebra across an entire organization with `defineCapability`, `flow()` + `P.*`, and `createAgentSdk`.

## What it costs

- **Foreign drivers only control what `StepBackend` delegates.** When you run an `AgentSpec` over `promiseForeignStepBackend`, Tier 2 owns prompt-part tail notes, `.aroundTool` guards, and tool execution callbacks, while your foreign `async (req) => ...` function owns model transport and step telemetry. If you tried to hide secret agent loops *inside* the foreign driver behind `generateStep`, `durableReplayStepBackend` and `inspectAgent` wouldn't see those hidden inner steps — keep one `generateStep` equal to one model turn.
- **Two abstraction levels exist in `@xandreed/sdk`, on purpose.** Beginners sometimes ask whether they should learn `modelAnswer` + `callTool` or `agent(...)` + `interpretAgent`. The answer is that `nativeStepBackend` is ~200 lines written directly over `modelAnswer` and `callTool`! [All 22 browser lessons](https://xandreeddev.github.io/efferent/learn/) (up through [Lesson 22: Capabilities, staged flows, and your own SDK](https://xandreeddev.github.io/efferent/learn/enterprise-sdk/)) author agents with `agent(...)` and `defineTool` so specifications stay portable from day one, while [The guide](https://xandreeddev.github.io/efferent/docs/guide/) documents both the declarative `AgentSpec` tier and the raw kernel primitives underneath it.