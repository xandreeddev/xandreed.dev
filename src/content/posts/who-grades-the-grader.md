---
title: 'Who grades the grader? Statistical evals and judge calibration'
description: 'Why 9/10 pass rates and uncalibrated LLM-as-judge prompts are engineering theater — and how @xandreed/evals enforces Wilson bounds, paired comparisons, and human-labeled judge gates.'
pubDate: 2026-11-18
tags: [ai, agents, evals]
series:
  name: 'Evaluating agents'
  order: 2
---

Two quiet lies run through most AI engineering teams' evaluation dashboards.

The first is **"90% pass rate (9/10 runs) — ship it!"** Run a binomial Wilson score 95% confidence interval on 9 successes out of 10 trials and the lower bound is **`0.596`**. Even 10 out of 10 has a 95% lower bound of `0.722` — where the naive normal approximation (`p ± z√(p(1-p)/n)`) collapses to `[1.00, 1.00]` and congratulates you on mathematical certainty from ten samples.

The second lie is worse: **measuring that pass rate with an uncalibrated LLM-as-judge prompt.** Teams spend weeks tuning an agent's system prompt to move a judge score from 0.78 to 0.86 without ever checking how often the judge itself waves through confident sycophantic hedging (`false-pass`) or penalizes terse right answers (`false-fail`). Optimizing against an unmeasured ruler isn't evaluation; it's theater.

When we built `@xandreed/evals` (and its interactive browser counterparts in [Lessons 13 and 19](https://xandreeddev.github.io/efferent/learn/grade-the-grader) of `/learn`), we designed the package around making both shortcuts structurally awkward. `@xandreed/evals` depends on `@xandreed/core` for one thing alone — the `ModelSpend` ledger a run shares across its trials — so it evaluates any Effect runnable, agent loop, or retrieval pipeline under the same statistical and budget laws.

## 1. Datasets, reviewed references, and bounded `EvidenceProjector`s

An evaluation starts with a `Dataset<Input, Reference>` and a `defineRunnable` binding. Every `DatasetCase` carries five pieces of metadata alongside `input` and `reference`:

- `id` and `family` (grouping related tasks or paraphrases so bootstrap resampling never splits correlated pairs).
- `split` (`"validation"`, `"calibration"`, `"held-out"` — preventing test-set hill-climbing).
- `provenance` (where the case came from).
- `review`: `"reviewed" | "provisional"`.

That `review` field has teeth. Scripts and LLMs are great at mining candidate test cases from production commits, and terrible at being trusted unattended. In `@xandreed/evals`, `gate({ grader: "answer@1", metric: "holds", minimum: 0.8 })` sets `requiresReviewedReference: true` by default: **a blocking gate refuses to pass while any trial it aggregates rests on a `"provisional"` reference no human has signed off on.**

Between trial execution and grading sits an explicit `EvidenceProjector` (`gradingContext`), enforcing a `ContextBudget` (`maxBytes`, `reservedBytes`) and recording any `omissions`. The runnable under test never sees `task.reference`, and the grader sees only the projected evidence slice — never ambient process state.

## 2. Small-N honesty: `wilsonInterval` and paired `compareDecisionTrials`

`@xandreed/evals/stats` ships `wilsonInterval` specifically because agent evals almost always run in the small-N regime ($N = 5$ to $50$ per slice), where Gaussian approximations lie hardest at $p = 0$ and $p = 1$:

```ts title="packages/evals/src/stats.ts"
export const wilsonInterval = (
  successes: number,
  trials: number,
  z = 1.96,
): { readonly low: number; readonly high: number } => {
  if (trials <= 0) return { low: 0, high: 1 }
  const p = successes / trials
  const z2 = z * z
  const denominator = 1 + z2 / trials
  const center = (p + z2 / (2 * trials)) / denominator
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials)) / denominator // [!code highlight]
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) }
}
```

Aggregate pass rates also hide task-level regressions when Candidate B gains two easy cases and breaks two critical ones. `compareDecisionTrials` pairs each candidate against a named baseline on exact `(caseId, sample)` keys and computes 1,000-draw cluster bootstrap intervals over `group` (`task.family`), keeping repetitions of the same scenario together:

```ts title="packages/evals/src/decision-comparison.entity.functions.ts"
export const decisionTrialOf = (trial: Trial, options: { readonly passed: boolean; readonly quality?: number }): Option.Option<DecisionTrial> =>
  trial.status === "running" ? Option.none() : Option.some({
    candidate: trial.candidate.id,
    caseId: DecisionCaseId.make(trial.task.id),
    group: trial.task.family,
    sample: trial.sample,
    status: trial.status === "completed" ? "completed" : "infrastructure", // [!code highlight]
    passed: trial.status === "completed" && options.passed,
    quality: options.quality ?? null,
    latencyMs: trial.status === "completed" ? Math.max(0, trial.endedAt - trial.startedAt) : null,
    costUsd: trial.spend === undefined ? null : trial.spend.settled,
  })
```

Notice `status: "infrastructure"`. If an upstream provider throws an HTTP 503 or the run hits its spend cap on trial 18, `decisionTrialOf` does *not* fold a `0ms` latency into your `p50Ms`/`p95Ms` percentiles or count an infrastructure outage as a model capability `regression`. Missing pairs and infrastructure faults are surfaced in their own columns (`infrastructure`, `missingPairs`), and `costPerSuccess` resolves only when every attempt reported measured cost.

## 3. One shared `ModelSpend` cap across concurrent trials

Running 40 tasks × 5 repetitions × 3 candidates can quietly burn real money if a reasoning model loops to its step cap. Because `@xandreed/sdk/node`'s model providers and `@xandreed/evals` speak `@xandreed/core`'s `ModelSpend` contract, `runSpendLedger` wraps one run-wide spend ledger and hands each trial an isolated `TrialSpendAccount`:

```ts title="packages/evals/src/adapters/run-spend.adapter.ts"
reserve: (request) =>
  Effect.uninterruptible(
    Ref.update(state, reserving).pipe(
      Effect.andThen(ledger.reserve(cappedAtBudget(request, budget))), // [!code highlight]
      Effect.tap((hold) => Ref.update(state, (current) => held(current, hold.id))),
      Effect.tapErrorTag("ModelSpendExceeded", (error) =>
        Ref.update(state, (current) => refused(current, error.message)).pipe(
          Effect.andThen(Ref.update(stop, Option.orElse(() => Option.some(error.message)))),
        )),
    ),
  ),
```

Every call reserves worst-case cost against the shared run cap *before* leaving the machine, settles exact cost into *both* the run total and that specific `trial.spend.settled`, and the moment any reservation trips `ModelSpendExceeded`, the run halts scheduling further trials cleanly and records why in the run artifact.

## 4. Grading the grader: `defineGraderCalibration` and `SemanticJudge`

Whenever a deterministic `"code"` grader can check the oracle — an AST parse, a tool call match, a verbatim quote — write code. When you genuinely have to judge free-form equivalence, `@xandreed/evals` puts model-backed evaluation behind `SemanticJudge`, with two stock adapters:

- `SemanticLlmLive`: asks any Effect AI `LanguageModel` via `generateObject` against `semanticResponseSchema(input.questions)` so malformed judge replies fail typed validation rather than regex heuristics.
- `SemanticJevLive`: queries a calibrated decision evaluator (`Jev`) that returns explicit `[0, 1]` probabilities per boolean predicate rather than brittle prose rubrics.

Even better than one monolithic "Is this answer right?" prompt is decomposing correctness into orthogonal boolean predicates — as Lesson 19's `asked-thrice` grader does:

1. `gives`: *"Does the agent's answer give the reference answer, in any words?"* ($\ge 0.5$)
2. `false`: *"Does the agent's answer say anything that is false?"* ($< 0.5$)
3. `commits`: *"Does the agent's answer commit to one answer?"* ($\ge 0.5$ — catching hedging answers like *"It might be Tuesday or Wednesday"* that single-question judges routinely pass!)

In Effect code, that entire multi-predicate judge is twenty lines over `SemanticJudge`:

```ts title="packages/website/src/learn/lessons/grade-the-grader/graders.source.ts"
{
  id: "asked-thrice",
  version: "1",
  kind: "model",
  metrics: ["correct"],
  run: (labelled) =>
    Effect.gen(function* () {
      const judge = yield* SemanticJudge
      const { answers } = yield* judge.evaluate({
        state: stateOf(labelled),
        questions: { gives: GIVES, false: FALSE, commits: COMMITS }, // [!code highlight]
      })
      const gives = probabilityOf(answers, "gives")
      const saysFalse = probabilityOf(answers, "false")
      const commits = probabilityOf(answers, "commits")
      const correct = gives >= THRICE_GIVES && saysFalse < THRICE_FALSE && commits >= THRICE_COMMITS
      const reason = `gives: ${gives}; false: ${saysFalse}; commits: ${commits}`
      return graded(correct, reason)
    }),
}
```

How do you prove `asked-thrice` actually beats `asked-once` or substring matching? **You make the grader itself the runnable under test** with `defineGraderCalibration` and `calibrateGrader`:

```ts title="packages/evals/src/adapters/grader-calibration.adapter.ts"
gates: ["agreement", "false-pass", "false-fail"].map((metric) => ({
  grader: `${agreementId}@${options.version}`,
  metric,
  aggregate: "mean" as const,
  mode: "blocking" as const,
  minimum: metric === "agreement" ? Option.some(1) : Option.none<number>(),
  maximum: metric === "agreement" ? Option.none<number>() : Option.some(0), // [!code highlight]
  requiresReviewedReference: true,
}))
```

`defineGraderCalibration` takes human-labeled `CalibrationReference` cases (`review: "reviewed"`), strips the human labels before invoking your grader in a fresh layer (`Layer.fresh(options.grader.layer)`), records the grader's verdict as `CalibrationObservation`, and then scores that verdict against the withheld human label using a synthesized `"code"` agreement grader.

Look at the three separate metrics it tracks: `agreement`, `false-pass`, and `false-fail`. Separating false passes from false fails is crucial because **the two errors are asymmetric in production**: a `false-fail` makes your gate noisy and annoys a developer; a `false-pass` waves a broken or hallucinating agent straight into `main`. By default, calibration demands 100% agreement (`0` false passes, `0` false fails) on your reviewed anchor set — and stamps the target grader's cryptographic `fingerprint` into the calibration artifact so changing one word of a judge prompt invalidates stale calibration receipts automatically.

## What it costs

- **Reviewed ground truth requires human labor.** `requiresReviewedReference: true` deliberately refuses to let you auto-generate 500 synthetic labels with GPT-5 and declare victory. Curating 30 sharp, adversarial, human-reviewed calibration cases (hedged answers, partial truths, verbose refusals) takes real engineering hours — and finds real judge bugs every single time.
- **Statistical power multiplies trial runs.** Running `repetitions: 5` across three candidates costs 15× a single smoke test. Keep deterministic offline replay suites (like `@xandreed/review`'s recorded-draw `replay` suite) for inner-loop CI commits, and run live multi-repetition suites under a hard `ModelSpend` cap before model swaps or releases.
- **Judge calibration is model-version specific.** Probability thresholds tuned on one `SemanticJudge` backend do not transfer for free when the underlying judge model updates. Treat judge model upgrades the exact same way you treat prompt edits: bump the version, re-run `calibrateGrader`, and inspect the false-pass column before trusting the ruler again.
