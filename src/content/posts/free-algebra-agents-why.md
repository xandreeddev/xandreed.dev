---
title: 'Why your agent should be data, not an async loop'
description: 'Start with a thirty-line while loop and try/catch; watch four production requirements tear it apart; and meet the oldest functional trick for separating what an agent asks for from how it runs.'
pubDate: 2026-12-21
tags: [agents, effect, typescript, architecture]
series:
  name: 'Free-algebra agents, from scratch'
  order: 1
---

Every engineer's first agent looks almost identical. You have a model client, two or three tools, and an `async` function with a `for` loop and a `try/catch`:

```ts title="first-draft-agent.ts"
async function runTutor(userMessage: string, state: TutorState) {
  const messages = [{ role: "system", content: state.systemPrompt }, ...state.history, { role: "user", content: userMessage }]

  for (let step = 1; step <= 5; step++) {
    const reply = await openai.chat(messages, tools)
    messages.push(reply.message)
    if (reply.toolCalls.length === 0) return reply.text

    for (const call of reply.toolCalls) {
      try {
        if (call.name === "giveHint" && call.args.tier > state.allowedTier) {
          throw new Error(`Ask a tier ${state.allowedTier} question first.`) // [!code highlight]
        }
        const out = await tools[call.name].execute(call.args)
        messages.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(out) })
      } catch (err) {
        messages.push({ role: "tool", toolCallId: call.id, content: `Error: ${String(err)}` })
      }
    }
  }
  return "Stopped after 5 steps."
}
```

For a weekend prototype, there is nothing wrong with those twenty-four lines. Control flow is right in front of you. There is no framework, no lifecycle diagram, and no category theory.

Then the prototype becomes a real product — say, an interactive math tutor, a canvas studio director, or a sandboxed pull-request reviewer — and **four specific requirements** show up one after another. Watch what each one does to that `async` loop.

## Crack 1: `throw` conflates domain refusals with broken code

Look at the highlighted `throw` inside `runTutor`:

```ts
if (call.name === "giveHint" && call.args.tier > state.allowedTier) {
  throw new Error(`Ask a tier ${state.allowedTier} question first.`)
}
```

Nothing *broke* here. The model asked for a Tier 3 hint before trying Tier 1, and your domain rule refused the request so the model can read the refusal and ask a simpler sub-question on the next step. That refusal is **conversation data**, no different from a tool returning `{ found: false }`.

Using `throw` for it mixes three completely different events into one untyped `catch (err)` bucket:

1. **Expected domain refusals** (*"Tier 3 isn't unlocked yet"*, *"User clicked Refuse on the file-write prompt"*, *"Cannot divide by zero"*) — the model should read a clean message and continue the turn.
2. **Infrastructure failures** (*429 rate limit*, *Postgres connection dropped*, *OAuth token expired*) — the runtime should retry, fail over, or abort the turn cleanly without feeding stack garbage to the LLM.
3. **Actual bugs** (`TypeError: Cannot read properties of undefined`) — a defect your telemetry needs to flag loudly.

Once `throw` is your control flow, every wrapper around tool execution has to guess which kind of exception just flew past it. Worse, TypeScript's signature for `execute(args): Promise<Result>` says nothing about what can be thrown or which services (`Files`, `Approval`, `SpoilerChecker`) the tool secretly reaches out for.

## Crack 2: Lifecycle hook soup and silent prompt-cache destruction

Next come cross-cutting concerns. Product wants live token metering over SSE, an undo checkpoint before any canvas mutation, human approval before writing outside `notes/`, and extra domain instructions whenever the user asks about SQL migrations.

In most agent frameworks, you reach for lifecycle hooks:

```ts title="hook-soup-antipattern.ts"
const fragileAgent = createAgent({
  tools: [readFile, writeFile, runTests],
  hooks: [
    {
      priority: 10, // magic integer because hooks share mutable ctx
      async onBeforeTool(ctx) {
        sse.send({ tool: ctx.name, args: ctx.args }) // fires BEFORE priority-100 approval!
        if (sse.closed) throw new Error("SSE socket closed") // UI disconnect kills the turn!
      },
    },
    {
      priority: 100,
      async onBeforeModel(ctx) {
        // Mutating systemPrompt mid-session invalidates 100% of your provider's KV prompt cache!
        if (ctx.lastMessage.includes("migration")) {
          ctx.systemPrompt += `\n${SQL_MIGRATION_PLAYBOOK}` // [!code highlight]
        }
      },
    },
  ],
})
```

Every line of that configuration hides a production incident:

- **Priority integers don't compose.** Hook 10 broadcasts tool arguments to the browser *before* Hook 100 checks whether the call is even permitted.
- **Passive observers aren't isolated from active control flow.** A dropped browser SSE socket inside a telemetry callback throws an exception that aborts an expensive turn.
- **Mutating `systemPrompt` destroys prompt caching.** Anthropic and OpenAI cache prompts by exact byte prefix from token 0 ([Prompt caching is a design property](/posts/prompt-caching/)). Appending dynamic notes or timestamps to the system prompt forces the provider to re-prefill the entire conversation on every step.

## Crack 3: You cannot inspect an `async` closure before spending tokens

Suppose you run an evaluation suite or a multi-tenant server and want to answer four basic questions *before* opening a database transaction or paying for a model call:

- What is the worst-case number of model steps and sub-agent spawns this agent can make?
- Which base tools are always offered, and which progressive skills or prompt parts can unlock mid-turn?
- Which tool-guard interceptors are attached — did someone forget to attach `guardReadOnlyDocs` to the triage agent?
- If the loop is a finite workflow graph, are there any unreachable states or dead-end transitions?

When your agent is an `async function`, the answer to all four questions is **"run it and find out."** JavaScript closures are opaque black boxes. You cannot fold over an `async` function to draw its architecture diagram, audit its safety guards, or compute its worst-case dollar hold.

## Crack 4: Your domain harness is welded to one execution engine

This is the crack that triggered [ADR 0053](https://xandreeddev.github.io/efferent/docs/decisions/) (and its enterprise SDK extension in [ADR 0054](https://xandreeddev.github.io/efferent/docs/decisions/)) in [Efferent](https://github.com/xandreeddev/efferent) `0.31.0`.

Suppose you spend three months building a rich domain harness: fifteen schema-validated tools, progressive `skills` that stay out of context until needed, `ui`-tagged table and diff views, human `Approval` policies folded from the conversation journal, and per-turn state guards.

Now you want to run **that exact same agent** in four different worlds:

1. **Production Postgres cluster** — fenced multi-writer `Sessions` journals, expiring turn claims, KV-cache-preserving `Memory`, and OTLP spans.
2. **Crash-recoverable durable workflow** — if a container restarts after Step 3 of a 7-step run, Steps 1–3 replay instantly from step receipts without re-billing the LLM or running `writeFile` twice.
3. **Head-to-head framework benchmark** — run the *exact same* tools, skills, prompt parts, and `.aroundTool` guards over a foreign runtime driver (Vercel AI SDK, LangGraph, or an MCP host) inside `@xandreed/evals` so your paired comparison measures the runtime, not a re-implemented copy of your tools.
4. **Zero-IO counterfactual simulator** — step through 500 edge cases in 20 milliseconds in CI, fork at Step 2, and prove your state rollback holds when a tool refuses.

If your agent *is* an `async` function calling `openai.chat` and `postgres.append`, you don't have one agent with four backends. You have four rewrites.

## The functional move: separate the recipe from the chef

Functional programming solved this exact problem forty years ago, though it usually buries the answer under intimidating names (*free monads*, *freer algebras*, *natural transformations*).

In plain JavaScript terms, the idea takes two sentences:

> **Don't *do* the steps inside your agent. Have your agent *yield plain objects describing each step*, and hand that stream of step objects to an interpreter.**

Think of a cooking recipe versus a kitchen:

- A **recipe** is pure data: `{ op: "AssemblePrompt" }`, `{ op: "Infer", prompt }`, `{ op: "ExecuteTools", calls }`, `{ op: "Finish", text }`. It imports no Postgres driver, opens no HTTP socket, and throws no exceptions. You can print it, count its steps, lint it, or serialize its progress.
- An **interpreter** (the chef) reads one instruction object at a time, carries it out in a specific kitchen (Postgres, a replay cache, a foreign Promise driver, or an in-memory test simulator), and hands the result back so the recipe can decide the next step.

Here is why functional programmers call that instruction set an **algebra** and the recipe a **free algebra**:

- An **algebra** (specifically, an *operation signature*) is just a closed menu of allowed instructions and what each instruction returns — like the 10 step operations of an agent turn.
- **"Free"** means *uncommitted*: building the recipe applies **zero** premature interpretation. Nothing is collapsed into a `Promise` or a database write yet, so *all* structure is preserved until you choose an interpreter.

## Efferent's 3-tier split in twenty lines

In Efferent `0.31.0`, that separation is the entire high-level SDK (`@xandreed/sdk`), split cleanly into three tiers:

```ts title="three-tier-overview.ts"
import { Effect, Schema } from "effect"
import {
  agent,
  defineTool,
  inspectAgent,
  interpretAgent,
  nativeStepBackend,
  promiseForeignStepBackend,
  reactLoop,
  simulateAgent,
} from "@xandreed/sdk"

// TIER 1 · Pure Free-Algebra Authoring (zero throw, zero async/await, zero storage lock-in)
const giveHint = defineTool("giveHint", {
  description: "Give a tiered hint for the current math problem.",
  parameters: Schema.Struct({ tier: Schema.Literals([1, 2, 3]), hint: Schema.String }),
  success: Schema.String,
  execute: function* ({ tier, hint }) {
    return `Tier ${tier}: ${hint}`
  },
})

const mathTutor = agent("math-tutor")
  .init({
    setup: function* () {
      return { allowedTier: 1 as 1 | 2 | 3 }
    },
  })
  .system("Guide the student step by step.")
  .tools([giveHint])
  .aroundTool("giveHint", function* (call, next, ctx) {
    const { allowedTier } = yield* ctx.state.get
    if (call.params.tier > allowedTier) {
      return ctx.refuse(`Try a tier ${allowedTier} hint first.`) // [!code highlight]
    }
    const out = yield* next()
    if (out._tag === "Executed" && allowedTier < 3) {
      yield* ctx.state.update(() => ({ allowedTier: (allowedTier + 1) as 1 | 2 | 3 }))
    }
    return out
  }, { label: "tier-progression" })
  .use(reactLoop({ maxSteps: 6 }))

// Static zero-IO inspection BEFORE any backend or model exists:
const audit = inspectAgent(mathTutor)
// -> { topologyKind: "react", maxSteps: 6, baseTools: ["giveHint"], interceptors: { tool: ["tier-progression"], ... } }

// TIER 2 · Effect 4.0.7 Middle Runtime (interprets Tier 1 over any StepBackend)
const turn = interpretAgent(mathTutor, { message: "I'm stuck on 2x + 5 = 17." })

// TIER 3 · Pluggable StepBackends (swap the Layer, keep mathTutor 100% untouched!)
const onNativeKernel = turn.pipe(Effect.provide(nativeStepBackend))
const onForeignSdk   = turn.pipe(Effect.provide(promiseForeignStepBackend(myExternalDriver)))
const onSimulator    = simulateAgent(mathTutor, {
  message: "I'm stuck on 2x + 5 = 17.",
  rules: [
    { _tag: "CallTools", calls: [{ name: "giveHint", params: { tier: 3, hint: "x = 6" } }] },
    { _tag: "CallTools", calls: [{ name: "giveHint", params: { tier: 1, hint: "Subtract 5 from both sides." } }] },
    { _tag: "Answer", text: "Try subtracting 5 from both sides first!" },
  ],
})
```

Look back at our four cracks:

1. **Zero `throw`.** `ctx.refuse(...)` returns a typed `Refused` value; `interpretAgent` records it as a failed tool result in the journal, and on the very next step in `onSimulator` the model recovers with a Tier 1 hint.
2. **Zero hook soup.** `.aroundTool` composes outside-in like an onion around `"giveHint"` with `call.params` narrowed statically to `{ tier: 1 | 2 | 3; hint: string }`, while `.on(...)` observers are type-checked to be read-only and fault-isolated.
3. **Zero-IO inspection.** `inspectAgent(mathTutor)` extracts the topology, step bounds, tool list, and `"tier-progression"` guard synchronously before a single token is spent.
4. **True backend portability.** `onNativeKernel`, `onForeignSdk`, and `onSimulator` execute the exact same `mathTutor` value.

## Wait — why `function*` generators?

Notice that in Tier 1 we wrote normal imperative `if` statements, `const` variables, and `yield*` inside `function*` generators — *without* `Effect.gen`, *without* `.pipe(flatMap(...))`, and *without* `async/await`.

If you have ever tried typing heterogeneous `yield` expressions in TypeScript, a little alarm bell should be ringing right now: **TypeScript's built-in `Generator<TYield, TReturn, TNext>` collapses `TNext` into one giant union across the whole function!** How on earth does `const { allowedTier } = yield* ctx.state.get` infer `{ allowedTier: 1 | 2 | 3 }` while `const out = yield* next()` in the very same generator infers `StepToolOutcome`, with zero `as any` casts?

In [Part 2](/posts/generators-as-free-algebras/), we will build that exact Free-Algebra generator engine from scratch in forty lines of standalone TypeScript.

## What it costs

- **Indirection has to earn its keep.** If you are writing a one-off script that will only ever run on one database and one model loop, Efferent's low-level `modelAnswer` and `callTool` primitives ([Why we deleted our agent engine](/posts/agent-loop-anatomy/)) let you write a raw twenty-line `Effect.gen` loop directly. `nativeStepBackend` is built on those exact two functions — nothing in `@xandreed/core` privileges `AgentSpec` over a hand-written loop.
- **Generators run step-by-step.** A `customLoop(function* (step) { ... })` can inspect runtime model replies in arbitrary TypeScript `if` branches, which means static inspection (`inspectAgent`) knows the declared `maxSteps` and `maxSubturns` envelope for a `customLoop`, whereas closed topologies (`reactLoop`, `stateGraphLoop`, and [Part 5's staged `flow()` statecharts](/posts/capabilities-staged-flows-and-agent-sdks/)) expose every transition edge ahead of time. Part 2 shows how Efferent combines both in one staged representation.
