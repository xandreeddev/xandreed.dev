---
title: 'Connected memory, hybrid recall, and true erasure over an append-only journal'
description: 'How an agent extracts quote-verified entity graphs, fuses BM25 + vector + 1-hop recall, and still honors GDPR erasure across append-only journals and pgvector.'
pubDate: 2026-12-03
tags: [agents, ai, effect]
series:
  name: 'How an agent remembers'
  order: 4
---

Put two requirements for long-term agent memory on the same whiteboard and watch them fight:

1. **Remember connected facts across conversations without hallucinating them** — over an append-only event journal so every memory traces back to what was said, when it changed, and what it replaced.
2. **Honor multi-tenant isolation and GDPR right-to-erasure** — when a user deletes a conversation or asks to be forgotten, every trace of those words, their derived memories, their pgvector embeddings, and any *later* memories inferred while those words were in view must vanish cleanly, even under concurrent multi-server traffic.

"Append-only journal" and "true erasure" sound like a contradiction. Most agent memory libraries dodge one half: either they dump unverified LLM summaries into a mutable vector database that silently accumulates contradictions, or they build an immutable event log that traps user PII forever.

Here is how [efferent](https://github.com/xandreeddev/efferent) `v0.26.0` solves both halves together across `@xandreed/sdk` and `@xandreed/sdk/node` (ADRs 0022–0025 and 0046–0051).

## 1. Post-turn curation: quote verification and atomic `replaces`

A model in the middle of answering a user shouldn't spend latency managing a database via memory-CRUD tool calls if background curation can extract clean structure after the turn closes. In `@xandreed/sdk`, `curate` writes a turn's transcript as a `plugin.knowledge.source` into the owner's dedicated knowledge session (`ownedKnowledgeSession(owner)`, keyed deterministically as `"plugin.knowledge/" + sha256(owner)`), runs the `Curator` outside any open session lock, and passes the proposed JSON through pure deterministic validation (`staged`).

`staged` refuses to trust the curator's word on three fronts:

- **Verbatim quote checks against non-assistant evidence.** Every extracted memory (`"Ana works at Acme Labs"`) and restatement must include a `quote` of at most 300 characters. `staged` folds case, accents, and punctuation (`"João"` → `"joao"`) and checks that the quote appears inside `evidenceOf(source)` — strictly what the user said, a tool returned, or the host wrote. **The assistant's own words and tool-call arguments never count as evidence.** If the model hallucinated a fact in its reply and the curator tries to save it, `saidBy` returns `None` and drops it (`DROPPED_BECAUSE.quoteNotSaid`).
- **Entity deduplication and bounded graph edges.** Proposed entities whose folded name matches an existing entity or alias merge automatically; memories citing unknown entities or more than 8 entities are dropped.
- **Atomic temporal supersession (`replaces`).** People move cities and change jobs. Deleting old facts loses history ("where did Ana work *before*?"); keeping both flatly feeds the model a contradiction. When a new memory supersedes an older standing memory that shares a common entity, `draftsOf` records `replaces: { ids, why: "changed" | "wrong" }` directly inside the single `plugin.knowledge.memory` append (ADR 0049):

```ts title="packages/sdk/src/contracts/knowledge/knowledge-curation.entity.functions.ts"
const ends = memory.ends.filter(taken)
return [
  stored(memoryEvent, {
    id, kind: memory.kind, text: memory.text, about, quote: memory.quote, by: memory.by, source: source.id,
    ...Option.match(memory.on, { onNone: () => ({}), onSome: (on) => ({ on }) }),
    ...Arr.match(ends, { onEmpty: () => ({}), onNonEmpty: (ids) => ({ replaces: { ids, why: memory.why } }) }), // [!code highlight]
  }),
]
```

Because replacement and supersession commit in one event, no concurrent reader ever sees both facts standing at once. And when a memory that replaced an earlier `"changed"` fact is recalled later, `knowledgeNote` renders the lineage inline without exposing internal IDs:

```text
Ana works at Zephyr Bio (said on 2026-11-19)
  before that: Ana works at Acme Labs (said 2 times, last 2026-09-04, until 2026-11-19)
```

## 2. Three-list rank fusion + 1-hop entity walk

Vector similarity alone fails multi-hop relational queries. Ask *"Which city is my partner's company headquartered in?"* and neither `"The user's partner is Ana"` nor `"Zephyr Bio is in Lisbon"` shares high cosine similarity with the whole question in isolation — you need entity traversal. Conversely, pure entity/BM25 search misses paraphrases like *"Any dietary restrictions I mentioned?"* against `"The user avoids shellfish."`

`withOwnedKnowledgeByMeaning` (and, as of ADR 0051, standalone `recallOwnedKnowledgeByMeaning` for explicit search tools and HTTP endpoints) combines all three signals in `recallKnowledge` before appending a transient `hostNote` at the cache-safe tail of the prompt:

1. **Seed resolution (`seedsOf`):** Matches entity names, aliases, and person first names in the latest user message (falling back to the previous turn when none appear), plus the user's root entity whenever speaker words (`"i"`, `"me"`, `"my"`) appear.
2. **Weighted reciprocal rank fusion (`FUSION_K = 10`):** Builds three ranked lists over standing memories (plus `"changed"` predecessors standing in for what replaced them) — memories **about a seed entity**, memories matched by in-kernel **BM25 (`keywordScores`, `k1 = 1.2, b = 0.75`)**, and memories ranked by **vector cosine similarity** — fusing place `p` across lists via `weight / (10 + p)`:

```ts title="packages/sdk/src/contracts/knowledge/knowledge-recall.entity.functions.ts"
const FUSION_K = 10
const weighed = (place: { readonly place: number } | undefined, weight: number): number =>
  place === undefined ? 0 : weight / (FUSION_K + place.place - 1)

// Each candidate accumulates rank mass across seed, BM25 words, and vector meaning lists:
fused:
  weighed(seedPlace.get(one.memory.id), weights.seed) +
  weighed(wordsPlace.get(one.memory.id), weights.words) +
  weighed(meaningPlace.get(one.memory.id), weights.meaning) // [!code highlight]
```

3. **1-hop subject bridge walk (`bridges` → `walked`):** From the top 3 memories about a seed (`"The user's partner is Ana"`), recall extracts every *other* entity mentioned (`Ana`) as a bridge, then walks one hop to select up to `walk` standing memories whose primary subject (`about[0]`) is that bridge (`"Ana works at Zephyr Bio"`). And if the remote `Embedder` times out (`EmbedFailed`), recall logs a deduplicated warning and degrades gracefully to seed + BM25 without failing the user's turn.

## 3. `meaningKey`: vectors as a zero-PII disposable index

Most RAG pipelines store `{ id, text, metadata }` inside their vector table, turning pgvector into a second PII database to audit. Following ADR 0021 ("vectors are an index of the journal") and ADR 0049, Efferent stores **zero sentences and zero memory IDs** in `VectorStore` / `VectorSpaces`. Every vector is keyed strictly by model name and SHA-256 of the sentence's UTF-8 bytes:

```ts title="packages/sdk/src/contracts/knowledge/knowledge-recall.entity.functions.ts"
export const meaningKey = (model: string, text: string): Result.Result<VectorKey, string> =>
  Result.flatMap(checkedModel(model), (named) => {
    const key = `${named}\n${mediaHashOf(new TextEncoder().encode(text))}` // [!code highlight]
    return Result.mapError(vectorKey(key), () => `a memory's key is 1 to ${KEY_LIMIT} characters, and this one is ${key.length}`)
  })
```

A key listing (`VectorSpaces.keys`) reveals only hashes. Lose the entire vector table and the next `recallOwnedKnowledgeByMeaning` lazily re-embeds missing standing sentences in chunks of 32 from the journal. Pre-ship quantized vectors in a static browser bundle under `meaningKey` (as `/learn` Lesson 20 does!) and `store.has(keys)` finds them immediately with zero network calls.

## 4. Reconciling append-only journals with GDPR erasure

Now the hard part: Alice deletes Conversation 12 — or exercises a full GDPR erasure request across a multi-writer Postgres cluster. How do you erase facts from an append-only architecture without race windows, broken sequence numbers, or zombie embeddings?

### Dual-branded `OwnerId` and child-session discovery

First, ownership is enforced in the type system. `OwnerId` (ADR 0046, refined in ADR 0050) trims input, rejects blank strings and reserved `plugin.*` prefixes, and carries both brands (`Brand<"Owner"> & Brand<"OwnerId">`), so an unvalidated session string can never slip into `PassageStore` or `ownedKnowledgeSession`. Sub-agents often run in child sessions under a reserved `plugin.tasks` owner so they don't clutter a user's chat list; `conversationOwner` walks `SessionHeader.parent` up to the root human owner (refusing mixed-human chains with `OwnerRefused`), and `SessionIndex.children(parent)` (ADR 0051) pages every direct child session regardless of `plugin.*` owner so parent erasure misses nothing.

### Phase 1: Tombstones, `visibleRecords`, and downstream `reset`

Deleting records in-place *first* creates a crash window: if redaction fails halfway, readers see half-deleted state, and an in-flight `Curator` fiber that read the journal two seconds ago can finish its LLM call and write the erased PII right back!

Instead, `eraseSources` / `eraseKnowledgeOf` runs an erasure turn on the knowledge session that **appends `plugin.knowledge.tombstone` first** (ADR 0048):

```ts title="packages/sdk/src/contracts/knowledge/knowledge.entity.functions.ts"
// Unexported `foldOf` is never reachable directly; every reader folds `visibleRecords(journal)`:
export const visibleRecords = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<StoredEvent> =>
  visibleOf(journal, decidedOf(journal)) // [!code highlight]
```

The moment that single tombstone event commits:
- **Immediate reader invisibility:** `knowledgeOf` and `keptFrom` fold `visibleRecords(journal)`, never raw stored events. Every record of an erased source — and any orphan entity no remaining memory references — vanishes instantaneously for all readers, even before physical redaction runs.
- **In-flight curator fencing:** Every `plugin.knowledge.tombstone` increments `knowledge.erasures.generation` and records SHA-256 `conversationKeyOf` tombstones. Any in-flight `Curator` fiber checks `standingIn` inside its commit transaction, sees the generation moved (`stale` or `erased`), and discards its output.
- **Downstream turn `reset`:** What if Alice erases Turn 2 of a conversation, but Turn 5 is kept? Turn 5's curator originally ran with Turn 2 in its context window and existing entity graph — its extracted memories may be contaminated by Turn 2! `tombstoneOf` automatically places every *later* source of that same conversation (`said.turn < at.turn`) into `reset`: stripping its stored `context`, hiding everything its old curation produced, and returning the source to `Pending` so `curateAgain` re-curates Turn 5 cleanly without Turn 2:

```ts title="packages/sdk/src/contracts/knowledge/knowledge.entity.functions.ts"
export const tombstoneOf = (
  knowledge: SessionId,
  journal: ReadonlyArray<StoredEvent>,
  sources: ReadonlyArray<SourceId>,
): KnowledgeTombstoneData => {
  const all = knowledgeOf(journal).sources.map((one) => one.source)
  // ...key each erased turn by sha256(knowledgeSession + "\n" + conversationSession):
  const erased = all.filter((one) => named.has(one.id) || Option.exists(keyOf(one), (at) => turns.has(`${at.conversation} ${at.turn}`)))
  const gone = new Set(erased.map((one) => one.id))
  const reset = all.filter((one) =>
    !gone.has(one.id) &&
    Option.exists(keyOf(one), (at) => [...turns.values()].some((said) => said.conversation === at.conversation && said.turn < at.turn)), // [!code highlight]
  )
  return { turns: [...turns.values()], conversations: [], sources: erased.map((one) => one.id), reset: reset.map((one) => one.id), whole: false }
}
```

### Phase 2: Compare-and-set `JournalErasure.redact` and generation-locked `postgresVectors`

Right after the tombstone lands (and resumable via `finishErasures` after any crash), `redactFresh` calls `JournalErasure.redact(id, changes)` across `erasablePostgresJournal`, `erasableSqliteJournal`, or `erasableDirectoryJournal` (ADR 0050).

`redact` is an atomic **compare-and-set** (`Redaction.was`): it replaces hidden records at their exact `seq` with content-free `plugin.knowledge.erased` stubs (and scrubs failed turn error reasons to `"erased"` so listener error messages can't retain quoted PII) *only* if no concurrent writer modified those places (`SeqConflict` retries cleanly). Because `seq` positions never shift, pointers and SSE `Last-Event-ID` cursors keep working without renumbering.

Finally, vector and passage stores close the distributed race window via **generation locks** (`postgresVectors` and `postgresPassages`, ADRs 0047–0049):

```ts title="packages/sdk/src/node/vectors-postgres/postgres-vectors.adapter.ts"
const held = yield* index.holdGeneration(space) // row-level lock on the space's generation
if (Option.isNone(held) || (Option.isSome(at) && held.value.generation !== at.value)) {
  return yield* Effect.fail(new VectorsRefused({
    reason: "erased", // [!code highlight]
    message: `The space ${space} was dropped since generation ${at} was read: nothing of this put was kept.`,
  }))
}
```

When an owner erases knowledge (or asks to forget a specific fact, which `ownedMeaningEpoch` detects via `forgottenTexts`), `VectorSpaces.drop` takes the space's exclusive lock, increments the `generations` counter, and deletes the space's vectors (refusing snapshot-isolated transactions above `READ COMMITTED` with `ErasureRefused` so concurrent inserts cannot hide behind MVCC snapshots). Any concurrent recall fiber trying to `put` embeddings computed from pre-erasure state hits the moved generation and fails closed with `VectorsRefused { reason: "erased" }`. Document passages in `PassageStore` (`postgresPassages`) follow the exact same `Generation` contract: `put(owner, source, model, entries, at)` requires the generation read *before* chunking the document, so `PassageStore.erase(owner)` fences in-flight document indexers identically.

## What it costs

- **Curation spends background tokens.** Two-pass extract + review (`options.review !== false`) costs two background LLM calls per curated turn (or one with `review: false`). Hosts with high-volume ephemeral chatter should pass an `options.screen` filter to drop turns not worth curating before opening a knowledge turn.
- **Mid-conversation erasure triggers re-curation.** Because `tombstoneOf` resets later turns of the same conversation to prevent downstream leakage, erasing Turn 1 of a 10-turn chat requires `curateAgain` to re-extract Turns 2–10 if you want their uncontaminated facts back.
- **Hash-keyed vector spaces drop whole on `"asked"` forgetting.** Because `meaningKey` intentionally stores no reverse mapping or raw text in `VectorSpaces`, forgetting a single sentence whose hash is still present drops that owner's vector space and lazily re-embeds their remaining standing sentences (typically a few hundred short lines, 32 per batch) on the next query.
- **Postgres erasure requires `READ COMMITTED`.** Calling `JournalErasure` or `VectorSpaces.drop` inside a host transaction running at `REPEATABLE READ` or `SERIALIZABLE` fails explicitly with `ErasureRefused`, because an MVCC snapshot cannot see — and therefore cannot guarantee deleting — rows committed by another connection after the snapshot opened.
