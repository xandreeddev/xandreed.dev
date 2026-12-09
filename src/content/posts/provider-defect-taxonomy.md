---
title: 'Retry is not a policy: execution plans, cut answers, and pre-call cost holds'
description: 'Retries belong in an Effect ExecutionPlan before the first token streams, cut streams belong in the journal, and every call reserves its worst-case dollar cost before leaving the process.'
pubDate: 2026-11-21
tags: [agents, effect, ai]
series:
  name: 'Building on an agent kernel'
  order: 2
---

Slapping `Effect.retry(Schedule.exponential("1 second"))` onto an LLM stream produces two production disasters within a week.

First: Anthropic streams 180 words of an answer to the user's terminal via `onText`, then emits a mid-stream `529 Overloaded` error part. Your retry policy fires, calls the model from scratch, and begins streaming a *brand-new* first sentence directly after the half-sentence already printed on the user's screen. If a fallback provider takes over, two different models end up stitched into one transcript without warning.

Second: an evaluation suite or sub-agent fan-out launches ten workers concurrently under a `$5.00` run budget. Each worker checks `spentSoFar < 5.00` before calling the model. At `t = 0`, `spentSoFar` is `$0.00`, so all ten workers pass the gate, send `$0.80` requests in parallel, and settle the run at `$8.00` — sixty percent past the hard cap.

In [Efferent](https://github.com/xandreeddev/efferent), model resilience and spend enforcement are separated into two sharp primitives: **`planned(plan)`** over Effect 4's `ExecutionPlan` (ADR 0015), and **pre-call worst-case holds** on `@xandreed/core`'s `ModelSpend` ledger (ADRs 0020, 0026, 0032).

## Classifying failures and composing fallbacks with `ExecutionPlan`

Not every `AiError` deserves a second attempt. Efferent's `retryable(error)` (`AiError.isAiError(error) && error.isRetryable`) separates transient transport and capacity faults — `RateLimitError` (429), `InternalProviderError` (5xx, 529), `408` request timeouts, lost connections, and response/idle stream timeouts — from terminal refusals: `AuthenticationError` (401/403), `QuotaExhaustedError` (402), `ContentPolicyError`, `InvalidRequestError`, and local spend-cap refusals (`isSpendRefusal`).

Instead of baking a bespoke router and retry loop into a framework plugin, hosts declare retries and cross-provider fallbacks as an ordinary Effect 4.0.7 `ExecutionPlan`:

```ts title="packages/sdk/src/planned.test.ts"
import { ExecutionPlan, Schedule } from "effect"
import { LanguageModel } from "effect/ai"
import { modelAnswer, planned, retryable } from "@xandreed/sdk"

const plan = ExecutionPlan.make(
  {
    provide: primarySonnetLayer, // Layer<LanguageModel, never, ModelSpend>
    attempts: 3,
    schedule: Schedule.exponential("500 millis"),
    while: retryable, // [!code highlight]
  },
  {
    provide: fallbackOpenAiCompatibleLayer,
    attempts: 2,
    schedule: Schedule.spaced("1 second"),
    while: retryable,
  },
)

const answer = yield* modelAnswer(
  LanguageModel.streamText({
    prompt,
    toolkit,
    disableToolCallResolution: true,
    toolCallValidation: "deferred",
  }).pipe(planned(plan)), // [!code highlight]
  session,
  { onText },
)
```

Notice what happens to the Effect requirements type (`R`): because `plan` provides `LanguageModel` at every step, `planned(plan)` eliminates `LanguageModel` from the stream's requirements. Forget to provide a model in a step and the call refuses to compile. And while attempts run, `planned` publishes live `plugin.model.attempt` trace events on `CurrentTurn` and attaches `model.attempt` OTLP span events (`efferent.attempt`, `efferent.plan.step`, `efferent.outcome`) without cluttering the durable journal with transient 429 noise.

## Once a single piece streams, an answer is never replayed

Why couldn't we just use `Stream.withExecutionPlan` and Effect's built-in `preventFallbackOnPartialStream`? Two reasons we caught in tests:

1. Providers emit non-content metadata parts (`response-metadata` with the model ID) at the start of a stream *before* generating any text. Counting metadata as output blocks fallback when a provider opens a stream and immediately fails.
2. Provider SDKs often deliver mid-stream overloads as an `{ type: "error", error }` stream part rather than a stream-channel failure — and `preventFallbackOnPartialStream` does not stop the *same* plan step from retrying after streaming a word.

`planned(plan)` wraps every attempt in `onePass`, which buffers pre-content metadata until the first `text-delta` or `tool-call` arrives:

```ts title="packages/sdk/src/contracts/turn/planned.entity.functions.ts"
const isContent = (part: { readonly type: string }): boolean =>
  part.type === "text-delta" || part.type === "tool-call"

const onePass = <A extends { readonly type: string }, E, R>(
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E | ModelAnswerFailed, R> =>
  Stream.suspend(() => {
    const held: Array<A> = []
    let open = false
    return stream.pipe(
      Stream.flatMap((part): Stream.Stream<A, ModelAnswerFailed> => {
        if (part.type === "error") {
          const error = Predicate.hasProperty(part, "error") ? part.error : part
          return open
            ? Stream.die(new Cut(new AnswerCut({ message: wordsOf(error), cause: error }))) // [!code highlight]
            : Stream.fail(new ModelAnswerFailed({ message: wordsOf(error), cause: error })) // [!code highlight]
        }
        if (open) return Stream.succeed(part)
        if (!isContent(part)) {
          held.push(part)
          return Stream.empty
        }
        open = true // [!code highlight]
        return Stream.fromIterable([...held.splice(0), part])
      }),
      Stream.concat(Stream.suspend(() => Stream.fromIterable(held.splice(0)))),
      Stream.catch((error) =>
        open ? Stream.die(new Cut(new AnswerCut({ message: wordsOf(error), cause: error }))) : Stream.fail(error),
      ),
    )
  })
```

Before `open` flips to `true`, nothing has been shown to the user: held metadata is discarded on failure, stream error parts become `ModelAnswerFailed` so the `ExecutionPlan` advances cleanly, and retries or fallbacks take over transparently.

The instant one `text-delta` or `tool-call` leaves `onePass`, `open` becomes `true`. Any failure after that wraps an `AnswerCut` inside a module-private `Cut` defect — which `ExecutionPlan` never retries and never falls back from — and `planned` unpacks `Cut` at the outer edge back into a typed `AnswerCut` failure. `modelAnswer` refuses to store a half-answer as whole, and the turn's scope closes by recording `Failed` (`AnswerCut: ...`) in `core.session.turn.ended`.

## Pre-call worst-case holds on `ModelSpend`

To make a dollar budget hold under concurrency, you have to treat LLM calls the way a debit card treats a gas pump: **reserve the worst-case charge before opening the valve, then settle at the actual meter reading when the nozzle clicks off.**

In `@xandreed/sdk/node`, `openAiCompatibleModel`, `anthropicModel`, and `openAiCompatibleEmbedder` all have `ModelSpend` in their `Layer` requirements (`Layer<LanguageModel, never, ModelSpend>`). You cannot compile a provider stack without wiring a ledger (`modelSpendMemory` from `@xandreed/core`, or a shared database ledger passing `modelSpendConformance`).

Before a single HTTP byte leaves the process, `chargeOf` computes the request's upper bound from the serialized body bytes and the mandatory output token bound (`maxOutputTokens` or `price.maxOutput`), and `holdIn` acquires the reservation inside an uninterruptible `Effect.acquireRelease`:

```ts title="packages/sdk/src/node/model-spend/model-spend.entity.functions.ts"
export const worstCaseOf = (price: ModelPrice, inputTokens: number, outputTokens: number): number =>
  (inputTokens * Math.max(price.input, price.cacheRead ?? price.input, price.cacheWrite ?? price.input) +
    outputTokens * price.output) / 1_000_000 // [!code highlight]

export const settlementOf = (charge: Charge, reported: Option.Option<Reported>, reach: Reach): Option.Option<number> =>
  Option.match(reported, {
    onSome: (usage) => Option.some(usage.billed ?? (charge._tag === "Held" ? costOf(usage, charge.price) : 0)),
    onNone: () => (reach === "Sent" ? Option.some(heldBy(charge)) : Option.none()), // [!code highlight]
  })
```

Inside `charge.adapter.ts`, the reservation and its settlement are paired inside one `Effect.acquireRelease` tied to the stream's `Scope`, so fiber interruption can never leak an open hold:

```ts title="packages/sdk/src/node/model-spend/charge.adapter.ts"
yield* Effect.acquireRelease(
  charging.spend
    .reserve({ amount: heldBy(charge), caps: charging.options.caps ?? {} }) // [!code highlight]
    .pipe(Effect.mapError(refusedBy(charging, method))),
  (hold, exit) => Effect.all([Ref.get(reported), Ref.get(reach)], { concurrency: 1 }).pipe(
    Effect.flatMap(([usage, at]) => Effect.andThen(
      counted(charging, callOutcomeOf(exit, at), usage),
      Option.match(settlementOf(charge, usage, at), {
        onSome: (cost) => charging.spend.settle(hold, cost), // [!code highlight]
        onNone: () => charging.spend.release(hold), // [!code highlight]
      }),
    )),
    Effect.ignore({ log: "Warn", message: "a model call's spend hold could not be closed in the ledger" }),
  ),
)
```

Look at how `settlementOf` and the HTTP transport (`reaching`) close the hold when the stream scope exits — even on fiber interruption:

- **Provider reported usage or gateway cost (`usage.billed`):** settle at the exact dollar cost, pricing `input`, `cacheRead`, `cacheWrite`, and `output` tokens separately and annotating `efferent.model.cost` and `efferent.cost.basis` (`"billed"` or `"usage"`) onto the call's OTLP span.
- **Socket never connected (`Unsent`: `ECONNREFUSED`, `ENOTFOUND`) or provider returned HTTP 4xx (`Refused`, except `408`):** *release* the hold (`Option.none()`). No tokens were generated and nothing was billed — crucial when an `ExecutionPlan` hits three `429` rate limits in a row, which would otherwise burn three full worst-case holds on free refusals!
- **Request left the socket (`Sent`) and dropped mid-stream or timed out with no usage report:** settle conservatively at the full held amount (`basis: "held"`), because the upstream provider may still bill the generated tokens.

If `settled + reserved + worstCase` would cross `caps.total`, `ModelSpend.reserve` rejects with `ModelSpendExceeded` *before* `fetch` runs. The provider wraps it in a non-retryable `AiError` (`isSpendRefusal(error)`), the `ExecutionPlan` halts immediately, and `@xandreed/evals` stops scheduling remaining trials without overshooting the budget by a cent.

## What it costs

Strict execution plans and pre-call holds demand three real compromises:

- **Worst-case holds temporarily over-reserve budget under high concurrency.** Counting `bytesPerToken = 1` (safe for any UTF-8 tokenizer) plus 100% of `maxOutputTokens` means a call that ultimately costs `$0.03` might hold `$0.25` while in flight. Running twenty trials in parallel against a tight `$2.00` cap can reject trial 9 while settled spend is still `$0.40` — unless you set realistic `maxOutputTokens` and `bytesPerToken` (e.g., `3` for English prose/code) on `SpendOptions`.
- **`AnswerCut` fails the turn instead of auto-stitching.** Refusing to retry after token 1 means a dropped TCP connection halfway through an essay terminates the turn as `Failed`. The user or host decides explicitly whether to start a new turn, rather than receiving silently duplicated text.
- **Fixed schedules ignore pathological `Retry-After` headers by default.** Early in Efferent's life, a gateway returned `Retry-After: 48489` — thirteen and a half hours until midnight UTC — putting a worker fiber to sleep overnight. `ExecutionPlan` steps wait exclusively on the host's bounded `Schedule` unless you explicitly inspect the error yourself.
