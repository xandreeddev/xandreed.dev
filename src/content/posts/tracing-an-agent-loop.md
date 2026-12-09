---
title: 'Name spans for humans, query them by attribute'
description: 'Inside Efferent v0.26.0''s trace tree: session.turn, LanguageModel.streamText without double-counting, settled ledger cost on call spans, and why the journal outlives telemetry.'
pubDate: 2026-12-05
tags: [agents, effect, observability]
series:
  name: 'Observing an agent'
  order: 2
---

An agent can finish with a clean final answer and still have had a terrible turn.

Eight retries under an `ExecutionPlan`, twelve dropped malformed SSE chunks from an upstream proxy, 14,000 hidden reasoning tokens burning output budget, and three failed tool calls that the model recovered from all collapse into the same green `Completed` reply as a crisp two-step turn. If your traces only record wall-clock duration and HTTP 200, the actual trajectory disappears the moment you need to debug why Tuesday cost four times Monday.

In [efferent](https://github.com/xandreeddev/efferent) `v0.26.0` (ADRs 0030 and 0051), a host gets a complete, OpenTelemetry `gen_ai.*`-aligned trace tree without writing a single span by hand — while keeping prompt text private by default and refusing to let an exporter become the sole owner of audit history.

## The span tree a host gets for free

Run one multi-step turn through `Sessions.turn`, `memory.context`, `modelAnswer`, and `callTool`, and this is the exact waterfall emitted:

```text
session.turn                       efferent.session.id, gen_ai.conversation.id, efferent.turn, efferent.outcome
├── session.begin
├── flat_memory.context            (or summary_memory.context)
├── POST                           Effect HttpClient transport span
├── LanguageModel.streamText       Effect AI's client span: gen_ai.*, efferent.model.cost, efferent.cost.basis
├── tool.call                      gen_ai.operation.name=execute_tool, gen_ai.tool.name, efferent.outcome
│   └── disk_files.read            (the tool's own port spans)
└── session.end
```

Three structural choices keep this tree legible in Langfuse, Jaeger, or Honeycomb:

1. **The kernel never doubles Effect AI's model span.** `effect/ai`'s `LanguageModel.streamText` (and `generateText`) already opens `LanguageModel.<method>` in the stream's scope so the span stays open until the last chunk finishes, errors, or is interrupted. `modelAnswer` deliberately opens **no span of its own**: wrapping a second span around the same model call causes GenAI observability backends that sum `gen_ai.usage.*` across spans to double-count every token.
2. **Retries are span events, not nested wrapper noise.** When `planned(plan)` retries a transient 503 or falls back to a second provider `Layer`, each attempt runs its own `LanguageModel.streamText` span, and `planned` records a `model.attempt` span event (`efferent.attempt`, `efferent.plan.step`, `efferent.outcome`) directly on `session.turn` beside them.
3. **Background fibers start root traces.** By default in Effect, a forked fiber inherits the span active where it was forked. For an `inbox` worker spawned during turn 1's `inbox.enqueue`, or an async background task started inside step 3's `tool.call`, inheriting that parent span would pin every future turn under a span that closed twenty minutes ago. Both fork with no parent span (`ownTrace`), so every queued turn and background task turn starts as a clean root `session.turn`.

## What lands on a model call span in `v0.26.0`

Before a request leaves the process, both `anthropicModel` and `openAiCompatibleModel` stamp the request contract onto Effect AI's span: `gen_ai.provider.name` (`anthropic`, `openai`, `gcp.gemini`, or your gateway's name), `gen_ai.operation.name` (`chat`), `gen_ai.request.model`, and `gen_ai.request.max_tokens`.

The harder engineering problem is what lands on that span *as the stream closes* — especially when streams cut mid-flight, emit hidden reasoning tokens, or settle asynchronous spend holds. In `v0.26.0` (ADR 0051), three pieces of ground truth are stamped onto `LanguageModel.streamText` (and `openai_compatible_embedder.embed`) before the span ends:

### 1. Usage, cache shares, and reasoning tokens

When the `finish` part arrives on `openAiCompatibleModel`, `annotated` records total input/output tokens alongside cache reads, cache writes, and reasoning output tokens (`completion_tokens_details.reasoning_tokens`):

```ts title="packages/sdk/src/node/model-openai-compatible/openai-compatible.adapter.ts"
if (part.type === "finish") {
  Telemetry.addGenAIAnnotations(span, {
    response: { finishReasons: [part.reason] },
    usage: { inputTokens: part.usage.inputTokens.total, outputTokens: part.usage.outputTokens.total },
  })
  if (part.usage.inputTokens.cacheRead !== undefined)
    span.attribute("gen_ai.usage.cache_read.input_tokens", part.usage.inputTokens.cacheRead)
  if (part.usage.inputTokens.cacheWrite !== undefined)
    span.attribute("gen_ai.usage.cache_write.input_tokens", part.usage.inputTokens.cacheWrite)
  if (part.usage.outputTokens.reasoning !== undefined)
    span.attribute("gen_ai.usage.reasoning.output_tokens", part.usage.outputTokens.reasoning) // [!code highlight]
}
```

Seeing `gen_ai.usage.reasoning.output_tokens: 3910` next to `gen_ai.request.max_tokens: 4096` explains an otherwise mysterious truncated tool call in one glance: the reasoning trace ate the output cap before the JSON arguments finished.

### 2. Ledger-settled cost and its basis (`efferent.model.cost`)

Most tracing backends try to guess call cost from a static model-name regex table — which fails the moment you route through a custom gateway, negotiate enterprise rates, or get cut off mid-stream after tokens were generated.

In Efferent, `ModelSpend` is the single source of cost truth. Because `holdIn` reserves the call's worst-case cost in the stream's inner scope and runs its finalizer *before* Effect AI's outer `makeSpanScoped` closes `LanguageModel.streamText`, the settlement hook writes the exact settled amount and its basis onto the still-open call span:

```ts title="packages/sdk/src/node/model-spend/charge.adapter.ts"
/** What a settled call writes onto its own span (`efferent.model.cost` and `efferent.cost.basis`, ADR 0051). */
export const annotateCost = (span: Tracer.Span) => (metred: MetredCost): Effect.Effect<void> =>
  Effect.sync(() => {
    span.attribute(COST_ATTRIBUTE, metred.cost)         // "efferent.model.cost" // [!code highlight]
    span.attribute(COST_BASIS_ATTRIBUTE, metred.basis)  // "billed" | "usage" | "held" // [!code highlight]
  })
```

`efferent.cost.basis` distinguishes three realities that dashboards otherwise conflate:
- `"billed"`: an explicit dollar figure reported by the upstream gateway on the wire.
- `"usage"`: reported token counts (fresh input, `cacheRead`, `cacheWrite`, output) multiplied by the host's configured `ModelPrice`.
- `"held"`: the HTTP request left the machine (`Reach = "Sent"`), and then the connection dropped or timed out before usage arrived — so the ledger conservatively settled the worst-case reservation.

`openAiCompatibleEmbedder` does the exact same accounting across chunked 32-passage batches, summing settled batch costs onto `openai_compatible_embedder.embed` (marking the basis `"held"` if any batch settled at its hold).

### 3. Counting dropped SSE noise without hiding it

Real-world OpenAI-compatible proxies occasionally emit keep-alive `data:` frames that aren't valid completion chunks or tool deltas missing an `index`. Failing the whole turn on a proxy's stray frame breaks working endpoints; silently `continue`-ing hides protocol rot. `openAiCompatibleModel` initializes `efferent.model.chunks_dropped` (`CHUNKS_DROPPED`) to `0` on every streamed span and increments it whenever an unreadable `data:` frame is skipped — recording the count without leaking any content text.

## `tool.call` and hallucinated tool names under `content: false`

When the model asks for a tool, `callTool` runs it under `tool.call`:

```ts title="packages/sdk/src/contracts/turn/tool-call.entity.functions.ts"
Effect.withSpan("tool.call", {
  attributes: {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": known ? call.name : UNKNOWN, // [!code highlight]
    "gen_ai.tool.call.id": call.id.slice(0, NAME_SHOWN),
    ...(known ? {} : { [ASKED_ATTRIBUTE]: call.name.slice(0, NAME_SHOWN) }),
  },
})
```

Look closely at `known ? call.name : UNKNOWN`. Known tool names (`readFile`, `loadSkill`) are your application's code, safe to export and safe to aggregate in `efferent.tool.calls`. An *unknown* tool name was written by the model — which means under prompt injection it could contain sensitive user text from the conversation! So `callTool` sets `gen_ai.tool.name` (and the metric tag) to `"unknown"`, isolating the raw string in `efferent.tool.asked`, which `otlpTelemetry` strips automatically whenever `content: false` (the default).

## Traces are not the durable audit trail

Telemetry gets sampled, TTL-expired after 14 days, or dropped during a collector outage. Your application database must still know which model answered turn 7 and how many tokens it consumed.

That is why `modelAnswer` folds `response-metadata` and `finish` parts directly from the stream and records `{ toolCalls, usage, model }` onto `conversation.assistant.message` inside the append-only journal:

```ts title="packages/sdk/src/contracts/turn/model-answer.entity.functions.ts"
Effect.tap((answer) =>
  session.append(
    assistantMessage(answer.text, {
      toolCalls: answer.toolCalls,
      ...Option.match(answer.usage, { onNone: () => ({}), onSome: (usage) => ({ usage }) }),
      ...Option.match(answer.model, { onNone: () => ({}), onSome: (model) => ({ model }) }), // [!code highlight]
    }),
  ),
)
```

Whether `otlpTelemetry` is streaming to Langfuse or completely absent in an offline browser session, `turnsOf(journal)` reconstructs the exact model ID, tool calls, and token usage from durable storage. Never make an OTLP collector the only keeper of a fact your product itself needs.

## What it costs

- **Sibling HTTP transport spans.** Effect AI passes `LanguageModel.streamText`'s span to providers on `ProviderOptions.span` rather than setting it as the fiber's `ParentSpan` around the stream pull. As a result, Effect's low-level `HttpClient` `POST` span appears as a *sibling* under `session.turn` rather than a child under `LanguageModel.streamText` (unless filtered out via `OtlpSpanPolicy.keep`). Keeping both providers consistent beat re-parenting hacks in one adapter.
- **Attribute names are a public contract.** Once `@xandreed/sdk` froze `efferent.session.id`, `efferent.model.cost`, and `efferent.cost.basis`, renaming an attribute key breaks downstream alerts and SQL queries as surely as breaking a TypeScript signature.
- **`content: false` redacts exception prose.** When an unfamiliar upstream 400 hits prod with `content: false`, the span tells you `AiError.InvalidRequestError` and `efferent.outcome: "failed"`, not the provider's raw error paragraph — because providers routinely echo prompt text inside 400 bodies. You turn content on deliberately in a staging repro or read local logs, trading instant error prose in SaaS traces for a hard zero-leak guarantee.
