---
title: 'Tools without throw, middleware without hook soup'
description: 'How defineTool, .aroundTool, .on, and progressive promptParts turn tool failures into values, lift Effect service dependencies covariantly, and preserve KV prompt caches.'
pubDate: 2026-12-23
tags: [effect, agents, typescript]
series:
  name: 'Free-algebra agents, from scratch'
  order: 3
---

In [Part 2](/posts/generators-as-free-algebras/), we built a twelve-line `[Symbol.iterator]` helper (`FreerOp`) that lets an ordinary `function*` generator yield pure step instructions while keeping exact per-step TypeScript inference.

That solved the **turn loop**. Now look at everything *around* the loop in a real application:

- **Tools** that validate inputs, ask for human approval, read or write files, emit rich UI tables, and fail in domain-meaningful ways.
- **Interceptors** that enforce domain rules (like a math tutor's hint tier or a workspace's path jail) and track per-turn state.
- **Observers** that stream deltas and telemetry to browsers or OTLP collectors without risking the turn if a socket drops.
- **Domain prompt playbooks** that appear only when relevant without invalidating your model provider's KV prompt cache.

In `@xandreed/sdk` `0.29.0`, every single one of those pieces uses the exact same zero-`throw`, zero-cast Freer generator pattern. Let's look under the hood of each one.

## 1. `defineTool`: failures, approvals, and UI views are values

Compare a typical `async` tool handler with Efferent's `defineTool`:

```ts title="define-tool-example.ts"
import { Schema } from "effect"
import { defineTool, Files, ViewId } from "@xandreed/sdk"

export const saveSummary = defineTool("saveSummary", {
  description: "Write a markdown summary into notes/ and preview a card for the reader.",
  parameters: Schema.Struct({
    slug: Schema.String,
    markdown: Schema.String,
  }),
  success: Schema.Struct({ path: Schema.String, bytes: Schema.Number }),
  failure: Schema.String,
  execute: function* ({ slug, markdown }, ctx) {
    if (!/^[a-z0-9-]+$/.test(slug)) {
      return yield* ctx.fail("Slug may contain only lowercase letters, digits, and hyphens.") // [!code highlight]
    }

    const path = `notes/${slug}.md`
    const decision = yield* ctx.approve({ // [!code highlight]
      category: "notes.write",
      action: `write ${path}`,
      detail: `${markdown.length} chars`,
    })
    if (decision._tag === "Refused") {
      return yield* ctx.fail(`Write not approved: ${decision.message}`)
    }

    const written = yield* ctx.portResult(Files, (files) => files.write(path, markdown)) // [!code highlight]
    if (written._tag === "Failure") {
      return yield* ctx.fail(`Could not write ${path}: ${written.failure.message}`)
    }

    yield* ctx.emitView(ViewId.make(`note:${slug}`), { // [!code highlight]
      _tag: "Card",
      title: path,
      body: markdown.slice(0, 160),
    })

    return { path, bytes: markdown.length }
  },
})
```

Read `saveSummary` top to bottom:

- **Zero `throw`, zero `try/catch`, zero `async/await`.** An invalid slug calls `yield* ctx.fail(...)`, which yields a `{ _tag: "FailTool", failure }` packet. Under the hood, `defineTool` sets `failureMode: "return"` on the compiled Effect AI `Tool`, so Tier 2 (`interpretAgent`) records a structured `conversation.tool.result` with `isFailure: true` in the journal. The turn does not crash; the model reads the message on the next step and fixes the slug.
- **Human approvals fold from the journal.** `yield* ctx.approve(...)` checks standing grants already recorded in the conversation (`grantsOf(journal)`) and otherwise asks the `Approval` port under `CurrentTurn`, returning `{ _tag: "Approved" } | { _tag: "Refused", message }` as a plain union value.
- **UI views cost zero prompt tokens.** `yield* ctx.emitView(...)` appends a `ui`-tagged `plugin.render.view` record to the turn's journal. Browser feeds and `result.views` (`viewsOf(journal)`) render the card live, while `Memory.context` skips `ui`-tagged records completely — verified by `stepBackendConformance`'s `view-orthogonality` check.

### How `ctx.port(Files, ...)` lifts Effect requirements without casts

Notice something subtle about `saveSummary`: we never wrote a manual `dependencies: [Files, Approval]` array! Yet look at the inferred type of `saveSummary`:

```ts
DefinedFreerTool<"saveSummary", ..., Files | Approval>
```

If you put `saveSummary` in an `agent("writer").init({ tools: [saveSummary] })` and forget to provide `Files` or `Approval` when running `interpretAgent`, **TypeScript refuses to compile and names the missing service.**

Getting TypeScript to collect Effect service requirements across heterogeneous `yield*` calls in a `function*` generator takes one neat variance trick (`contracts/engine/freer.entity.ts`). When a generator has multiple `yield*` expressions, TypeScript forms the **union** of every yielded packet type (`Packet1 | Packet2`). If `Req` sat in a contravariant input position (like `(ctx: Context<Req>) => void`), `Packet1 | Packet2` would intersect `Req` instead of unioning it!

So `RunEffectPacket<out Req>` carries `Req` covariantly through a phantom `out` carrier while keeping its continuation encapsulated:

```ts title="packages/sdk/src/contracts/engine/freer.entity.ts"
export declare const FreerReqTypeId: unique symbol

export interface FreerReqCarrier<out Req> {
  readonly [FreerReqTypeId]?: () => Req // covariant `out` position! // [!code highlight]
}

export interface RunEffectPacket<out Req = never> extends FreerReqCarrier<Req> {
  readonly _tag: "RunEffect"
  readonly label: string
  readonly run: (turnOpt: Option.Option<RunningTurn>) => Effect.Effect<void, unknown, Req>
}

export type ReqOfPacket<P> =
  [P] extends [never] ? never
  : 0 extends 1 & P ? never
  : [unknown] extends [P] ? never
  : P extends FreerReqCarrier<infer R> ? ([unknown] extends [R] ? never : R)
  : never
```

Because `Req` appears only in covariant (`out`) positions, yielding `ctx.approve(...)` (`RunEffectPacket<Approval>`) and `ctx.portResult(Files, ...)` (`RunEffectPacket<Files>`) in the same generator produces `RunEffectPacket<Approval> | RunEffectPacket<Files>`, and `Exclude<ReqOfPacket<Yielded>, CurrentTurn>` extracts `Files | Approval` automatically.

And if you already have stock Effect AI `Toolkit`s (such as `workspaceTools` from `@xandreed/sdk`), you don't have to rewrite a thing: `.init({ tools: [saveSummary], toolkit: workspaceTools })` (or `freerToolkit([saveSummary])` in standalone loops) merges both worlds seamlessly.

## 2. `.aroundTool`: onion middleware instead of priority numbers

In [Part 1](/posts/free-algebra-agents-why/), we watched integer-priority hooks (`onBeforeTool` at priority 10 vs. priority 100) leak unapproved tool calls to an SSE socket and crash turns.

Functional programming replaces mutable hook arrays with **Kleisli middleware** — an intimidating name for a simple pattern every Express or Koa developer has used, upgraded with pure values and static types:

> Each `.aroundTool` interceptor wraps the inner pipeline like an onion (`outer(inner(tool))`). It receives `(call, next, ctx)`, can short-circuit before calling `yield* next()` by returning `ctx.refuse("...")`, or can inspect `const out = yield* next()` on the way back out and update immutable per-turn state.

Here is a real two-layer onion from a Socratic tutor:

```ts title="onion-interceptors.ts"
const tutor = agent("algebra-tutor")
  .init({
    tools: [giveHint, checkEquation],
    prompts: { system: "Guide the student without giving away the final answer." },
    // Per-turn immutable state initialized once at turn start:
    setup: function* ({ request }) {
      return {
        allowedTier: 1 as 1 | 2 | 3,
        attempts: 0,
        topic: request.includes("quadratic") ? "quadratic" : "linear",
      }
    },
  })
  // Inner layer: audit timing & attempt counter across ALL tools
  .aroundTool(function* (_call, next, ctx) {
    yield* ctx.state.update((s) => ({ ...s, attempts: s.attempts + 1 }))
    return yield* next()
  }, { label: "count-attempts" })
  // Outer layer: targeted specifically at "giveHint" — `call.params` is statically narrowed!
  .aroundTool("giveHint", function* (call, next, ctx) {
    const state = yield* ctx.state.get
    if (call.params.tier > state.allowedTier) { // [!code highlight]
      // Pure value refusal — `inner` ("count-attempts") and `giveHint` NEVER run!
      return ctx.refuse(`Ask a tier ${state.allowedTier} question before unlocking tier ${call.params.tier}.`) // [!code highlight]
    }
    const outcome = yield* next()
    if (outcome._tag === "Executed" && state.allowedTier < 3) {
      yield* ctx.state.update((s) => ({ ...s, allowedTier: (s.allowedTier + 1) as 1 | 2 | 3 }))
    }
    return outcome
  }, { label: "tier-gate" })
  .loop(reactLoop({ maxSteps: 6 }))
```

Three engineering guarantees fall out of this design:

1. **Deterministic outside-in order (`outer → inner → handler → inner → outer`).** Because `"tier-gate"` was attached *after* `"count-attempts"`, `"tier-gate"` wraps `"count-attempts"`. When the model prematurely requests Tier 2 on Step 1, `"tier-gate"` returns `ctx.refuse(...)` immediately — `"count-attempts"` does not increment `attempts`, and `giveHint` never executes (`stepBackendConformance`'s `kleisli-outside-in` check asserts the exact call trace `["outer:in", "outer:refused", "outer:in", "inner:in", "handler", "inner:out", "outer:out"]`).
2. **Narrowed tool parameters.** Passing `"giveHint"` (or `["giveHint", "revealStep"]`) as the first argument to `.aroundTool` narrows `call.params` to the exact decoded schema of those tools.
3. **Immutable `Ref`-backed turn state.** `ctx.state.get` and `ctx.state.update(...)` yield atomic `StateOpPacket` transitions against a turn-local Effect `Ref<State>`, returned on `result.state` when the turn finishes. No shared mutable object can be half-mutated across concurrent tool calls.

The same `.aroundPrompt`, `.aroundInfer`, and `.aroundSubturn` onion wrappers sit around prompt assembly, model calls, and child sub-agents.

## 3. `.on(...)`: passive observers that cannot break a turn

What about metrics, live UI status chips, or debug logs? Those aren't middleware — nobody wants a return value from them, and they should **never** be able to alter control flow or kill an active turn.

In category theory, if an agent loop produces state transitions, a passive event sink (`State → void`) is a **coalgebraic observer**. In TypeScript, `.on(event, handler)` enforces two rules — one at compile time, one at runtime:

```ts title="fault-isolated-observers.ts"
const observedTutor = tutor
  .on("TextDelta", ({ delta }) =>
    Effect.sync(() => process.stdout.write(delta)),
  )
  .on("ToolFinished", ({ toolName, outcome, durationMs }) =>
    Metrics.recordTool(toolName, outcome, durationMs), // if Metrics throws or fails, the turn STILL succeeds! // [!code highlight]
  )
```

- **Compile-time read-only guard (`ForbidCurrentTurn<R>`):** If an `.on(...)` handler tries to yield `CurrentTurn` to secretly append records to the open turn's journal, TypeScript rejects the handler with:
  `"Observers (.on) are passive co-algebraic sinks and cannot require CurrentTurn; use .aroundTool or .loop instead"`.
- **Runtime fault isolation:** `interpretAgent` runs every `.on(...)` callback inside `Effect.ignoreCause({ log: "Warn", ... })`. A broken WebSocket or timed-out metrics sink logs a warning and **never** aborts the user's turn.

## 4. Progressive `promptParts`: domain playbooks without busting KV caches

Remember **Crack 2** from [Part 1](/posts/free-algebra-agents-why/): dynamically concatenating domain instructions onto `systemPrompt` (`ctx.systemPrompt += SQL_PLAYBOOK`) alters token 0 of the conversation, destroying 90%+ KV prompt-cache hit rates on Anthropic and OpenAI ([Prompt caching is a design property](/posts/prompt-caching/)).

Efferent solves this with `definePromptPart` and `promptParts`:

```ts title="progressive-prompt-parts.ts"
import { agent, definePromptPart, promptParts, reactLoop } from "@xandreed/sdk"

const proofsPlaybook = definePromptPart({
  id: "proof-rubric",
  summary: "Step-by-step deduction rules when the student asks to prove a theorem.",
  instructions: "Cite the axiom or theorem used on every line; ask the student to justify leaps.",
  // Auto-matched from conversation history + current request before Step 1:
  match: ({ request }) => /\b(prove|proof|irrational)\b/i.test(request), // [!code highlight]
})

const counterexamplePlaybook = definePromptPart({
  id: "socratic-counterexamples",
  summary: "Small-number counterexample prompts when a student proposes a false identity.",
  instructions: "Pick a=2, b=3 and ask the student to evaluate both sides before explaining why.",
  // No `match`: stays out of context as a 1-line summary until the model calls `loadPromptPart`!
})

const geometryTutor = agent("geometry-tutor")
  .init({
    prompts: {
      system: "You are a patient math tutor.", // 100% byte-stable across every turn! // [!code highlight]
      parts: promptParts([proofsPlaybook, counterexamplePlaybook]),
    },
  })
  .loop(reactLoop({ maxSteps: 5 }))
```

Watch what `interpretAgent` sends to the model:

1. **The `system` message never changes.** `"You are a patient math tutor."` and the entire prior conversation prefix remain byte-for-byte identical from Turn 1 through Turn 50.
2. **Matched parts attach at the prompt tail.** When the student asks *"Help me prove $\sqrt{2}$ is irrational"*, `proofsPlaybook.match` fires and attaches `"proof-rubric"` inside a transient tail `[Host note: ...]` right at the hot end of the prompt.
3. **Unloaded parts cost one line until requested.** `"socratic-counterexamples"` appears only as its one-line `summary`, alongside an automatically offered `loadPromptPart` tool (`SentWhole`). If the student later writes $(a + b)^2 = a^2 + b^2$, the model calls `loadPromptPart({ part: "socratic-counterexamples" })` mid-turn to pull the full playbook into the conversation on demand.

## Next: four backends for one untouched `AgentSpec`

We now have a complete Tier 1 `AgentSpec`: pure step topology, zero-`throw` `defineTool` definitions with covariantly inferred service ports, outside-in `.aroundTool` guards, fault-isolated `.on` observers, and cache-preserving `promptParts`.

In [Part 4](/posts/one-agent-four-step-backends/), we will run **one untouched `AgentSpec`** across four radically different Tier 3 `StepBackend` layers — fenced Postgres journals, crash-recovering step checkpoints, a foreign Promise SDK driver, and a `< 0.2ms` counterfactual time-travel simulator — and prove every backend equivalent with `stepBackendConformance`.

## What it costs

- **Explicit failure schemas beat catch-all exceptions, at the price of naming them.** When `failure` is omitted, `defineTool` defaults to `Schema.String` and converts unexpected port failures into clean message strings; when callers or `.aroundTool` guards want structured error tags, declaring `failure: MyToolFailureSchema` takes three extra lines up front.
- **Turn state (`ctx.state`) is scoped to one turn.** That keeps `.aroundTool` guards fast and sidecar-free; state that must survive across turns, page reloads, or conversation branches (`Sessions.fork`) belongs in the journal via `step.recordNote({ kind: "draft", draft })` or a `storedEvent` fold, just like `grantsOf` and `viewsOf`.