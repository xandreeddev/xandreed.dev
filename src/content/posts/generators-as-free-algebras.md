---
title: 'Build a free-algebra agent DSL in forty lines of TypeScript generators'
description: 'How ES2015 function* generators give you imperative variables and loops over a pure instruction tree — and the twelve-line Symbol.iterator trick that keeps TypeScript inference exact with zero casts.'
pubDate: 2026-12-22
tags: [typescript, effect, agents]
series:
  name: 'Free-algebra agents, from scratch'
  order: 2
---

In [Part 1](/posts/free-algebra-agents-why/), we saw why representing an agent turn as a pure stream of step instructions — rather than an opaque `async` closure — unlocks static inspection, zero-IO simulation, crash replay, and swappable execution backends.

Whenever someone proposes a "Free Monad" or "Free Algebra" in TypeScript, engineers rightly flinch. In Haskell or Scala textbooks, free monads mean deeply nested `.flatMap` trees, unreadable type errors, and boxed allocations on every bind.

JavaScript has had a native syntax for pausing a pure computation, handing a data value to an external caller, and resuming with the caller's answer since ES2015: **`function*` generators**.

There is just one catch: if you use `yield` naively in TypeScript, the type system falls apart on line three. Let's watch it break, fix it completely in twelve lines of zero-cast TypeScript, and build a working free-algebra agent runner with deterministic crash replay from scratch.

## Why raw `yield` breaks in TypeScript

Suppose our mini agent language has just three instructions:

1. `AssemblePrompt` — takes nothing, returns a `Prompt` (`string[]`).
2. `Infer` — takes a `Prompt`, returns a `ModelReply` (`{ text: string; calls: ToolCall[] }`).
3. `ExecuteTools` — takes `ToolCall[]`, returns `ToolOutcome[]`.

Write a naive generator with `yield`:

```ts title="naive-generator-breaks.ts"
type StepInstruction =
  | { readonly _tag: "AssemblePrompt" }
  | { readonly _tag: "Infer"; readonly prompt: ReadonlyArray<string> }
  | { readonly _tag: "ExecuteTools"; readonly calls: ReadonlyArray<ToolCall> }

function* brokenLoop() {
  const prompt = yield { _tag: "AssemblePrompt" as const }
  //    ^? any (or Prompt | ModelReply | ToolOutcome[] if TNext is annotated!)
  const reply = yield { _tag: "Infer" as const, prompt } // [!code highlight]
  return reply.text
}
```

Look at TypeScript's built-in `Generator<TYield, TReturn, TNext>` interface: there is only **one** `TNext` type parameter for the entire generator! TypeScript has no way to know that the `.next(value)` following `yield { _tag: "AssemblePrompt" }` will hand back a `ReadonlyArray<string>`, while the `.next(value)` following `yield { _tag: "Infer" }` will hand back a `ModelReply`. You either get `any`, or you get `Prompt | ModelReply | ToolOutcome[]` at every single `yield` and have to cast every line.

## The twelve-line `Symbol.iterator` (`yield*`) trick

Watch what changes when we switch from `yield instruction` to **`yield* operation`** — delegating to a tiny one-shot iterable whose `[Symbol.iterator]()` yields a packet carrying its own typed callback slot:

```ts title="mini-freer-dsl.ts"
/** A yieldable operation: pauses once with `Packet`, then returns exact `Out`! */
export interface FreerOp<out Packet, out Out> {
  [Symbol.iterator](): Generator<Packet, Out, unknown>
}

/** Lift any instruction + result type into a zero-cast `yield*` operation. */
export const liftOp = <Tag extends string, In, Out>(
  _tag: Tag,
  payload: In,
): FreerOp<
  { readonly _tag: Tag; readonly payload: In; readonly resolve: (out: Out) => void },
  Out
> => ({
  *[Symbol.iterator]() {
    let settled: { readonly value: Out } | undefined
    while (settled === undefined) {
      yield { _tag, payload, resolve: (out: Out) => { settled = { value: out } } } // [!code highlight]
    }
    return settled.value // Narrowed by TypeScript control flow: exact `Out`, zero casts!
  },
})
```

Read those twelve lines carefully. Everything in Efferent's Tier 1 DSL (`contracts/engine/freer.entity.functions.ts` and `step-algebra.entity.functions.ts`) rests on this one move:

1. `yield*` delegates to `[Symbol.iterator]()`, whose **return type** (`TReturn`, the *second* parameter of `Generator<Packet, Out, unknown>`) is specific to *that single `yield*` expression*! `TNext` stays `unknown` everywhere and is never read.
2. Instead of passing the result back through untyped `iterator.next(untypedValue)`, the interpreter calls `packet.resolve(typedResult)` and then calls `iterator.next()`.
3. Inside `[Symbol.iterator]()`, `while (settled === undefined)` narrows `settled` to `{ readonly value: Out }`, returning `settled.value` with **zero `as` casts and zero non-null `!` assertions**.
4. Meanwhile, TypeScript automatically collects the union of every `Packet` yielded inside your `function*` body into the outer generator's `TYield` type!

*(If you ever read functional-programming papers: pairing an unmapped instruction `payload` with a continuation `(out: Out) => ...` so you never need a functor instance on the instruction set is called the **Coyoneda trick**, and a free monad built over Coyoneda is a **Freer monad**. Now you know the secret: in TypeScript, a Coyoneda Freer monad is twelve lines of `[Symbol.iterator]`.)*

## Writing a loop and two interpreters in 28 more lines

Let's define our step vocabulary and write an agent loop over `liftOp`:

```ts title="mini-agent-algebra.ts"
export interface ToolCall { readonly id: string; readonly name: string; readonly params: unknown }
export interface ToolOutcome { readonly callId: string; readonly output: unknown; readonly failed: boolean }
export interface ModelReply { readonly text: string; readonly calls: ReadonlyArray<ToolCall> }

export const step = {
  assemblePrompt: () => liftOp("AssemblePrompt", {}),
  infer: (prompt: ReadonlyArray<string>) => liftOp("Infer", { prompt }),
  executeTools: (calls: ReadonlyArray<ToolCall>) => liftOp("ExecuteTools", { calls }),
  finish: (outcome: "completed" | "step-cap", text: string) => liftOp("Finish", { outcome, text }),
}

export type StepPacket =
  | ReturnType<typeof step.assemblePrompt> extends FreerOp<infer P1, unknown> ? P1 : never
  | ReturnType<typeof step.infer> extends FreerOp<infer P2, unknown> ? P2 : never
  | ReturnType<typeof step.executeTools> extends FreerOp<infer P3, unknown> ? P3 : never
  | ReturnType<typeof step.finish> extends FreerOp<infer P4, unknown> ? P4 : never

// Pure Tier 1 program: zero async, zero database imports, 100% exact types at every yield*!
export function* reactProgram(maxSteps: number) {
  for (let n = 1; n <= maxSteps; n++) {
    const prompt = yield* step.assemblePrompt()      // inferred: ReadonlyArray<string>
    const reply = yield* step.infer(prompt)          // inferred: ModelReply
    if (reply.calls.length === 0) {
      return yield* step.finish("completed", reply.text)
    }
    const outcomes = yield* step.executeTools(reply.calls) // inferred: ReadonlyArray<ToolOutcome>
    void outcomes
  }
  return yield* step.finish("step-cap", `Stopped after ${maxSteps} steps.`)
}
```

Because `reactProgram(5)` is just an iterator yielding tagged packets (`"AssemblePrompt" | "Infer" | "ExecuteTools" | "Finish"`), writing a zero-IO simulator *or* a crash-recovering replay runner takes twenty lines:

```ts title="replay-interpreter.ts"
export interface Receipt { readonly stepIndex: number; readonly op: string; readonly output: unknown }

export async function runWithReplay(
  program: () => Generator<StepPacket, { outcome: string; text: string }, unknown>,
  savedReceipts: ReadonlyArray<Receipt>,
  liveBackend: {
    assemblePrompt: () => Promise<ReadonlyArray<string>>
    infer: (prompt: ReadonlyArray<string>) => Promise<ModelReply>
    executeTools: (calls: ReadonlyArray<ToolCall>) => Promise<ReadonlyArray<ToolOutcome>>
  },
) {
  const iter = program()
  let index = 0

  for (let next = iter.next(); !next.done; next = iter.next()) {
    const packet = next.value
    const cached = savedReceipts[index++]
    if (cached !== undefined && cached.op === packet._tag) {
      // Crash recovery: feed the saved receipt straight back into packet.resolve — zero IO!
      packet.resolve(cached.output as never) // [!code highlight]
      continue
    }
    switch (packet._tag) {
      case "AssemblePrompt":
        packet.resolve(await liveBackend.assemblePrompt())
        break
      case "Infer":
        packet.resolve(await liveBackend.infer(packet.payload.prompt))
        break
      case "ExecuteTools":
        packet.resolve(await liveBackend.executeTools(packet.payload.calls))
        break
      case "Finish":
        packet.resolve(packet.payload)
        break
    }
  }
}
```

Pause and appreciate what just happened on the highlighted line:

Suppose a worker crashed right after committing Step 2's `ExecuteTools` receipt to Postgres. When a new worker resumes the run, `runWithReplay` starts `reactProgram(5)` from the top, feeds the cached outputs for Steps 1 and 2 directly into `packet.resolve(...)` in **under 0.05 milliseconds** (no LLM call, no duplicate tool side effect!), and resumes live execution seamlessly at Step 3's `AssemblePrompt`.

## Scaling the toy to Efferent's 10-opcode `StepOpTag` signature

In `@xandreed/sdk` `0.31.0`, the production step algebra (`contracts/engine/step-algebra.entity.ts`) has **ten opcodes** — the smallest complete set we found across interactive browser lessons, multi-tenant Postgres chat servers, canvas editors, and `efferent-review`:

| Opcode | What it asks for | Why it is primitive |
| --- | --- | --- |
| `AssemblePrompt` | Build a `PromptTicket` from `Memory`, `skills.offered`, and matched `promptParts` | Keeps prompt assembly inspectable and interceptable via `.aroundPrompt` |
| `Infer` | Stream one model call (`toolChoice: "auto" \| "none"`) | The single irreducible LLM boundary |
| `ExecuteTools` | Run tool calls (`concurrency?: number`) under `CurrentTurn` + `.aroundTool` | Commits results in deterministic `calls[]` order even when parallel |
| `DrainSteers` | Claim mid-turn user steering messages when `steerable(journal)` holds | Never splices a user message between an assistant call and its tool result |
| `EmitView` | Append a `ui`-tagged `View` record or publish live progress | UI views fold via `viewsOf(journal)` without polluting model prompts |
| `LoadPromptPart` | Activate an on-demand `PromptPart` (`"turn-tail"` or `"journal"`) | Progressive instructions without mutating the cached base `system` prefix |
| `Subturn` | Run a child or forked-branch `AgentSpec` with an optional `budgetUsd` cap | First-class sub-agents with non-aborting `scopedModelSpend` sub-budgets |
| `ReadState` | Snapshot step count, store clock, unlocked skills, grants, and remaining USD | Deterministic branching without `Date.now()` or hidden globals |
| `RecordNote` | Append a domain `StoredDraft`, framed `[Host note]`, or live trace event | Domain audit records kept in the same ordered journal |
| `Finish` | Exit the turn with `"completed"` or `"step-cap"` and final reply text | Explicit terminal transition |

## Staged hybrid topologies: static graphs when you want them, generators when you need them

Pure generator loops have one theoretical limit (sometimes called the *monadic bind barrier*): because step 2 of an arbitrary `function*` function can compute anything in JavaScript from step 1's output, you cannot draw a complete finite state diagram of an arbitrary `customLoop` without running it.

Yet 90% of agents use a standard control-flow topology! So Efferent uses a **staged hybrid AST** (`LoopTopology` in `step-algebra.entity.ts`):

1. **`reactLoop({ maxSteps, drainSteers?, stepCapNote? })`** — the classic ReAct tool loop, with optional mid-turn steering and a `toolChoice: "none"` courtesy summary when `maxSteps` is hit.
2. **`parallelReadsSequentialWrites({ readTools, readConcurrency, maxSteps, writeView? })`** — partitions each model turn's tool calls into concurrent read-only calls (`concurrency: 4`) followed by sequential mutating calls (`concurrency: 1`).
3. **`stateGraphLoop({ initialState, maxTransitions, states })` and staged `flow(id)` statecharts** — 100% declarative finite state machines (`InferStepNode`, `ExecuteToolsNode`, `DrainSteersNode`, `TerminalNode`, and [Part 5's exhaustive `flow()` stages with dual-carrier `P.*` pattern guards](/posts/capabilities-staged-flows-and-agent-sdks/)) whose entire node-and-edge graph `inspectAgent(spec)` and `inspectFlow(flowSpec)` export statically.
4. **`customLoop({ maxSteps, maxSubturns? }, function* (step) { ... })`** — full imperative generator freedom over all ten `step.*` opcodes whenever a domain workflow needs dependent branching.

Crucially, `lowerTopology` compiles `reactLoop`, `parallelReadsSequentialWrites`, `stateGraphLoop`, and `flow()` down into **the exact same `StepPacket` generator stream** as `customLoop`! That means `inspectAgent(spec)` gets 100% static graph visibility on closed topologies, while Tier 2 (`interpretAgent`) only has to implement **one** interpreter for all of them.

You can see both sides side-by-side in [Lesson 2 (`Tools`)](https://xandreeddev.github.io/efferent/learn/tools/) and `lessons/base` of the browser workbench: Lesson 2 writes out `customLoop` over `assemblePrompt`, `infer`, `executeTools`, `drainSteers`, and `finish` explicitly, and Lesson 3 onward swaps it for `reactLoop({ maxSteps: MAX_STEPS })` — verified by `base/program.test.ts` to produce byte-identical prompts and journal records.

## Next: tools, ports, and middleware without `throw`

So far we have reified the *turn loop* into pure generator data. What about the **tools themselves** (`defineTool`), the **Effect services** they talk to (`Files`, `Approval`, `Shell`), and the **interceptors** (`.aroundTool`) that guard them?

In [Part 3](/posts/errors-as-values-and-kleisli-middleware/), we will apply the exact same `[Symbol.iterator]` trick inside `defineTool` and `.aroundTool` — lifting Effect service dependencies into TypeScript's `R` channel without a single `throw`, `try/catch`, or type cast.

## What it costs

- **Prefix replay must stay pure between `yield*` points.** Because `durableReplayStepBackend` fast-forwards a generator by re-feeding cached step outputs into `yield*` points, any code *between* two `yield*` lines in a `customLoop` must be deterministic (read time and budget from `yield* step.readState()`, not `Date.now()` or `Math.random()` — a rule `@xandreed/foundry`'s `effect/no-ambient-time-random` gate already enforces at compile time).
- **Ten opcodes are a commitment.** Adding an eleventh opcode to `StepBackend` means every backend adapter and the conformance kit must honor it. Keeping the signature to ten orthogonal primitives took three rounds of pruning (`ADR 0053`).
