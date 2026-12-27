---
title: 'Compose the agent, own the harness: a modal-editor kernel on Effect'
description: 'Why we deleted 18 plugin packages, Agent.define, and a custom step engine — leaving a four-service state core, plain Effect Layers, and runnable conformance kits.'
pubDate: 2026-11-04
tags: [agents, effect, architecture]
series:
  name: 'Architecture of an agent kernel'
  order: 1
---

Before `0.23.0`, [efferent](https://github.com/xandreeddev/efferent) looked the way most agent frameworks eventually look. There was an `Agent.define({ ... })` config builder, a central step engine with lifecycle hooks, and eighteen separate `@xandreed/plugin-*` packages declaring `requires` arrays that a custom dependency planner topologically sorted at boot.

When we ran two independent architecture reviews across that engine, almost every nontrivial defect lived in the exact same place: **our custom plugin planner**. Plugins silently shadowed each other's hooks, ordering depended on registration arrays, lifecycle phases proliferated whenever a feature needed to run "right before prompt assembly, except after compaction," and we had accidentally re-implemented Effect's `Layer` dependency graph, resource scoping, and service substitution by hand — badly.

In `0.23.0` (ADR 0036) we deleted `Agent.define`, deleted the step engine, and retired all eighteen `@xandreed/plugin-*` packages. In their place sits a modal-editor-style kernel on Effect 4 (`@xandreed/core` and `@xandreed/sdk`), modeled on the split that kept Neovim extensible for decades: **a tiny core owns only state and events; every workflow capability is an ordinary `Layer`; and your own program is the loop.**

## Core owns state; it has no idea what a prompt is

Draw a hard line through an agent and ask what *every* agent has — whether it is a terminal coder, a multi-turn PR reviewer, a background task worker, or a browser tutor. It isn't a ReAct prompt, a sliding context window, or a filesystem tool. Every agent has:

1. **Sessions and turns** (`Sessions`) — a scope that claims a turn (`Free → TurnOpen`) and closes it when the scope exits.
2. **An append-only journal** (`JournalStorage`) — typed `StoredEvent` records ordered by sequence number (`Seq`).
3. **An event bus** (`Core`) — scoped `publish`, `on`, and `events` over a bounded sliding hub.
4. **A spend ledger** (`ModelSpend`) — worst-case hold before an IO request leaves, exact settlement or release when its scope closes.

That is the entirety of `@xandreed/core`. It imports nothing from Node, Bun, or the DOM. It stores nothing on its own, names no system prompt, and ships **no agent loop**.

Instead, the host writes its own turn loop in fifteen lines of plain `Effect.gen` over two functions from `@xandreed/sdk` — `modelAnswer` and `callTool` — each of which persists what it produces to the open session:

```ts title="host turn loop on @xandreed/core and @xandreed/sdk"
const turn = (conversation: SessionId, message: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memory = yield* Memory
      const toolkit = yield* tools
      const session = yield* (yield* Sessions).open(conversation)
      yield* session.append(userMessage(message))

      for (let step = 1; step <= 8; step++) {
        const prompt = Prompt.make([{ role: "system", content: SYSTEM }, ...(yield* memory.context(session))])
        const stream = LanguageModel.streamText({
          prompt,
          toolkit: tools,
          disableToolCallResolution: true,
          toolCallValidation: "deferred",
        })
        const answer = yield* modelAnswer(stream, session) // [!code highlight]
        if (answer.toolCalls.length === 0) return answer.text
        for (const call of answer.toolCalls) yield* callTool(toolkit, call, session) // [!code highlight]
      }
      return "Stopped after 8 steps."
    }),
  )
```

Need mid-turn user steering between steps? Drain your queue right above `memory.context(session)`. Need a harvest pass when a PR reviewer hits its step cap? Ask one closing question after the `for` loop exits. Control flow stays visible in your code instead of buried behind thirty framework callbacks.

## Four ways plugins compose — and no fifth (ADR 0001)

Once plugins are plain Effect `Layer`s over `Context.Service` ports — and compiler boundaries forbid any plugin from importing another plugin — every extension in the framework reduces to **four composition mechanisms, and no fifth**:

| Mechanism | Neovim analogue | How it looks in Efferent |
| --- | --- | --- |
| **1. Replace** | Swap a built-in provider | Provide `summaryMemory` in place of `flatMemory`, or `erasablePostgresJournal` in place of `inProcessJournal` |
| **2. Wrap** | Override a handler and delegate | Higher-order layers: `withFacts(options)(memory)`, `autoApprove(allows)(approval)`, `aroundTools(fn)(toolkit)` |
| **3. Observe** | `autocmd` on an event | `core.on(turnEndedEvent, handler, { name, wait })` scoped to the plugin's `Layer` |
| **4. Record** | Buffer/undo entry | Append `storedEvent("my-plugin", ...)` to the open session; fold purely from the journal |

There are no priority integers, no plugin registries, no optional "if retriever exists, call it" service checks inside `Memory`.

### Higher-order wrappers across services and toolkits

A wrapper is a function from a `Layer` of a contract to a `Layer` of the *same* contract, hiding the inner layer with `Layer.provide` so callers see one `Memory` (or one `Approval`):

```ts title="packages/sdk/src/plugins/facts/facts.adapter.ts (pattern)"
export const withClock = <E, R>(inner: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R> =>
  Layer.effect(
    Memory,
    Effect.gen(function* () {
      const below = yield* Memory
      return Memory.of({
        context: (session) =>
          Effect.gen(function* () {
            const history = yield* below.context(session)
            const now = new Date(yield* Clock.currentTimeMillis).toISOString().slice(11, 16)
            return [...history, { role: "user" as const, content: hostNote(`it is ${now} UTC.`) }] // [!code highlight]
          }),
      })
    }),
  ).pipe(Layer.provide(inner))
```

In `0.26.0` (ADR 0050), we brought the exact same outside-in higher-order composition to tool execution via `aroundTools(wrapper)(toolkit)`. Most tool middleware systems erase individual tool types to `any`, losing compile-time dependency tracking. `aroundTools` wraps parameter decoding and handler execution together while keeping `OwnTools<Tools>` and `ToolNeeds<Tools>` completely intact — if one tool in a wrapped toolkit declares `dependencies: [Approval, CurrentTurn]` and your `main.ts` forgets `Approval`, `tsc` still refuses to compile.

### Scoped `Core.on` listeners and memoized `kernel()`

An event plugin is a `Layer.effectDiscard` that hooks `Core.on` at boot. Background listeners read from a bounded `PubSub.sliding(256)` so a slow observer never stalls a turn; listeners registered with `{ wait: true }` run inline on an isolated fiber before the turn proceeds, bounded by `Sessions`'s `listenWait` / `closeWait` deadlines so a hung listener is interrupted and reported as `core.listener.failed` rather than wedging the session forever.

One subtle Effect footgun bit us before ADR 0050: Effect memoizes `Layer`s **by reference** inside a single `Effect.provide` build. Originally `kernel()` allocated a fresh `Layer.effect(Core, makeCore())` object on every call — so if two sub-branches of a host's layer graph both wrote `Layer.provide(kernel())`, Effect built *two separate `Core` event buses*, leaving listeners deaf to publishers on the other branch! `kernel()` now returns a single module-level `defaultKernel` blueprint whenever default capacity is used:

```ts title="packages/core/src/core.adapter.ts"
const defaultKernel: Layer.Layer<Core> = Layer.effect(Core, makeCore())

export const kernel = (options?: KernelOptions): Layer.Layer<Core> =>
  options?.capacity === undefined ? defaultKernel : Layer.effect(Core, makeCore(options)) // [!code highlight]
```

Within one layer build, Effect's `MemoMap` automatically shares the single `Core` bus across every branch; separate `Effect.provide` runs (like parallel unit tests) still get independent buses.

### Journal records instead of sidecar state

Approvals (`grantsOf`), progressive skills (`loadedOf`), UI views (`viewsOf`), and curated knowledge (`knowledgeOf`) maintain **zero** sidecar tables. When a user clicks "Always approve `notes.forget`," `approve` appends `plugin.approval.decided` to the turn's journal. When you fork a conversation after Turn 3 (`Sessions.fork`), the branch automatically inherits grants from Turns 1–3 and none from Turn 4. Crash and restart the process, and the fold resumes from the exact same truth.

## A swap is only safe if behavior is executable: conformance kits

TypeScript checks signatures, not semantics. Five radically different adapters implement `JournalStorage` across Efferent (`inProcessJournal`, `webStorageJournal`, `directoryJournal`, `sqliteJournal`, `postgresJournal`). A signature check cannot prove that your custom Redis journal rejects stale optimistic sequence numbers (`SeqConflict`), preserves original timestamps across `fork`, or enforces claim deadlines by the store's own clock (`PastDeadline`).

Every stateful port in `@xandreed/core` and `@xandreed/sdk` therefore ships a runnable **conformance kit** (`journalStorageConformance`, `sessionsConformance`, `modelSpendConformance`, `memoryConformance`, `memoryWrapperConformance`, `journalErasureConformance`, `sessionIndexConformance`).

Crucially, **every conformance kit is unit-tested against careless stubs** to prove each check can actually fail:

```ts title="packages/core/src/journal-storage.conformance.test.ts"
/** A store that accepts every write, stamps it as asked and keeps none of it. */
const forgetful: JournalStorageSubject = { /* ... */ }

/** A store that never refuses: a second create starts over, an append lands wherever. */
const trusting: JournalStorageSubject = { /* ... */ }

/** A store whose `now` is another clock than the one its appends are stamped with. */
const otherClock: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) =>
    JournalStorage.of({
      ...storage,
      now: Effect.map(Clock.currentTimeMillis, (millis) => millis + 3_600_000), // [!code highlight]
    }),
  ),
}

test("a store whose now is another clock than its appends' fails clock and deadline", async () => {
  expect(await failedChecks(otherClock)).toEqual(["clock", "deadline"])
})
```

`journal-storage.conformance.test.ts` runs the kit against sixteen distinct defective implementations — `forgetful`, `trusting`, `lateAppending`, `otherClock`, `restampingBranch`, `overcopying`, `halfBranch`, `unnumbering`, `forgetsOnReopen`, and friends — asserting the exact check IDs each mutant trips. When a third-party adapter passes `journalStorageConformance`, "drop-in replacement" is an empirical fact, not marketing prose.

## What it costs

- **You write (and own) the fifteen-line loop.** There is no `agent.run("fix the bug")` one-liner. Every host writes its `for` loop over `memory.context`, `modelAnswer`, and `callTool`. When two hosts genuinely write the exact same helper, it graduates into `@xandreed/sdk`; until then, explicit control flow beats premature abstraction.
- **Layer shadowing is silent if you build two stacks for one service.** In Effect, providing two `Layer<Memory>` layers in the same pipe is not a type error — the one closer to the consumer wins. Keeping one composition stack per contract (`summaryMemory(...).pipe(withFacts(...), withOwnedKnowledgeByMeaning(...))`) is a discipline the host owns.
- **Wrapping order is code, not metadata.** Whether `withReloadNote` sits inside or outside `withOwnedKnowledgeByMeaning` is decided by function nesting at your composition root. You can read the exact order on one line instead of debugging priority numbers, at the cost of thinking about nesting once when wiring `main.ts`.
- **Cross-contract features split across two seams.** A capability like progressive `skills` touches both tool offering (`skillSet.offered(journal)` in the loop) and context recovery after compaction (`skillSet.withReloadNote(memory)`). Because no central god-hook exists, cross-cutting features coordinate explicitly through the journal.

*Update (`0.31.0`):* Looking for how Efferent layers portable `AgentSpec` definitions, shareable `defineCapability` facets, exhaustive `flow()` statecharts, and governed `createAgentSdk` floors on top of this four-service kernel without bringing back hook soup? Follow the 5-part series [Free-algebra agents, from scratch](/series/free-algebra-agents-from-scratch/).
