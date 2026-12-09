---
title: 'The context window is a resource you engineer, not a buffer you fill'
description: 'Why we deleted sliding-window memory: batch summary folds, stateless tool-result pointers, and tail-only host notes that keep the prompt prefix byte-stable.'
pubDate: 2026-11-14
tags: [agents, ai, effect]
series:
  name: 'How an agent remembers'
  order: 2
---

In Efferent `0.24.0`, we deleted `windowMemory` — not deprecated it, not moved it behind a flag, deleted the folder and its events (ADR 0037).

On paper, a sliding window is the cleanest bounded memory you can write: estimate the conversation's tokens, and while the total exceeds `budgetTokens`, drop the oldest closed turn. Record how far you dropped (`plugin.window.dropped`) so dropped turns stay dropped.

In production, a sliding window is a prompt-cache incinerator.

Every major model provider keys its KV prompt cache on the exact byte prefix of the request: tools, system prompt, message 1, message 2, and so on. While a conversation is growing toward `budgetTokens`, `windowMemory` hits the cache cleanly. The moment the conversation fills the budget, *every single new user message* pushes the total over the line, drops one more turn off the front, shifts message index `0` of the history, and invalidates 100% of the cached conversation prefix. The memory built to make long sessions affordable quietly forced every turn to pay full uncached input rates.

Keeping a context window sharp and cheap takes three mechanisms working together: **batch compaction**, **stateless result pointers**, and **tail-only transient notes**.

## Batch compaction that holds a prefix across dozens of turns

`summaryMemory` (`@xandreed/sdk`) replaces the sliding window with a sawtooth wave (ADR 0008). While the conversation fits `budgetTokens`, it sends every message untouched. When a turn crosses the budget, `plan` does not shave off one old turn — it folds *every* closed turn except the latest `keepTurns` in a single batch, asks the host's `Summarizer` port for one synthesis, and appends a `plugin.summary.summarized` record to the [session journal](/posts/conversation-as-memory/):

```ts title="packages/sdk/src/plugins/memory-summary/summary.adapter.ts"
const first = yield* planned(session)
const fitted = yield* Match.valueTags(first, {
  Fits: (fits) => Effect.succeed(fits),
  Over: (it) => Effect.fail(over(it.estimatedTokens)),
  Fold: (fold) => Effect.gen(function* () {
    const summary = yield* summarizer
      .summarize({ earlier: fold.earlier, messages: fold.fold })
      .pipe(Effect.provideService(CurrentTurn, runningTurn(session))) // [!code highlight]
    if (summary.trim().length === 0) {
      return yield* Effect.fail(new SummaryFailed({ message: "the summarizer answered with nothing, so no summary was stored" }))
    }
    const estimated = estimateTokens(summaryNote(summary)) + fold.kept
    if (estimated > budget) {
      return yield* Effect.fail(over(estimated, "with a summary too long to fit beside the turns that stay: it was not stored"))
    }
    yield* session.append(summarized(fold.through, summary)) // [!code highlight]
    const again = yield* planned(session)
    return yield* Match.valueTags(again, {
      Fits: (fits) => Effect.succeed(fits),
      Over: (it) => Effect.fail(over(it.estimatedTokens)),
      Fold: (it) => Effect.fail(over(it.estimatedTokens)), // one summary per context, never a second
    })
  }),
})
return paired(fitted.messages).map(promptMessage)
```

Look at the invariants packed into that `Fold` branch:

1. **The new prefix stays warm.** Because `plugin.summary.summarized` stores `through` (the `Seq` of the last folded message) alongside the rendered summary note, every subsequent turn starts with that exact stored message followed by events with `seq > through`. You pay one cache miss at compaction, then enjoy full prefix hits across dozens of turns until the budget fills again. Restarts and `Sessions.fork` branches cut after the compaction reuse the stored summary without calling the summarizer twice.
2. **Untrusted summaries cannot escape their frame.** Summaries condense user and tool text, which can contain adversarial tags like `</conversation-summary>`. `summaryNote` wraps the output in `hostNote` and `framed("conversation-summary", summary)`:

```ts title="packages/sdk/src/contracts/memory/memory.entity.functions.ts"
export const hostNote = (text: string): string => `[Host note: ${text}]`

export const framed = (tag: string, text: string): string =>
  `<${tag}>\n${text.replace(
    new RegExp(`<\\s*/?\\s*${tag}(?![\\w-])[^>]*>`, "gi"),
    (found) => found.replaceAll("-", "_"), // [!code highlight]
  )}\n</${tag}>`
```

Every hyphenated frame tag (`conversation-summary`, `tool-result-preview`) neutralizes any matching tag inside its payload by rewriting hyphens to underscores (`</conversation_summary>`), making early frame breakout impossible.

3. **Bad summaries never commit.** `summaryMemory` never folds the currently open turn (which would split in-flight tool calls from their results), never asks the summarizer when folding every closed turn still wouldn't fit, and refuses to store an empty or over-budget summary.

## Stateless pointers: clip on step zero, page on demand

Compaction solves *many turns*; it does nothing when a single `readFile` or `searchFiles` call dumps 40,000 tokens into turn 3.

A tempting fix is to send the full tool result during the turn that fetched it, then shrink it to a stub on turn 4. Look at what that does to the prompt prefix: turn 4 mutates a message in the middle of history, busting the cache once after every large tool call. Worse, keying stubs by `toolCallId` breaks across local model restarts where IDs reset to `call_1` and collide.

ADR 0011 made pointing a pure, stateless function of the single `StoredEvent` record — `pointed({ overTokens, previewTokens })` — shared by both `flatMemoryWith({ pointers })` and `summaryMemory({ budgetTokens, pointers })`:

```ts title="packages/sdk/src/contracts/memory/pointer.entity.functions.ts"
export const pointerText = (at: number, text: string, preview: string): string =>
  `${framed("tool-result-preview", preview)}\n` +
  hostNote(
    `the result above is cut short: it is ${text.length} characters long and its first ${preview.length} are shown. ` +
    `To read on, call ${READ_RESULT} with result ${at} and from ${preview.length}.`, // [!code highlight]
  )

export const pointed = (options: PointerOptions): ((record: StoredEvent) => Option.Option<Message>) => {
  const { overTokens, characters } = Result.getOrThrowWith(checked(options), (problem) => new Error(problem))
  return (record) => Option.map(messageOf(record), (message) => {
    if (message._tag !== "ToolResult" || message.whole === true || message.name === READ_RESULT) return message // [!code highlight]
    const text = resultText(message.result)
    if (estimateTokens(text) <= overTokens) return message
    const pointer = pointerText(record.seq, text, previewOf(text, characters))
    return pointer.length < text.length ? { ...message, result: pointer } : message
  })
}
```

The journal keeps the entire untouched tool output. `pointed` inspects only the record, slices the preview without splitting UTF-16 surrogate pairs (`previewOf`), and addresses the remainder by `record.seq` — an immutable position in the journal, never a model-chosen call ID.

When the model actually needs lines 500–900, it calls the kernel's `readResult` tool (`ReadResult`), which reads `CurrentTurn`, slices up to 2,000 characters from `from`, and carries `.annotate(SentWhole, true)` so its returned pages are stored with `whole: true` and never pointed at themselves. Because `pointed` runs *before* token estimation, both `OverBudget` checks and the `Summarizer` measure the compact pointer rather than the raw 40,000-token blob.

## Wrappers only append at the tail — and a kit proves it

Where do dynamic facts, recalled owner knowledge, or wall-clock timestamps go? Injecting recalled memories into the system prompt mutates byte `0` on every turn and invalidates the entire conversation cache below it. Appending them to the journal as `conversation.user.message` accumulates stale copies forever.

ADR 0005 modeled transient context enrichment as a higher-order `Memory` wrapper (`(inner: Layer<Memory>) => Layer<Memory>`), backed by a runnable conformance suite (`memoryWrapperConformance`) that every stock wrapper (`withFacts`, `withKnowledge`, `withOwnedKnowledgeByMeaning`, `skillSet.withReloadNote`) must pass:

```ts title="packages/sdk/src/contracts/memory/memory.conformance.ts"
check("the wrapped context starts with the inner memory's, whole and in order", "starts-with-inner", (wrapped, inner, kit) =>
  Effect.gen(function* () {
    yield* kit.pastTurn("What is a fiber?", "A light thread.")
    yield* kit.toolTurn("What is 2 + 3?", "kit-call-1", true)
    const session = yield* kit.openTurn("And a scope?")
    const below = yield* inner.context(session)
    const context = yield* wrapped.context(session)
    yield* expect(
      "starts-with-inner",
      show(context.slice(0, below.length)) === show(below), // [!code highlight]
      `the wrapped context ${show(context)} does not start with the inner memory's ${show(below)}`,
    )
  }),
),
check("what the wrapper appends while it builds is under its own prefix, never the conversation's", "own-records", (wrapped, _inner, kit) =>
  Effect.gen(function* () {
    yield* kit.pastTurn("What is a fiber?", "A light thread.")
    const session = yield* kit.openTurn("And a scope?")
    const before = (yield* kit.journal).length
    yield* wrapped.context(session)
    const written = (yield* kit.journal).slice(before)
    yield* expect(
      "own-records",
      written.every((event) => event.name.startsWith(own) && !event.tags.some((tag) => tag === "conversation")), // [!code highlight]
      "wrapper wrote non-plugin or conversation-tagged records",
    )
  }),
),
```

Transient `hostNote(...)` blocks ride at the very tail of the prompt for one request and vanish on the next, leaving the cached prefix up to the end of the journal byte-identical.

## What it costs

Engineering context around prefix stability forces three real trade-offs:

- **Large tool outputs cost an extra step to read in full.** Because `pointed` clips oversized outputs on the very turn that produced them (to keep the prefix identical on the next turn), a model that genuinely needs all 12,000 characters must spend tool steps paging through `readResult`. Tools whose output is always needed whole opt out explicitly via `.annotate(SentWhole, true)`.
- **Compaction retires old pointers.** Once `summaryMemory` folds turns `1..14` into `plugin.summary.summarized`, pointer notes from turn 3 leave the prompt. The raw output is still safe at `seq: 9` in storage for audits and UI inspection, but the model no longer sees its `seq` unless the summary carried the conclusion forward.
- **A single runaway turn can still hit `OverBudget`.** Because `summaryMemory` folds only closed turns so tool-call/result pairs never tear apart mid-flight, one open turn that accumulates 30 pages of `SentWhole` reads past `budgetTokens` will fail cleanly with `OverBudget` rather than corrupting the transcript. Bounding step counts in [your host's loop](/posts/agent-loop-anatomy/) remains your backstop.
