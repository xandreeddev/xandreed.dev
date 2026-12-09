---
title: 'Observability is built in; where it goes is a layer'
description: 'Spans, metrics, and logs are Effect 4 built-ins, not a vendor SDK threaded through the kernel; one OTLP layer at the edge decides what leaves the process.'
pubDate: 2026-10-18
tags: [effect, typescript, observability]
series:
  name: 'Observing an agent'
  order: 1
---

A single multi-step agent turn cost $0.84 and took forty-two seconds, and I wanted to know where the seconds and the cents went — which memory fold, which model call, which tool. The usual way to answer that in TypeScript is to *bolt on* observability: install a vendor's OpenTelemetry SDK, build a tracer, reach for it (or an ambient global) at every call site you care about, wrap the interesting ones in `tracer.startActiveSpan(…)`, and remember to `.end()` each one on every exit path — including the one where a stream died halfway through. Then you carry that machinery, and its bundle weight, whether or not anyone is looking.

In an Effect 4 program you don't do any of that, and the reason is the point of this post. Tracing, metrics, and structured logs aren't a third-party library you thread through your domain logic. They are built into the Effect runtime the same way typed errors and fiber cancellation are. **You don't instrument an Effect program for a vendor — you describe what is worth observing as ordinary values, and one `Layer` at the host's edge decides whether, and what, leaves the process.**

Everything below is real code from [efferent](https://github.com/xandreeddev/efferent) `v0.26.0` (`@xandreed/sdk` and `@xandreed/sdk/node`, ADRs 0030 and 0051).

One paragraph of Effect for readers who haven't met it. An `Effect<A, E, R>` is an inert *description* of a program that succeeds with an `A`, can fail with a typed `E`, and needs the services in `R` to run. A **`Layer`** is a recipe that builds those services — or installs fiber-scoped runtime services like a `Tracer`, metric exporter, or `Logger` — supplied once around the host's entry point. Hold onto that seam; it is the whole argument.

## The first built-in: a span is a function boundary or combinator, not a mutable handle

In imperative SDKs a span is a stateful handle you open, carry, and remember to close. In Effect 4, a span is either attached directly to a service boundary via `Effect.fn("area.op")` or wrapped around an effect description via `Effect.withSpan`.

Across Efferent's kernel, every boundary function names its span once (`knowledge.curate`, `summary_memory.context`, `approval.approve`), while `Sessions.turn` and `callTool` wrap the lifecycle of a turn and each tool execution:

```ts title="packages/sdk/src/contracts/knowledge/knowledge.usecase.ts"
export const curate = Effect.fn("knowledge.curate")(function* (
  session: SessionId,
  given: NewSource,
  options: CurateOptions = {},
) {
  // opens "knowledge.curate", runs the generator, closes on success, failure, or interrupt
```

```ts title="packages/sdk/src/plugins/session/sessions.adapter.ts"
turn: (id, body) =>
  afterExpiry(
    id,
    Effect.acquireUseRelease(
      begin(id),
      (open) => Effect.andThen(Effect.annotateCurrentSpan(TURN_ATTRIBUTE, open.turn.turn), runBody(open, body)), // [!code highlight]
      (open, exit) =>
        Effect.andThen(
          Effect.annotateCurrentSpan(OUTCOME_ATTRIBUTE, outcomeOf(exit)._tag.toLowerCase()),
          stopAndEnd(open, exit),
        ),
    ),
  ).pipe(
    Effect.withSpan("session.turn", {
      attributes: { [SESSION_ATTRIBUTE]: id, [CONVERSATION_ATTRIBUTE]: id },
    }),
  )
```

Two properties fall out that imperative SDKs struggle with:

1. **Cleanup is structural.** The span's lifetime *is* the effect's lifetime. If a user hits Esc and interrupts a turn mid-stream, Effect unwinds the fiber, runs the `acquireUseRelease` finalizer, stamps `efferent.outcome: "interrupted"`, and closes `session.turn`. There is no `.end()` to forget on an exception branch.
2. **Span context is fiber-ambient.** `callTool` opens `tool.call` thirty stack frames below `Sessions.turn` without anyone passing a `Context` or `Tracer` parameter through `Memory`, the host's loop, or the toolkit. Because the active span rides on the fiber, `Effect.annotateCurrentSpan` reaches whatever span is open right now — and when a background plugin (`inbox` or `tasks`) forks work that *shouldn't* hang off an already-closed request span, it explicitly clears the parent span so each background turn starts a clean root trace.

## The second built-in: metrics are pure values recorded at one chokepoint

Effect's `Metric` is a first-class value: you declare a counter or histogram once as a module constant and update it inside any `Effect`. Every priced model and embedding request on `@xandreed/sdk/node` passes through one charge seam (`model-spend/charge.adapter.ts`), which means calls, tokens, and settled USD cost are counted in one place from the exact same settlement report:

```ts title="packages/sdk/src/node/model-spend/model-spend.entity.ts"
export const modelCalls = Metric.counter("efferent.model.calls", {
  description: "model calls a provider sent and charged, each attempt one, by the model asked and how the call ended",
  incremental: true,
})

export const modelTokens = Metric.counter("efferent.model.tokens", {
  description: "tokens a provider reported for each call it charged, by model and kind",
  incremental: true,
})

export const modelCost = Metric.counter("efferent.model.cost", {
  description: "what the spend ledger settled each model call at, in USD, by the model priced and the basis of the amount",
  incremental: true,
})
```

Recording attaches bounded attributes via `Metric.withAttributes` right as the `ModelSpend` hold settles:

```ts title="packages/sdk/src/node/model-spend/charge.adapter.ts"
Metric.update(
  Metric.withAttributes(modelCost, {
    [MODEL_ATTRIBUTE]: charging.model,
    [OPERATION_ATTRIBUTE]: charging.operation, // "chat" | "embeddings"
    [COST_BASIS_ATTRIBUTE]: metred.basis,      // "billed" | "usage" | "held" // [!code highlight]
  }),
  metred.cost,
)
```

Notice the cardinality discipline visible at the call site. Every metric attribute in the kernel is a closed or configuration-bounded set: `efferent.model`, `gen_ai.operation.name` (`chat | embeddings`), `efferent.outcome` (`answered | failed | refused | unsent | interrupted`), `efferent.token.kind` (`input | cache_read | cache_write | output`), `efferent.cost.basis` (`billed | usage | held`), and `efferent.tool` (known tool names, or `"unknown"` when a model hallucinates a tool name!).

`efferent.session.id` and `efferent.turn` **never touch a metric**. Put a conversation ID on a counter and you have built a cardinality bomb that looks fine in local dev and melts Prometheus a week later. High-cardinality join keys belong on spans and log annotations; bounded populations belong on metrics.

## The third built-in: structured log annotations and swappable sinks

`Effect.logInfo` and `Effect.logWarning` emit structured records carrying the fiber's ambient annotations, not raw strings dumped to `console.log`. Annotate a scope once with `Effect.annotateLogs({ "efferent.session.id": id, "efferent.turn": turn })` — or attach it in the pipeable second argument of `Effect.fn` — and every log line emitted anywhere inside that turn carries the session and turn keys automatically, without repeating IDs in log message strings.

And because the logger is a service layer too (`Logger.replace`), a CLI writing JSON or SSE frames to `stdout` routes structured logs to `stderr` or a file at `main.ts`, while unit tests capture or silence them without touching a single `Effect.logWarning` call in the kernel.

## The edge layer: `otlpTelemetry` and privacy by default

Nothing in `@xandreed/core` or `@xandreed/sdk` imports an exporter. Browser apps on `/learn` carry zero bytes of `effect/observability`. When a Node 24 or Bun host wants traces and metrics in Langfuse, Jaeger, Honeycomb, Grafana, or LangSmith, it wraps its program in one layer from `@xandreed/sdk/node`:

```ts title="packages/sdk/src/node/telemetry-otlp/otlp-telemetry.adapter.ts"
import { otlpTelemetryFromEnv } from "@xandreed/sdk/node"

// Reads OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_SERVICE_NAME, headers, protocol, and OTEL_SDK_DISABLED
// through Effect's ConfigProvider. With no endpoint set, it exports nothing and costs nothing over the wire.
const runnable = program.pipe(
  Effect.provide(agentLayers),
  Effect.provide(otlpTelemetryFromEnv({ serviceName: "my-agent" })), // [!code highlight]
)
```

Under the hood, `otlpTelemetry` wires Effect 4's native `OtlpTracer` and `OtlpMetrics` (`effect/observability`) over one shared `OtlpExporter.Flusher` — no massive `@opentelemetry/sdk-node` dependency tree required — and wraps the tracer in `spanPolicyTracer` (`OtlpSpanPolicy`).

That policy enforces one non-negotiable default: **`content: false`**.

Unless the host's code explicitly passes `content: true` (no environment variable can flip it on!), `otlpTelemetry` strips every conversation-bearing attribute (`CONTENT_ATTRIBUTES`: prompts, responses, `Toolkit.handle`'s tool `parameters`, unknown tool names in `efferent.tool.asked`, log message text) *and* scrubs exception messages via `withheldExit` before anything hits the network:

```ts title="packages/sdk/src/node/telemetry-otlp/span-policy.adapter.ts"
export const WITHHELD = "the error's words are not sent: the export's content is off"

// A provider error can echo the refused prompt back verbatim. With content: false,
// exported spans keep the error's tag (e.g. "AiError.InvalidRequestError") and withhold its words.
export const withheldExit = (exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> =>
  Exit.isSuccess(exit) ? exit : Exit.failCause(Cause.fromReasons(exit.cause.reasons.map((reason) =>
    Cause.isFailReason(reason) ? Cause.makeFailReason(new Withheld(typeOf(reason.error))) // [!code highlight]
      : Cause.isDieReason(reason) ? Cause.makeDieReason(new Withheld(typeOf(reason.defect)))
        : reason)))
```

We verify this with a literal canary test (`telemetry-content.test.ts`): plant secret markers in the system prompt, user message, file path, shell command, unknown tool name, host log, and an upstream HTTP 400 body that echoes the entire request back. Run the turn with `content: false`, inspect every OTLP payload posted over the wire, and assert zero markers appear anywhere. Flip `content: true`, and `CurrentSpanTransformer` attaches OpenTelemetry `gen_ai.system_instructions`, `gen_ai.input.messages`, and `gen_ai.output.messages` cleanly.

## What it costs

- **Deliberate instrumentation instead of magic monkey-patching.** Effect doesn't monkey-patch Node globals behind your back. You get the kernel's four metrics (`efferent.model.calls`, `efferent.model.tokens`, `efferent.model.cost`, `efferent.tool.calls`), Effect's HTTP spans, and the `Effect.fn` / `withSpan` boundaries you and the kernel declare — nothing you didn't ask for, and nothing automatic for raw un-wrapped callbacks.
- **Liveness beats loud exporter crashes.** If an OTLP collector goes down, `otlpTelemetry` retries three times, pauses that signal for 60 seconds, and never crashes the user's agent turn. The flip side of liveness is that a misconfigured collector URL won't page you by crashing your app; verify your pipeline once when deploying, and call `flushTelemetry` (bounded with `Effect.timeoutOption`) in short-lived serverless handlers before exit.
- **Layer ordering at the edge matters.** Because `Tracer.Tracer` is a fiber-level service, `otlpTelemetry` must wrap the outside of the program that runs turns. Provide it inside an isolated plugin sub-layer and only that sub-layer's spans will see it.

The next post looks inside the waterfall itself: how Efferent `v0.26.0` shapes the span tree across `session.turn`, Effect AI's `LanguageModel.streamText`, and `tool.call`, why streaming cost settlement and reasoning token counts land directly on call spans, and why the journal stays the source of truth after traces expire.
