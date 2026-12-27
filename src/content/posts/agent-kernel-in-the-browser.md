---
title: 'Running a real agent framework and vector search 100% in the browser'
description: 'How Efferent''s 22-lesson /learn workbench runs unmodified @xandreed/core and @xandreed/sdk in a static Astro page — over localStorage, Web Locks, WebGPU, WASM vector search, swappable StepBackends, and governed Agent SDKs.'
pubDate: 2026-12-07
tags: [agents, effect, browser]
series:
  name: 'Architecture of an agent kernel'
  order: 5
---

Open most "interactive agent framework" playgrounds in DevTools and look at the Network tab. Almost immediately you find one of two compromises: either the browser is just a thin text editor `POST`-ing your code to a cloud container, or the page is running a bespoke 300-line mock framework because the real SDK imports `node:fs`, `node:sqlite`, and `process.env` at module load.

When I built [efferent's `/learn` workbench](https://xandreeddev.github.io/efferent/learn/) — twenty-two progressive lessons running from a first `AgentSpec` turn up through conversation branching, confined workspaces, background tasks, `@xandreed/evals` statistical suites, post-turn entity curation, hybrid BM25 + vector search, live `StepBackend` swaps, and governed enterprise Agent SDKs — I wanted one invariant: **the page is a static Astro build on GitHub Pages, and the browser runs the exact, unmodified `@xandreed/core` and `@xandreed/sdk` packages shipped on npm.** No backend server, no mock kernel, no React.

Getting a full agent framework and 384-dimensional vector recall running comfortably inside a browser tab turned out to be the sharpest possible test of our kernel architecture.

## 1. ADR 0024 paid for the workbench before a single UI line existed

We didn't have to "port" Efferent to the browser, because Foundry's static boundary gates (`architecture/no-runtime-imports-core` and `boundaries/illegal-external`) had already outlawed runtime-specific modules inside `@xandreed/core` and `@xandreed/sdk` (ADR 0024):

- `@xandreed/core` and `@xandreed/sdk` import Effect alone — zero `node:*`, zero `bun:*`, zero `process.env`, zero OTLP auth-header exporters.
- Everything bound to an OS or server secret (`directoryJournal`, `sqliteJournal`, `erasablePostgresJournal`, `postgresVectors`, `anthropicModel`, `openAiCompatibleModel`, `diskFiles`, `processShell`, `otlpTelemetry`) lives strictly on `@xandreed/sdk/node`.

In `packages/website/src/learn`, `imports.test.ts` pins that boundary from the consumer side: any import of `@xandreed/sdk/node` anywhere in the workbench or lesson sources fails CI immediately (and `@xandreed/evals` is dynamically imported only when a learner presses "Run evals" in Lesson 13 or "Check the graders" in Lesson 19, keeping every other lesson's bundle untouched).

And to guarantee the editable JavaScript in the browser never drifts from real TypeScript contracts, every lesson keeps its shown code as strings (`*.source.ts`) that **both** run live in the browser *and* transform via `moduleOf` into strict `.ts` modules compiled by `tsc` (`tsconfig.learn.json`) and executed in CI against `scriptedModel`. Later lessons even derive their starter files from earlier lessons by replacing named anchors (`REPLACED`), failing a test the instant an upstream lesson drifts:

```ts title="packages/website/src/learn/lessons/recall-by-meaning/memory.source.ts"
// Lesson 20 derives its memory.ts directly from Lesson 18's tested source by named anchors:
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [WORDS_HEAD, WRAPPED_HEAD],
  ["export const memory = withKnowledge({", "export const memory = withKnowledgeByMeaning({"], // [!code highlight]
  [WALK_LINE, `${WALK_LINE}\n${POOL_LINE}\n${WEIGHTS_LINE}`],
]

export const DEFAULT_MEMORY = replaced(WORDS_MEMORY, REPLACED)
```

What the learner sees and edits in Lesson 20's `memory.ts` pane is genuine `@xandreed/sdk` code — sliders in the UI read and rewrite `limit`, `walk`, `pool`, and `weights` directly in that source text, and invalid edits are refused in the kernel's own words:

```ts title="Lesson 20 — memory.ts in the browser"
import { flatMemory, withKnowledgeByMeaning } from "@xandreed/sdk"

export const memory = withKnowledgeByMeaning({
  speaker: ["i", "me", "my"],
  stopWords: ["a", "an", "and", "are", "at", "be", "do", "does", "for", "from", "in", "is", "of", "on", "the", "to", "what", "where", "who", "with"],
  limit: 8,
  walk: 4,
  pool: 50,
  weights: { seed: 1, words: 0.5, meaning: 1.5 }, // [!code highlight]
})(flatMemory)
```

## 2. Durable browser journals: `webStorageJournal` and Web Locks

Lessons 7 (*Keep the conversation*) and 15 (*Branches*) persist real journals across page reloads and tab switches. In `@xandreed/sdk`, `webStorageJournal` depends on a five-method `KeyValueStore` structural interface (`length`, `key`, `getItem`, `setItem`, `removeItem`) — naming zero DOM globals so unit tests pass a `Map` while the browser hands it a prefixed view of `window.localStorage`:

```ts title="packages/sdk/src/plugins/journal-web-storage/web-storage.adapter.ts"
// Events written first, header last: the header is what makes a session exist,
// so a fork refused partway (QuotaExceededError) rolls back and never leaves a half-made branch.
const written: Array<string> = []
return Effect.try({
  try: () => {
    texts.forEach((text, at) => {
      storage.setItem(eventKey(branch.id, at + 1), text ?? "")
      written.push(eventKey(branch.id, at + 1))
    })
    storage.setItem(headerKey(branch.id), value) // [!code highlight]
  },
  catch: (error) =>
    new JournalStorageError({
      reason: "Unavailable",
      message: `the storage refused: ${error instanceof Error ? error.message : "it gave no reason"}`,
    }),
}).pipe(Effect.tapError(() => Effect.sync(() => written.forEach((key) => storage.removeItem(key)))))
```

Each session header lives at `<prefix><id>:header` and each record at `<prefix><id>:<seq>`, checking optimistic concurrency (`SeqConflict`) and turn-claim deadlines (`PastDeadline`) in one synchronous step — and passing the exact same `journalStorageConformance` kit as Postgres and SQLite. Because `localStorage` is shared across every tab of an origin, the workbench acquires an exclusive browser **Web Lock** (`whenWriter`) while open so a second tab waits cleanly rather than racing appends, while `sessionStorage` keeps each tab's code edits and selected branch independent.

## 3. Four browser model backends — and per-request stream cancellation

Because a kernel turn loop only asks Effect for `LanguageModel.LanguageModel`, switching the workbench's model picker swaps one `Layer` beneath the learner's untouched loop:

1. **Echo:** an instant, deterministic in-browser rule model pairing tool calls via the kernel's `paired` rule (with negative-control tests proving every lesson fails when its required concept is broken).
2. **WebGPU (`WebLLM`) and CPU Web Worker:** local open-weights models running on the learner's own GPU or CPU, cached in browser storage.
3. **Chrome's built-in Prompt API** and **bring-your-own AI Gateway key**.

Lesson 17 (*Background tasks*) exposed a classic browser concurrency bug: an async background task runs in its own child session *at the same time* the main chat session is answering the user. If stopping or timing out one stream calls a global `engine.interruptGenerate()`, the background task kills the main chat's generation! Every browser model adapter in `/learn` therefore tracks per-request tickets in its `Stream` finalizer (`modelStream`): cancelling a fiber drops its queued ticket if waiting, and calls `interruptGenerate` on WebLLM (or aborts by request ID on the CPU worker) *only* when that specific fiber owns the active generation.

## 4. Hybrid vector search in WASM + 310 KB `int8`-quantized world vectors

Lesson 20 (*Recall by meaning*) runs `withKnowledgeByMeaning` over a 554-day world containing **374 entities, 557 standing memories, and 2,141 journal records** — ranking entities, BM25 keywords, and 384-dimensional `e5-small-v2` embeddings right inside the tab.

Two engineering tricks make that instantaneous instead of freezing the browser:

First, `loadEmbedder` (`src/learn/models/meaning.ts`) runs quantized `e5-small-v2` (q8 ONNX on `device: "wasm"`) inside a dedicated Web Worker, decoding every worker message with Effect `Schema`. Before the learner clicks **"Load the embedder"**, the page's `Embedder` layer intentionally fails every call with `EmbedFailed`:

```ts title="packages/website/src/learn/models/meaning.ts"
export const loadEmbedder = async (
  onProgress: (text: string) => void,
  makeWorker: () => MeaningWorker = meaningWorker,
): Promise<EmbedderService> => {
  const ask = await loaded(onProgress, makeWorker)
  return Embedder.of({
    model: EMBEDDER_MODEL,
    embed: (texts, as) =>
      texts.length === 0
        ? Effect.succeed([])
        : Effect.tryPromise({
            try: () => ask({ type: "embed", texts: [...texts], as }), // [!code highlight]
            catch: (error) => new EmbedFailed({ message: `The embedder failed: ${String(error)}` }),
          }).pipe(Effect.flatMap(validateVectors)),
  })
}
```

That turns initialization into a live lesson: before loading the 34 MB WASM model, `withKnowledgeByMeaning` catches `EmbedFailed` and degrades cleanly to entity + BM25 lexical recall without failing a single turn.

Second, embedding 557 world passages on WASM every time a learner clicks **"Load the world"** would burn seconds of CPU for static text. Remember from [connected memory](/posts/connected-memory-and-erasure/) that the kernel keys every vector in `VectorStore` by `meaningKey(model, text)` (`model + "\n" + sha256(text)`). So at build preparation we ran the exact same Chrome WASM worker over all 557 sentences, quantized each 384-float vector into **one `float32` scale + 384 signed `int8` bytes** in base64 (~310 KB total, lazy-imported only when "Load the world" is clicked), and pre-populated `inMemoryVectors()` under `meaningKey`:

```ts title="packages/website/src/learn/lessons/recall-by-meaning/shipped.ts"
export const encodeVector = (vector: ReadonlyArray<number>): string => {
  const largest = vector.reduce((most, number) => Math.max(most, Math.abs(number)), 0)
  const scale = largest === 0 ? 1 : largest / 127
  const bytes = new Uint8Array(4 + vector.length)
  new DataView(bytes.buffer).setFloat32(0, scale, true)
  vector.forEach((number, at) => { bytes[4 + at] = Math.round(number / scale) & 0xff }) // [!code highlight]
  return btoa(String.fromCharCode(...bytes))
}
```

When `withKnowledgeByMeaning` runs on the learner's query, `store.has(keys)` finds all 557 content hashes already indexed — so the WASM worker embeds **one** sentence (the user's prompt) in milliseconds, and CI tests assert against the exact same decoded `int8` cosines the browser displays.

## 5. Live Context and Graph inspection from pure journal folds

Neither the **Context** waterfall tab nor the **Entity Graph** SVG tab reaches into private runtime hooks. Both are pure state projections over public kernel folds and `Core` events:

- `trace-model.ts` folds `turnsOf(journal)` alongside `CurrentTurn`-tagged prompt traces to diff consecutive prompts line-by-line, highlight warm cached prefixes, and flag clipped tool outputs (`sent as a pointer: N tok kept in the journal`) by comparing stored bytes against sent bytes.
- `graph-model.ts` folds `knowledgeOf(knowledgeJournal)` and listens to `plugin.knowledge.recalled` on `Core.events` — lighting up seed entities, 1-hop bridge edges, BM25 vs. vector cosine ranks, `before that:` temporal replacements, and any quote the curator check dropped.

## 6. Lessons 21–22: live `StepBackend` swaps, governed SDKs, and conformance kits in the tab

In `0.31.0` ([Free-algebra agents, from scratch](/series/free-algebra-agents-from-scratch/)), every lesson in `/learn` builds its agent definition on Tier 1 (`agent(...).system(...).tools(...).use(...)` and `defineTool`), and the final two lessons turn the workbench into an interactive conformance lab:

- **[Lesson 21 (*Portable agents*)](https://xandreeddev.github.io/efferent/learn/portable-agents/)** splits the code pane into `definition.ts`, `agent.ts`, and `engine.ts`. Pressing **Run kit** executes all seven `stepBackendConformance` checks directly against the learner's edited `engine.ts` inside the browser tab. One-click experiments swap `nativeStepBackend` for `promiseForeignStepBackend` or wrap it in `durableReplayStepBackend({ runId })` without touching `definition.ts` — and deliberately breaking concurrent result ordering trips `parallel-pair-order` on the spot.
- **[Lesson 22 (*Capabilities, staged flows, and your own SDK*)](https://xandreeddev.github.io/efferent/learn/enterprise-sdk/)** splits the editor across `capability.ts` (`defineCapability`), `flow.ts` (`flow.loop` + dual-carrier `P.*` pattern guards), `sdk.ts` (`createAgentSdk` with `requiredFacets` and an `enforced` floor), and `agent.ts`. Pressing **Run kit** executes all four `capabilityConformance` checks and all three `flowConformance` checks in memory in milliseconds while learners test PCI card-digit refusals, automatic repair notes, and mandatory `risk: "critical"` refund approvals live in the tab.

## What it costs

- **`localStorage` is ~5 MB and synchronous.** `webStorageJournal` is rock-solid for twenty-two lessons, branching sessions, and multi-hundred-turn transcripts, and wrong for gigabyte media or huge codebase snapshots — production browser apps outgrowing 5 MB should back `JournalStorage` and `MediaStore` with IndexedDB or OPFS (and verify it with `journalStorageConformance`).
- **Small browser LLMs choke on long structured extraction prompts.** Lesson 18's curation prompt runs ~1,100 to 2,100 tokens of strict multi-list JSON extraction — comfortable for remote models, brittle for tiny local WebGPU weights. When a local browser model is selected, the workbench routes background curation to deterministic rule extraction and discloses `BY_RULE` right in the status bar rather than pretending a 1B model curated 374 entities reliably.
- **First-run WASM weights cost a 34 MB download.** Quantized `e5-small-v2` downloads ~34 MB once (cached thereafter in the browser's Cache API or IndexedDB), which is why Lesson 20 loads it strictly on button press with live byte progress and graceful BM25 fallback before it finishes.
- **Dual JS/TS source verification takes test discipline.** Letting learners edit plain JavaScript in the browser with zero bundler compile step in the loop means runtime mistakes must fail with clear file-attributed messages (`wrong-values.test.ts` pins every editable file across all 22 lessons) while `tsconfig.learn.json` holds every starter and experiment to full Effect 4 type safety.
