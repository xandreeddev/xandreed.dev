---
title: 'Why we deleted our agent engine: your program is the loop'
description: 'We replaced a 540-line step engine and 30 lifecycle hooks with two functions that store what they produce — modelAnswer and callTool — inside an ordinary Effect generator.'
pubDate: 2026-11-08
tags: [agents, effect, ai]
series:
  name: 'Architecture of an agent kernel'
  order: 2
---

At 540 lines, `packages/engine/src/loop/loop.ts` had become the file every feature in [Efferent](https://github.com/xandreeddev/efferent) had to negotiate with.

Need to drain a user message that arrived while `bash` was running? Add a `pendingInput` seam between step phases. Need to run a compaction pass before the third tool call? Add an `onBeforeModel` hook. Need a custom stall breaker for a pull-request reviewer, or a per-tool confirmation prompt in a terminal UI, or a step cap that returns a structured verdict instead of prose? Three more callbacks, two more option structs, another lifecycle diagram to explain which hook fires before `onTail`.

Every agent framework starts by owning the loop because the loop feels like the product. Six months later, the framework's loop is an interpreter for a bad domain-specific language made of thirty lifecycle hooks, and every real application spends half its code fighting the call order.

In Efferent `0.23.0` (ADR 0036), we deleted the engine, deleted `Agent.define`, deleted `@xandreed/runtime`, and retired sixteen `@xandreed/plugin-*` packages. In their place, the kernel ships **no loop at all**. Your program is the loop.

## What every loop was copying

Before we deleted the stock loop, we tried writing three different hosts — an interactive chat, a headless evaluation runner, and `efferent-review` — directly over Effect AI's `LanguageModel` and `Toolkit`.

The control flow of each host wanted to be different. The chat wanted to take steering messages between steps; the reviewer wanted deterministic diff checks before letting the model conclude; the lesson runner wanted a strict five-step ceiling. None of that belonged in a shared engine.

What *did* repeat, almost character for character, were two small blocks inside the `for` loop — and where hosts copied them by hand, subtle bugs crept in:

1. **Folding one streamed model call into one durable assistant record.** Read `text-delta`, `tool-params-delta`, `tool-call`, `finish`, and `response-metadata`; fail cleanly if the stream emits an `error` part so a cut answer is never stored as whole; provide `CurrentTurn` while the stream runs; append `conversation.assistant.message`.
2. **Running one tool call and storing its outcome.** Execute the handler under `CurrentTurn`, catch typed failures *and* unexpected handler defects as failed tool results so the model can recover, record the `tool.call` span, and append `conversation.tool.result` — because a tool result that isn't stored leaves an unanswered call in the journal.

ADR 0004 turned those two blocks into plain functions — `modelAnswer` and `callTool` — and left the `for` loop in your hands.

## Twenty-five lines of ordinary control flow

Here is a complete tool-using turn on `@xandreed/core` and `@xandreed/sdk` with mid-turn steering:

```ts title="packages/sdk/src/tools.test.ts"
import { Effect } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import { Sessions, userMessage, type SessionId } from "@xandreed/core"
import { callTool, Memory, modelAnswer, takeSteers } from "@xandreed/sdk"

const SYSTEM = "Use a tool when it helps. Be direct."

export const turn = (conversation: SessionId, message: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const memory = yield* Memory
      const model = yield* LanguageModel.LanguageModel
      const toolkit = yield* tools

      // Open the next turn in this scope; closing the scope records Completed, Failed, or Interrupted.
      const session = yield* sessions.open(conversation)
      yield* session.append(userMessage(message))

      for (let step = 1; step <= 8; step++) {
        for (const steer of yield* takeSteers(session)) {
          yield* session.append(userMessage(steer.input.text, { queued: steer.id }))
        }

        const history = yield* memory.context(session)
        const prompt = Prompt.make([{ role: "system", content: SYSTEM }, ...history])

        const answer = yield* modelAnswer( // [!code highlight]
          model.streamText({
            prompt,
            toolkit: tools,
            disableToolCallResolution: true, // [!code highlight]
            toolCallValidation: "deferred", // [!code highlight]
          }),
          session,
          { onText: (piece) => Effect.sync(() => process.stdout.write(piece)) },
        )

        if (answer.toolCalls.length === 0) return answer.text

        for (const call of answer.toolCalls) {
          yield* callTool(toolkit, call, session) // [!code highlight]
        }
      }

      return "Stopped after 8 steps."
    }),
  )
```

Every policy question that used to demand a plugin hook is now a line of TypeScript you can read top to bottom:

- **Why `disableToolCallResolution: true`?** Effect AI can auto-execute tools inside `streamText`, but doing so hides the call until after it finishes and aborts the stream on a bad call. Keeping tool execution in the loop lets `modelAnswer` commit the assistant's request to the journal *before* any side effect runs.
- **Why `toolCallValidation: "deferred"`?** Models invent tool names and botch JSON schemas. Deferred validation hands the raw `tool-call` part through unvalidated so `callTool` can turn an unknown tool or invalid payload into a stored `isFailure: true` tool result the model reads on the next step.
- **Where do steers, approvals, or step caps go?** Right where you want them. `takeSteers(session)` drains queued `"steer"` notes between steps — never between an assistant's tool call and its result. Reaching step 8 returns your program's own fallback without polluting the journal with fake assistant prose.

## Lifting tool dependencies into the compiler

The hardest part of deleting a framework runtime is keeping type safety across dynamic dispatch. The model picks `call.name` at runtime — it is an untrusted `string`. In our first sketch of `callTool`, indexing into the toolkit by an unchecked name erased the Effect service requirements (`R`) that individual tools declared in `Tool.make(name, { dependencies: [...] })`. A program could forget to provide `Approval` or `Files`, compile cleanly, and blow up mid-turn when the model finally called `writeFile`.

ADR 0007 fixed that with two small types on `callTool`:

```ts title="packages/sdk/src/contracts/turn/tool-call.entity.functions.ts"
export type ToolNeeds<Tools extends Record<string, Tool.Any>> =
  Exclude<Tool.HandlerServices<Tools[keyof Tools]>, CurrentTurn> // [!code highlight]

export type OwnTools<Tools extends Record<string, Tool.Any>> =
  0 extends 1 & ToolNeeds<Tools> // [!code highlight]
    ? "callTool needs each tool's own type: a toolkit with a tool typed Tool.Any has lost what its tools declare"
    : unknown

export const callTool = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools> & OwnTools<Tools>,
  call: ModelToolCall,
  session: OpenSession,
): Effect.Effect<
  StoredEvent,
  JournalStorageError | ListenerFailed | SessionRefused,
  ToolNeeds<Tools>
> => { /* ... */ }
```

Because the model might ask for *any* tool in `toolkit`, `callTool` requires the union of what every tool in `Tools` declares, minus `CurrentTurn` — which `callTool` itself provides as a `RunningTurn` around the handler.

Look closely at `OwnTools<Tools>`. If a caller widens a toolkit to `Record<string, Tool.Any>`, `ToolNeeds<Tools>` collapses to `any`. In TypeScript, `any` silently satisfies every requirement check (`0 extends 1 & T` is true for `any` and nothing else). Left unguarded, type erasure looks like zero dependencies. `OwnTools<Tools>` intercepts that collapse at the call site and turns it into a readable compile error.

## Cross-cutting tool policy without hooks

Once the engine was gone, one genuine gap remained: `Memory` and `Approval` had higher-order wrappers (`(inner: Layer) => Layer`), while wrapping every tool handler in a `Toolkit.WithHandler` — for workspace path confinement, per-call timeouts, or audit logging — still meant mapping over handlers by hand.

ADR 0050 added `aroundTools(wrapper)(toolkit)`:

```ts title="packages/sdk/src/contracts/turn/tool-call.entity.functions.ts"
export type ToolWrapper<Tools extends Record<string, Tool.Any> = Record<string, Tool.Any>> =
  <Name extends keyof Tools, A, E, R>(
    run: Effect.Effect<A, E, R>,
    call: WrappedToolCall<Tools, Name>,
  ) => Effect.Effect<A, E, R>

export const aroundTools = <Tools extends Record<string, Tool.Any>>(
  around: ToolWrapper<Tools>,
) => (
  toolkit: Toolkit.WithHandler<Tools> & OwnTools<Tools>,
): Toolkit.WithHandler<Tools> => ({ /* ... */ }) // [!code highlight]
```

Wrappers compose outside-in around parameter decoding and handler execution together, receive `call.id` (`Option<string>`), pass unknown tool names straight through to fail normally, and preserve `OwnTools` and `ToolNeeds` without a single type cast. Services the wrapper itself needs close over where the wrapper is constructed, so the toolkit's type signature stays honest.

## What it costs

Deleting the engine is not free; it shifts three responsibilities onto the host and makes them explicit:

- **You write the 25-line turn function.** There is no `Agent.run("fix the bug")` one-liner. Every Efferent host owns its `Effect.gen` loop, its system prompt string, and its step limit. In exchange, when you need a domain-specific exit condition two months from now, you write an `if` statement instead of filing an issue for a 31st hook.
- **Sequential tool execution is the default.** Writing `for (const call of answer.toolCalls) yield* callTool(...)` runs calls one after another. That is deliberate: models occasionally emit duplicate call IDs in a single turn (especially across local server restarts), and [memory pairs calls with results by position](/posts/conversation-as-memory/). If you fan calls out concurrently, pairing distinct IDs and bounding workspace contention are on you.
- **No untyped dynamic tool bags.** `OwnTools<Tools>` refuses `Tool.Any` toolkits at compile time. Progressive disclosure does not mutate a bag of `any` tools — it narrows which subset of a statically typed toolkit is offered on step $n$, [folded purely from the journal](/posts/skills-lazy-context/).

An agent loop was never an engine. It was a `for` loop over a journal, a context builder, a model stream, and a toolkit — waiting to be let out of the framework.

*Update (`0.31.0`):* Once `modelAnswer` and `callTool` stabilized as the kernel's low-level turn primitives, ADRs 0053 and 0054 layered a pure `function*` Free-Algebra specification (`agent(...)`, `defineTool`, `defineCapability`, staged `flow()` statecharts, `createAgentSdk`, `interpretAgent`, and swappable `StepBackend` layers) *on top* of them (`nativeStepBackend` calls `modelAnswer` and `callTool` directly) so one untouched agent definition can run across crash-replay checkpoints, foreign Promise SDKs, and zero-IO simulation. Read the full 5-part walkthrough in [Free-algebra agents, from scratch](/series/free-algebra-agents-from-scratch/).
