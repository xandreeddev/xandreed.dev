---
title: 'Prompt caching is a design property, not a billing detail'
description: 'An agent re-sends 95% of its prompt every step. Whether you pay full price again is decided by your memory contract, pointers, and journal, not a flag.'
pubDate: 2026-06-09
tags: [ai, agents]
---

By step thirty of a coding turn, an agent is sending its provider a prompt north of a hundred thousand tokens — and roughly 95% of those bytes are identical to the bytes it sent seconds ago. **Prompt caching** is the provider-side feature that notices: instead of re-computing KV state for the unchanged prefix of your request at full input price, the provider serves it from cache and bills the warm prefix at a fraction of the fresh rate. On Anthropic, a 5-minute cache read costs 0.1× the base input price; OpenAI and Gemini discount cached prefix tokens steeply too.

A tenth. On the bulk of every request an agent ever makes. That is not an optimization you sprinkle on before launch — it is the difference between an agent that is economically viable to run all day and one that isn't. And here is the part that reshaped [efferent](https://github.com/xandreeddev/efferent)'s `v0.26.0` kernel: whether you actually *get* that discount is not something a provider client configures on its own. It is a structural invariant that your journal, tool-output bounding, compaction, and context wrappers either preserve or destroy. One function in the wrong place — a `new Date()` in the system prompt, a sliding window that drops one old turn per message, a tool output rewritten in place — and you silently pay full price forever, with zero errors anywhere.

This post is the tour from wire to kernel: why agents live or die by prefix stability, how `@xandreed/sdk/node` shapes requests and settles `ModelSpend` across OpenAI-compatible and Anthropic endpoints, and the four kernel invariants that keep the prefix warm by construction.

## The agent shape of the problem

A stateless chat call sends one prompt and exits. An agent loop sends the transcript, receives tool calls, runs them, appends the tool results, and immediately sends the entire transcript *again*:

```ts
for (let step = 1; step <= maxSteps; step++) {
  const prompt = Prompt.make([{ role: "system", content: system }, ...(yield* memory.context(session))])
  const answer = yield* modelAnswer(LanguageModel.streamText({ prompt, toolkit, disableToolCallResolution: true, toolCallValidation: "deferred" }), session)
  if (answer.toolCalls.length === 0) return answer.text
  for (const call of answer.toolCalls) yield* callTool(toolkit, call, session)
}
```

Look at what hits the wire across one multi-step turn. Step one: tool declarations, system text, user message — say 10k tokens, all cold. Step two: all 10k bytes again, plus one assistant tool call and one tool result — 14k tokens, of which 10k were processed two seconds earlier. By step twenty the request is 80k tokens and the genuinely new tail is the last 2k. Without caching, a twenty-step turn bills the early prefix twenty times over; with caching, the quadratic cost curve in conversation length flattens toward linear.

## One mental model: the byte-stable prefix

Every major provider caches on the same physical primitive: a **byte-stable prefix**. The cache key hashes the rendered bytes of your request from byte zero forward — tool definitions first, then system instructions, then messages in order. A request hits the longest previously cached prefix and pays full compute only on the tail after the divergence point.

The brutal corollary: **one changed byte invalidates everything downstream of it.** The cache does not diff; it matches prefixes.

```text
step 1:  [tools][system][user]                               ← cold, cache written
step 2:  [tools][system][user][asst][tool_res]               ← prefix hit, tail cold
step 3:  [tools][system][user][asst][tool_res][asst][tool…]  ← longer hit, tiny tail
         ───────────────────── warm ────────────────^─ cold ─
```

Everything else is a direct consequence of that diagram:

- **Timestamps up top are poison.** `Current time: 14:32:07` in the system prompt mutates byte ~20 on every step, guaranteeing 0% cache hits forever.
- **Tool schemas must stay ordered and stable.** Reorder a toolkit or strip tools on a final step and byte zero shifts; the whole conversation misses cold.
- **Dynamic per-request context belongs at the very tail.** Appending transient facts or clock notes *after* the conversation history invalidates nothing before them.
- **Stored history is immutable.** Mutating message 3 to "clean it up" forces a full-price re-read of messages 4 through 40.

## OpenAI & Gemini: implicit prefixes, per-session routing hints

On OpenAI and Gemini's chat-completions wires, prefixes past the provider's minimum token threshold cache automatically — no block markers required. What *does* matter on OpenAI's sharded fleet is routing: requests hit cache entries on the replica they land on. Sending `prompt_cache_key` routes turns of the same conversation to the same cache lane without cross-evicting concurrent sessions.

In `@xandreed/sdk/node`, `openAiCompatibleModel` exposes per-call request fields via a `Context.Reference`, `OpenAiCompatibleRequest`, so a host stamps `prompt_cache_key` per session around the stream without rebuilding the model `Layer`:

```ts title="packages/sdk/src/node/model-openai-compatible/openai-compatible-request.port.ts"
export const OpenAiCompatibleRequest = Context.Reference<OpenAiCompatibleRequestOptions>(
  "@xandreed/sdk/node/OpenAiCompatibleRequest",
  { defaultValue: () => ({}) },
)
```

```ts
// Around one session's streamText call: stable routing lane per conversation, no new Layer.
const stream = LanguageModel.streamText({ prompt, toolkit }).pipe(
  Stream.provideService(OpenAiCompatibleRequest, {
    body: { prompt_cache_key: session.id }, // [!code highlight]
  }),
)
```

On the response path, `openAiCompatibleModel` reads `prompt_tokens_details.cached_tokens` (and Gemini's cached token counts on its compatible wire) into Effect AI's `usage.inputTokens.cacheRead`, stamps `gen_ai.usage.cache_read.input_tokens` onto the `LanguageModel.streamText` span, and settles the `ModelSpend` hold at the discounted `cacheRead` rate when priced.

## Anthropic: opt-in `cache_control` and honest token accounting

Anthropic's Messages API caches **nothing** until you ask. Omit `cache_control` and every step silently re-reads 100k tokens at full input price forever. Worse, Anthropic bills cache *writes* at a premium (~1.25× base input for the 5-minute `ephemeral` tier, ~2× for the 1-hour tier) while discounting cache *reads* to 0.1× base input. Caching is an explicit bet that the prefix will recur.

Historically, clients hand-rolled a three-breakpoint dance across the message array — one marker on the final system block, two moving markers on the newest non-system blocks (legal only because Anthropic excludes `cache_control` metadata from the content hash, and bounded by Anthropic's hard limit of four breakpoints per request). Anthropic's Messages API now supports top-level automatic prefix placement directly in the request config, advancing the ephemeral breakpoint to the last cacheable block on each turn while respecting explicit per-block markers when a host sets them.

`@xandreed/sdk/node`'s `anthropicModel` turns `5m` caching on by default (with `"1h"` or `"off"` as explicit options) and prices both `cacheRead` and `cacheWrite` directly in the `ModelSpend` ledger:

```ts title="packages/sdk/src/node/model-anthropic/anthropic.adapter.ts"
const inner = yield* AnthropicLanguageModel.make({
  model: options.model,
  config: {
    ...Option.match(bound, { onNone: () => ({}), onSome: (cap) => ({ max_tokens: cap }) }),
    ...(options.cache === "off"
      ? {}
      : { cache_control: { type: "ephemeral", ...(options.cache === "1h" ? { ttl: "1h" } : {}) } }), // [!code highlight]
    ...(options.effort === undefined ? {} : { thinking: { type: "adaptive" }, output_config: { effort: options.effort } }),
  },
}).pipe(Effect.provideService(AnthropicClient.AnthropicClient, charged))
```

There is a subtle accounting trap on Anthropic's wire: `usage.input_tokens` reports *only* the uncached tail, excluding both `cache_read_input_tokens` and `cache_creation_input_tokens`. If you don't fold them back together, a 120k-token turn that hit 98% cache claims it used 2,400 input tokens — lying to your context-budget gauge and mispricing the ledger. `anthropicModel` normalizes all three before reporting usage to `ModelSpend`:

```ts title="packages/sdk/src/node/model-anthropic/anthropic.adapter.ts"
const reportedOf = (usage: MessageUsage): Reported => {
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  return {
    input: (usage.input_tokens ?? 0) + cacheRead + cacheWrite, // [!code highlight]
    output: usage.output_tokens ?? 0,
    cacheRead,
    cacheWrite,
    billed: undefined,
  }
}
```

When you configure `anthropicModel` with `{ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }`, worst-case reservation happens *before* the HTTP request leaves, and settlement prices fresh input, cache writes, and 0.1× cache reads from the same normalized report.

## Four ways the kernel enforces prefix stability

Request flags only ask the provider to check its cache; **the rest of your framework decides whether the bytes actually match**. In Efferent `v0.26.0`, four architectural rules make prefix stability a tested property rather than wishful thinking:

### 1. Why `windowMemory` was deleted, not deprecated (ADR 0037)

Early versions of the kernel shipped `windowMemory({ budgetTokens })`: once a conversation crossed the budget, it dropped the oldest whole turn so the remaining turns fit. Look at what happens on every message after the window fills:

- Turn 15 overflows → drop Turn 1 (`context` starts at Turn 2: **100% cache miss**).
- Turn 16 overflows → drop Turn 2 (`context` starts at Turn 3: **100% cache miss**).
- Turn 17 overflows → drop Turn 3 (`context` starts at Turn 4: **100% cache miss**).

The memory plugin designed to make long conversations cheap forced every single request to pay full cold-input prices on the entire window. In ADR 0037 we deleted `windowMemory` outright. The kernel's bounded memory is **`summaryMemory`**: when closed turns cross `budgetTokens`, it folds old turns in one batch into a durable `plugin.summary.summarized` record. You pay one deliberate prefix rebuild at the fold, and every subsequent step hits the new summary prefix warm until the next batch fold.

### 2. Stateless pointers instead of mutating old tool outputs (ADR 0011)

What happens when `readFile` dumps a 30,000-token JSON fixture into step 2? If you summarize or truncate old tool results *after* the turn ends, you mutate step 2's bytes on turn 2 and invalidate the prefix.

Instead, `flatMemoryWith({ pointers })` and `summaryMemory({ budgetTokens, pointers })` read every journal record through one pure function, `pointed({ overTokens, previewTokens })`, and pair it with the `ReadResult` tool:

```ts title="packages/sdk/src/contracts/memory/pointer.entity.functions.ts"
export const pointed = (options: PointerOptions): ((record: StoredEvent) => Option.Option<Message>) => {
  const { overTokens, characters } = Result.getOrThrowWith(checked(options), (problem) => new Error(problem))
  return (record) => Option.map(messageOf(record), (message) => {
    if (message._tag !== "ToolResult" || message.whole === true || message.name === READ_RESULT) return message
    const text = resultText(message.result)
    if (estimateTokens(text) <= overTokens) return message
    const pointer = pointerText(record.seq, text, previewOf(text, characters)) // [!code highlight]
    return pointer.length < text.length ? { ...message, result: pointer } : message
  })
}
```

The journal keeps the full 30,000-token result at `record.seq`. Because `pointed` is a pure function of that single immutable record — never of "how old the turn is" — the model sees the exact same `previewTokens` preview + `readResult({ result: seq, from })` pointer in the step that fetched it *and* twenty turns later. `memoryConformance` pins this explicitly in its `pointer-stable` check.

### 3. `memoryWrapperConformance`: dynamic context only at the tail (ADR 0005)

Cross-session facts (`withFacts`), hybrid entity/vector recall (`withOwnedKnowledgeByMeaning`), and skill reload hints (`withReloadNote`) all inject dynamic context that changes from turn to turn. Put any of that into the system prompt and your prefix dies.

Every memory wrapper in `@xandreed/sdk` is tested against `memoryWrapperConformance`, which enforces two laws:

```ts title="packages/sdk/src/contracts/memory/memory.conformance.ts"
check("the wrapped context starts with the inner memory's, whole and in order", "starts-with-inner", (wrapped, inner, kit) => Effect.gen(function* () {
  yield* kit.pastTurn("What is a fiber?", "A light thread.")
  yield* kit.toolTurn("What is 2 + 3?", "kit-call-1", true)
  const session = yield* kit.openTurn("And a scope?")
  const below = yield* inner.context(session)
  const context = yield* wrapped.context(session)
  yield* expect("starts-with-inner", show(context.slice(0, below.length)) === show(below), // [!code highlight]
    `the wrapped context ${show(context)} does not start with the inner memory's ${show(below)}`)
}))
```

`starts-with-inner` proves the wrapper leaves the inner memory's prefix byte-for-byte intact and appends its `hostNote(...)` strictly at the tail. `own-records` proves it never stores that transient note as a `conversation` record — so next turn's history doesn't accumulate stale notes in the middle of the prefix.

### 4. Watching the receipt on every call

Silent properties regress silently unless you measure them. `modelAnswer` records `cachedInputTokens` onto every `conversation.assistant.message` in the journal, while the Node charge layer exports `efferent.model.tokens` split by `efferent.token.kind` (`input`, `cache_read`, `cache_write`, `output`) and stamps settled `efferent.model.cost` onto every call span. If `cache_read` craters mid-session, you see the exact step where the prefix broke — in tests or in Grafana, not three weeks later on an invoice.

## What it costs

- **Short ephemeral TTLs punish human pauses.** The default 5-minute TTL refreshes on every read, keeping an active multi-step loop hot, but a ten-minute coffee break pays cold-write prices on the whole transcript again. The `"1h"` tier fixes that at ~2× write cost — worth it only when follow-up turns reliably recur within the hour.
- **One-shot calls lose money on explicit cache writes.** Paying a +25% Anthropic write premium on a single-call classifier or curator prompt that never recurs is a guaranteed loss; set `cache: "off"` on one-shot model layers.
- **Dynamic tools cost one deliberate cache miss.** Progressive `skills(base, ...skills)` keep unused tool schemas out of the prompt until the model calls `loadSkill`. Adding a newly unlocked tool mutates the tool-definition prefix once — a single cold miss in exchange for smaller prompts on every turn that never needed the skill.
- **Prefix discipline constrains prompt ergonomics.** No timestamps in `system`, no stripping `tools` on a final harvest step (we measured gateways dropping the entire cached prefix when `tool_choice` or the tool list changed!), and no casual edits to stored turns. The cache doesn't just discount your architecture; it disciplines it.
