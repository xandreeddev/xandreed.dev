---
title: 'The journal is the memory: typed records, pure folds, and atomic branches'
description: 'Models remember nothing between calls. Instead of a mutable message array, Efferent keeps one append-only typed journal per session and derives turns, UI views, skills, and grants as pure folds.'
pubDate: 2026-11-11
tags: [agents, ai, effect]
series:
  name: 'How an agent remembers'
  order: 1
---

Close your laptop halfway through an agent run, reopen it the next morning, type *keep going*, and watch what happens.

When an agent seems to remember a constraint from twenty minutes ago, an "Always allow" approval you clicked on turn two, or a table card rendered in your UI, none of that lives inside the model. Every `streamText` call starts from absolute amnesia. Your durable log *is* the agent's entire mind.

Most agent codebases start with the obvious representation of that log: a mutable `messages: Message[]` array serialized to JSON or a flat `messages` table. Within a month, four bugs arrive together:

1. **Non-conversation state leaks into prompts** — someone stashes a UI card, token counter, or approval grant as a synthetic message, and the model starts replying to its own telemetry.
2. **Stored configuration rots** — storing the system prompt as message `0` freezes yesterday's instructions into every resumed session.
3. **Schema changes brick old sessions** — renaming or adding a plugin record either crashes deserialization or silently drops half a turn.
4. **Branching mutates or orphans history** — cutting an alternate timeline mid-turn copies a tool call without its result, and every future provider request fails validation.

In [Efferent](https://github.com/xandreeddev/efferent), there is no `messages` array. A session is one append-only journal of typed `StoredEvent` envelopes (`@xandreed/core`), and everything else — what the model sees, what the browser draws, which skills are unlocked, which actions are approved — is a pure fold over it.

## One envelope, zero stored configuration

ADR 0003 drew a hard line: **the journal holds what happened, and nothing derived from configuration.** System prompts and tool schemas are code; they are prepended fresh on every request and never written to disk. Change a rule in your prompt today and every existing session gets the fix on its next turn.

What *does* go into the journal is a `StoredEvent`:

```ts title="packages/core/src/event.entity.ts"
export const RESERVED_TAGS = ["conversation", "turn", "memory", "ui", "trace"] as const

const envelope = {
  name: EventName,                  // "core.session.turn.started" | "conversation.user.message" | "plugin.<owner>.<event>"
  data: Schema.Json,                // plugin-defined JSON payload; storage stays schema-agnostic
  skippable: Schema.Boolean,        // [!code highlight]
  tags: Schema.Array(Tag),          // [!code highlight]
  message: Schema.optionalKey(Message),
}

export const StoredDraft = Schema.Struct(envelope).pipe(Schema.brand("StoredDraft"))
export const StoredEvent = Schema.Struct({
  seq: Seq,
  at: Schema.Number,
  turn: TurnNumber,
  ...envelope,
})
```

Two small invariants keep this envelope honest at runtime:

- **No hand-rolled records.** `session.append` accepts a `StoredDraft`, which is branded at the type level *and* stamped at runtime with `Symbol.for("@xandreed/core/StoredDraft")` inside `stored(definition, data)`. Pass an object literal cast across the type boundary and the session plugin rejects it with `SessionRefused` (`NotADraft`). Every record in storage is guaranteed to carry the `tags` and `skippable` flag its `storedEvent` definition declared.
- **Purpose is a tag, not a guess.** Early Efferent memories read every record that happened to carry a `message`. The moment side-work or UI records entered the log, they risked reaching the model. Today `messageOf(event)` returns `Option.some(event.message)` *only* when the record carries the `"conversation"` tag. A `"ui"` view record (`plugin.render.view`), a `"trace"` approval record (`plugin.approval.decided`), and a `"memory"` summary record live side by side in one ordered sequence without ever bleeding into each other.

## Forward compatibility: `skippable` vs `UnknownRecord`

Agents outlive single releases. New plugins ship new record types; old plugins get removed; rolling deploys run yesterday's binary against today's Postgres table.

Instead of a global union of every record in the universe, each reader declares a `Vocabulary` — the namespace prefixes it answers for, and the specific `EventName`s it knows under them:

```ts title="packages/core/src/journal.entity.functions.ts"
export const readJournal =
  (vocabulary: Vocabulary) =>
  (events: ReadonlyArray<StoredEvent>): Result.Result<ReadonlyArray<StoredEvent>, UnknownRecord> => {
    const known: Array<StoredEvent> = []
    for (const event of events) {
      if (!vocabulary.reads.some((prefix) => event.name.startsWith(prefix))) continue // [!code highlight]
      if (vocabulary.knows.includes(event.name)) known.push(event)
      else if (!event.skippable) { // [!code highlight]
        return Result.fail(new UnknownRecord({
          name: event.name,
          seq: event.seq,
          message: `the record ${event.name} at ${event.seq} is not known to this vocabulary and may not be skipped`,
        }))
      }
    }
    return Result.succeed(known)
  }
```

Three rules fall out of fourteen lines:

1. **Another plugin's records are none of your business.** `CONVERSATION_VOCABULARY` reads `"core."` and `"conversation."`. When `flatMemory` reads a journal containing `plugin.skills.loaded` or `plugin.render.view`, it skips past them untouched — and storage preserves them byte for byte.
2. **Optional plugin records degrade gracefully.** Records like `plugin.render.view` or `plugin.approval.decided` declare `skippable: true`. An older client or stripped-down worker passes over shapes it does not recognize.
3. **Load-bearing records never vanish silently.** Core turn boundaries (`core.session.turn.started`, `core.session.turn.ended`) and conversation messages (`conversation.user.message`, `conversation.assistant.message`, `conversation.tool.result`) declare `skippable: false`. If a future kernel introduces a mandatory `conversation.*` record that an older reader doesn't understand, `readJournal` halts with `UnknownRecord` at the exact `seq` rather than feeding the model a mutilated transcript.

## Four projections, one source of truth

Once the journal is an immutable sequence stamped with `seq` and `turn`, state machines stop hoarding mutable caches in memory. Every subsystem reconstructs its world through a pure fold over `ReadonlyArray<StoredEvent>`:

- **`sessionStateOf(events)`** folds `core.session.turn.started` and `core.session.turn.ended` through two pure transitions (`beginTurn`, `endTurn`) into `Free` or `TurnOpen`. Notes appended outside turns move nothing.
- **`turnsOf(events)`** groups records by `event.turn` and pairs each assistant tool call with its stored `ToolResult` using the exact positional pairing rule (`pairsOf`) that `Memory` uses to build prompts — so what your test suite or inspector reads is guaranteed to match what the provider saw.
- **`viewsOf(events)`** (ADR 0009) folds `plugin.render.view` records by `ViewId`, keeping `firstSeq` (where the card first appeared in the chat stream) while updating `view` and `seq` on subsequent replacements. Live rendering and cold page reloads run the exact same function:

```ts title="packages/sdk/src/contracts/render/render.entity.functions.ts"
export const viewsOf = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<Shown> => {
  const shown = new Map<ViewId, Shown>()
  for (const event of journal) {
    Option.map(dataOf(viewEvent, event), ({ id, view }) => {
      const first = shown.get(id)
      shown.set(
        id,
        first === undefined
          ? { id, view, firstSeq: event.seq, turn: event.turn, seq: event.seq } // [!code highlight]
          : { ...first, view, seq: event.seq }, // [!code highlight]
      )
    })
  }
  return [...shown.values()]
}
```

- **`loadedOf(events)` and `grantsOf(events)`** fold [active skills](/posts/skills-lazy-context/) and standing `"ApprovedAlways"` tool permissions directly from prior turns. Restart the process and the agent still has its unlocked tools and its grants, with zero side tables to drift out of sync.

## Atomic branches cut only at closed turns

Because every projection is a fold over the journal, conversation branching (ADR 0016) needed zero special cases in memory, skills, approvals, or UI views. A branch is simply a new session whose journal begins as a prefix copy of another session's journal — with two strict boundaries enforced by `Sessions.fork`:

```ts title="packages/core/src/session.entity.functions.ts"
export const cutOf = (
  id: SessionId,
  events: ReadonlyArray<StoredEvent>,
  through?: TurnNumber,
): Result.Result<Seq, SessionRefused> => {
  const ends = events.filter((event) => event.name === turnEndedEvent.name)
  const turn = through ?? ends.at(-1)?.turn
  const end = ends.find((event) => event.turn === turn)
  return end === undefined
    ? Result.fail(new SessionRefused({ // [!code highlight]
        reason: "NoClosedTurn",
        message: through === undefined
          ? `session ${id} has no closed turn to branch from`
          : `turn ${through} of session ${id} is not closed: a branch is cut at the end of a closed turn`,
      }))
    : Result.succeed(end.seq)
}

export const branchable = (header: SessionHeader): Result.Result<SessionHeader, SessionRefused> =>
  isReservedOwner(header.owner) // "plugin.knowledge", "plugin.facts", "plugin.tasks"
    ? Result.fail(new SessionRefused({ // [!code highlight]
        reason: "Unbranchable",
        message: `session ${header.id} is kept by a plugin (${header.owner}), and is not branched`,
      }))
    : Result.succeed(header)
```

First, **you can never cut inside an open turn.** Cutting mid-turn would copy an unanswered tool call or an open `TurnStarted` that no scope will ever close. `cutOf` locates the exact `seq` of `core.session.turn.ended` for `through` (or the latest closed turn), and `JournalStorage.fork` copies `1..through` atomically in the store without re-announcing historical events on `Core`. Meanwhile, an open turn on the source session can keep running past the cut undisturbed.

Second, **reserved `plugin.*` sessions refuse to branch (`Unbranchable`).** Plugins store cross-session facts and curated per-owner knowledge in dedicated journals owned by `plugin.facts` or `plugin.knowledge`. Allowing a user fork to clone a plugin-owned journal would let data survive an owner's GDPR erasure pass (ADR 0046).

## What it costs

Making one append-only journal the sole state of a session trades three conveniences away:

- **Prompts aren't archived verbatim in the session.** Because system prompts and tool schemas live in code rather than the journal, reproducing an exact historical prompt six months later requires pairing the journal with the commit SHA or evaluation manifest that ran it — or capturing provider telemetry at the edge.
- **Branches copy prefix rows instead of sharing pointers.** `JournalStorage.fork` copies records `1..through` into the new session (`INSERT INTO journal_events ... SELECT` in SQLite and Postgres). Copying $O(N)$ rows on a human "branch from here" click costs milliseconds and buys a priceless invariant: every session is one self-contained, contiguous `1..k` sequence with zero multi-parent joins on the hot read path.
- **No silent format migrations.** Every `SessionHeader` stamps `format: JOURNAL_FORMAT` (currently `2`). Opening a turn on a mismatched format fails immediately with `FormatMismatch` while keeping `Sessions.read` open for inspection. We would rather refuse an incompatible log cleanly than mutate historical records behind your back.
