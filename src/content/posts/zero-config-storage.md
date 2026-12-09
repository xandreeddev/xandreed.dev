---
title: 'One journal contract from localStorage to multi-writer Postgres'
description: 'How six JournalStorage operations and a careless-stub conformance kit take an agent from a single SQLite file to multi-server Postgres with expiring turn claims, notes beside turns, and SSE feeds.'
pubDate: 2026-11-29
tags: [effect, agents, postgres]
series:
  name: 'How an agent remembers'
  order: 3
---

Every agent prototype looks effortless when one process owns one SQLite file on a laptop.

The rewrite usually hits ninety days later. You deploy three stateless Node workers behind a load balancer. Worker A crashes mid-stream while holding a turn open, locking the user out of their conversation. A user types *"stop, don't touch `schema.sql`"* in the browser while Worker B is mid-turn, and writing their message straight to the database lands between an assistant's `tool-call` and its `tool-result`, poisoning every future provider call. Meanwhile, a dropped mobile connection reconnects with `Last-Event-ID: 42` and expects zero missed records and zero duplicates.

Most teams respond by throwing out their local storage layer and tangling Redis locks, pub/sub buses, and Postgres row leases directly into their agent loop.

In [Efferent](https://github.com/xandreeddev/efferent), the browser's `webStorageJournal`, a local folder's `directoryJournal`, a dual-runtime `sqliteJournal`, and a multi-server `postgresJournal` all implement the exact same six-method `JournalStorage` port (`@xandreed/core`) — and every multi-writer coordination primitive is built on optimistic sequence numbers and the store's own clock.

## Six operations, proven against careless stubs

`JournalStorage` knows nothing about LLMs, prompts, or plugins. It stores an immutable `SessionHeader` and an ordered sequence of `StoredEvent` JSON envelopes per session (ADRs 0010, 0043, 0044):

```ts title="packages/core/src/journal-storage.port.ts"
export class JournalStorage extends Context.Service<JournalStorage, {
  readonly create: (header: SessionHeader) => Effect.Effect<void, JournalStorageError>
  readonly append: (
    id: SessionId,
    expectedSeq: Seq, // [!code highlight]
    turn: TurnNumber,
    event: StoredDraft,
    options?: { readonly before?: number }, // [!code highlight]
  ) => Effect.Effect<StoredEvent, JournalStorageError>
  readonly read: (id: SessionId, from?: Seq) => Effect.Effect<Journal, JournalStorageError>
  readonly list: Effect.Effect<ReadonlyArray<SessionHeader>, JournalStorageError>
  readonly fork: (header: SessionHeader & { readonly branch: Branch }) => Effect.Effect<void, JournalStorageError>
  readonly now: Effect.Effect<number, JournalStorageError> // [!code highlight]
}>()("@xandreed/core/JournalStorage") {}
```

Every adapter must pass `journalStorageConformance` — and in `journal-storage.conformance.test.ts`, we test the conformance kit *itself* against deliberately broken implementations: a `forgetful` stub that acknowledges writes and drops them, a `trusting` stub that ignores `expectedSeq` conflicts, and a deadline-blind stub that ignores `before`. No check in the kit is allowed to pass by accident.

On a single machine (`@xandreed/sdk/node`), `sqliteJournal` acquires an exclusive writer lock (`holdWriter`), uses `WITHOUT ROWID` tables keyed on `(session, seq)`, and runs seamlessly on both Bun and Node 24 without native C++ addons:

```ts title="packages/sdk/src/node/journal-sqlite/sqlite-journal.adapter.ts"
const onBun = typeof process.versions.bun === "string"

// Non-literal specifier so Bun 1.3.0 never tries to resolve node:sqlite at link time (ADR 0050).
const loadSqlite = <M>(specifier: string): Promise<M> => import(specifier) // [!code highlight]

const connect = (path: string, readOnly: boolean): Promise<Connection> =>
  onBun
    ? loadSqlite<{ readonly Database: typeof BunDatabase }>("bun:sqlite").then(/* ... */)
    : loadSqlite<{ readonly DatabaseSync: typeof NodeDatabaseSync }>("node:sqlite").then(/* ... */)
```

When a single-writer process boots, it runs `recoverTurns` once to close any leftover `TurnOpen` sessions from a crashed PID as `Abandoned`.

## Multi-writer Postgres without distributed locks

In a multi-server deployment, no process owns the database, so `recoverTurns` cannot guess whether an open turn belongs to a dead container or a live sibling halfway through a tool call.

`postgresJournal` (ADR 0038) runs every operation inside a `READ COMMITTED` transaction with `SET LOCAL statement_timeout` and `lock_timeout` bounds so a wedged query rolls back cleanly instead of leaving an indeterminate commit. Two servers racing to open turn 5 on the same session both read `last = 18` and call `append(id, 18, ...)`. One commits `(session, 19)` under the `journal_place` primary key; the other hits `SeqConflict`, which `Sessions` translates into `SessionBusy` (or retries around `admit`). Zero advisory locks are held during turns.

How do you fence and expire a dead worker's turn without a lock server? By stamping a deadline on the turn's start and judging expiry by **the database's own statement clock** (ADRs 0043, 0044):

```ts title="packages/sdk/src/node/journal-postgres/postgres-journal.adapter.ts"
const clock = Effect.flatMap(
  sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`, // [!code highlight]
  (rows) => Effect.fromResult(Result.mapBoth(decodeClock(rows[0]), {
    onFailure: () => unreadable("the database's clock"),
    onSuccess: (row) => row.now,
  })),
)
```

Notice `clock_timestamp()`, not SQL's `now()`. Inside a Postgres transaction, `now()` freezes at the timestamp when the transaction began; `clock_timestamp()` reads the true wall clock at the moment the `INSERT` runs — and never trusts drifted NTP clocks across application containers.

When you configure `sessions({ claim: { holdFor: "5 minutes" }, admit })`, opening a turn records `holdFor` on `core.session.turn.started`, and every subsequent write from that turn passes `{ before: startedAt + holdForMs }` into `storage.append`:

```ts title="packages/sdk/src/node/journal-postgres/postgres-journal.adapter.ts"
const at = yield* clock
if (options?.before !== undefined && at >= options.before) { // [!code highlight]
  return yield* Effect.fail(new JournalStorageError({
    reason: "PastDeadline",
    message: `an append at ${at} was to be stored before ${options.before}`,
  }))
}
const stored: StoredEvent = { seq: Seq.make(expectedSeq + 1), at, turn, ...event }
```

If Worker A stalls past five minutes and wakes up from a pause or partition, Postgres rejects its write inside the transaction with `PastDeadline`. When Worker B arrives for the next turn, it compares `startedAt + holdFor` against `storage.now`, closes the expired turn as `Abandoned` (`expired: true`), and opens the new turn immediately.

## Notes beside turns, and SSE feeds from `Last-Event-ID`

Because `append` fences on `expectedSeq` rather than holding a session-wide mutex, an open turn does not have to be a journal's *only* writer (ADR 0040).

`Sessions.note(id, decide)` runs an optimistic check-then-append outside any turn: read the journal, run pure `decide(events)`, and append at `expectedSeq` (retrying `decide` up to eight times on `SeqConflict`). Meanwhile, the open turn simply lands its next write at `expectedSeq + 1`. One guard protects prompt integrity: while a turn is open, `Sessions.note` refuses any `"conversation"`-tagged record with `ConversationInTurn`.

That is how `enqueue` and `takeSteers` (ADR 0042) deliver mid-turn user steering across multiple servers without touching Redis:

```ts title="packages/sdk/src/contracts/queue/queue.usecase.ts"
export const enqueue = Effect.fn("queue.enqueue")(function* (
  session: SessionId,
  id: QueueId,
  input: QueueInput,
  options: { readonly capacity?: number } = {},
) {
  const sessions = yield* Sessions
  const noted = yield* sessions.note(session, enqueued(id, input, options)) // [!code highlight]
  return noted.result
})

export const takeSteers = Effect.fn("queue.take_steers")(function* (session: OpenSession) {
  const taken: Array<WaitingInput> = []
  for (;;) {
    const one = yield* session.transact((events) => {
      const steer = steerable(events) // [!code highlight]
        ? waitingOf(events).find((input) => input.input.delivery === "steer")
        : undefined
      return Effect.succeed({
        draft: Option.map(Option.fromNullishOr(steer), takenDraft),
        result: Option.fromNullishOr(steer),
      })
    })
    if (Option.isNone(one.result)) return taken
    taken.push(one.result.value)
  }
})
```

`enqueue` writes a `plugin.queue.enqueued` note from any HTTP worker — idempotent by `QueueId` on retry — and [the host's loop](/posts/agent-loop-anatomy/) drains waiting steers via `session.transact` strictly when `steerable(events)` holds (never while a tool call is waiting for its result). Cross-process cancellation (`Sessions.cancel`, ADR 0041) uses the exact same optimistic append path, writing `Interrupted` (`cancelled: true`) so whichever server holds the turn halts at its next write or scope boundary.

On the read side, `Feed.frames(session, owner, after, project)` and `serveSse` (ADR 0039) turn any `JournalStorage` into a resumable browser stream:

```ts title="packages/sdk/src/contracts/feed/feed.usecase.ts"
export const serveSse = <E, R>(frames: Stream.Stream<FeedFrame, E, R>, peer: SsePeer): Effect.Effect<void, E, R> =>
  Effect.flatMap(Ref.make(false), (started) => {
    const first = Ref.getAndSet(started, true)
    const send = (frame: FeedFrame) => Effect.flatMap(first, (sent) =>
      sent ? peer.write(encodeSse(frame)) : Effect.andThen(peer.write(ssePreamble), peer.write(encodeSse(frame))))
    return Stream.runForEach(frames, send).pipe(
      Effect.exit,
      Effect.flatMap((exit) => Effect.flatMap(Ref.get(started), (wrote) => Exit.match(exit, {
        onSuccess: () => Effect.andThen(wrote ? Effect.void : peer.write(ssePreamble), peer.end),
        onFailure: (cause) => Effect.andThen(wrote ? peer.end : peer.refuse(statusOf(Cause.findErrorOption(cause))), exit), // [!code highlight]
      }))),
    )
  }).pipe(Effect.raceFirst(peer.closed), Effect.withSpan("feed.serve_sse"))
```

Because `serveSse` holds back the HTTP `200 text/event-stream` preamble until the first frame clears `ownedBy(journal, owner)`, a missing or unauthorized session receives a real `403` or `503` status instead of an empty stream that `EventSource` retries forever. Once open, it replays stored records after `Last-Event-ID` (`after`), emits `FeedReady`, and tails live records and cursor-free token previews until the peer disconnects.

## What it costs

Running one minimal contract from `localStorage` to multi-server Postgres makes three deliberate trade-offs:

- **Envelopes are opaque JSON text in SQL.** `postgresJournal` stores `(session, seq, event)` rather than normalizing plugin fields into relational columns. Cross-session dashboards belong in read-side projections (`SessionIndex`, event listeners, or OTLP telemetry), keeping the write path schema-free when plugins evolve.
- **`holdFor` is a hard run deadline, not a heartbeat lease.** Turn writes do not extend `holdFor`. We chose a fixed ceiling over background heartbeat fibers because a process stuck in a retry loop *will* happily keep pinging a heartbeat while making zero progress; sizing `holdFor` to your maximum turn SLA fences both crashes and zombies.
- **Hot single-session contention is bounded, not queued forever.** If nine concurrent writers hammer `Sessions.note` on the exact same session at the exact same millisecond, the ninth retry gives up cleanly with `Contended` rather than spinning unboundedly against Postgres.
