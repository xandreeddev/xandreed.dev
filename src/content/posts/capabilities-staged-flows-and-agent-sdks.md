---
title: 'Capabilities, staged flows, and minting your own agent SDK'
description: 'Why a single agent recipe is not an organization SDK — and how open capability facets, dual-carrier pattern statecharts, sealed governance floors, and canonical AgentIr blueprints scale free-algebra agents across teams without unknown in Effect''s R channel.'
pubDate: 2026-12-27
tags: [effect, agents, typescript, architecture]
series:
  name: 'Free-algebra agents, from scratch'
  order: 5
---

Across the first four parts of this series, we separated [what an agent asks for from how it runs](/posts/free-algebra-agents-why/), built a [twelve-line `Symbol.iterator` free-algebra DSL](/posts/generators-as-free-algebras/), eliminated [`throw` and hook soup with `defineTool` and `.aroundTool`](/posts/errors-as-values-and-kleisli-middleware/), and ran [one untouched `AgentSpec` across four `StepBackend` engines](/posts/one-agent-four-step-backends/).

If one team is shipping one agent, Parts 1–4 are the whole story.

The week **three product teams, a security team, and a visual Studio team** try to share that architecture inside one organization, a new set of cracks appears. None of them is a bug in your `StepBackend`. All of them come from confusing **a single agent recipe** with **an organization Agent SDK**.

Let's look at the five concrete multi-team bugs that triggered [ADR 0054](https://xandreeddev.github.io/efferent/docs/decisions/) in [Efferent](https://github.com/xandreeddev/efferent) `0.31.0`, and build the four plain-TypeScript primitives — **open capability facets**, **staged `flow()` statecharts with dual-carrier `P.*` patterns**, **sealed governance floors (`createAgentSdk`)**, and **zero-`unknown` `AgentIr` hot-binding** — that solve them without adding a single eleventh opcode to `StepBackend`.

## Five ways a single-agent DSL breaks across teams

Suppose your company runs agents across Billing, Support, Code Review, and an internal Studio playbook editor. Watch what breaks the moment teams try to share code:

1. **Turn-state collisions across shared guardrails (`State` clobbering).** Security publishes a PCI card-number scrubber that counts `{ refusedPanAttempts: number }` per turn. Pedagogy or Support publishes a progressive hint gate tracking `{ allowedTier: 1 | 2 | 3 }`. Meanwhile, the host application wants `{ customerTier: "enterprise" }` in its own turn `State`. If every `.aroundTool` wrapper reads and writes one shared `ctx.state` object, two capabilities either clobber each other's keys at runtime or force every agent to manually intersect and initialize every plugin's private state fields.
2. **KV-cache invalidation when removing tools in closing steps.** In `@xandreed/review` (or any investigate-then-harvest agent), Steps 1–4 explore with six tools (`readLines`, `searchCode`, `listFiles`, `readDiff`, `reportFinding`, `verdict`), and Step 5 enters a closing `"harvest"` phase where *only* `reportFinding` is allowed. If you narrow the offered toolkit to `[reportFinding]` on Step 5, tool JSON Schemas sit at byte `0` of the provider request — you just invalidated 50,000+ tokens of warm Anthropic/OpenAI KV cache on the most expensive step of the turn ([Prompt caching is a design property](/posts/prompt-caching/)).
3. **Unverified draft answers leaking before deterministic checks pass.** In a naive ReAct loop, the instant the model emits prose with zero tool calls, the loop streams or commits that prose as the turn's final answer. If a downstream citation check or policy verifier rejects the draft, the user has already seen unverified claims.
4. **Open fibers parked waiting hours for human sign-off.** When a $5,000 refund or production rollout requires dual human sign-off tomorrow morning, writing `await waitForHumanTicket()` holds an Effect fiber, an open database connection, and an expiring session turn claim across deploys — so the next rolling restart kills the approval mid-flight.
5. **Governance copy-paste drift (and `.d.ts` `Vocab` explosions).** If SOC2 compliance relies on every product team remembering to paste `.aroundTool(pciGuard)` and `maxSteps: 6` into every repo, someone will eventually forget — or call `{ mode: "replace" }` and wipe out the platform guardrails. Yet frameworks that try to bake organization plugins onto a central builder via mapped TypeScript types (`[K in keyof Vocab]`) leak the entire central `Vocab` dictionary into every exported agent's `.d.ts` file, tripping `TS2742` across workspace packages and bottlenecking every team on one registry file.

Let's fix all five from first principles.

## 1. Open capability facets (`defineCapability`, `ToolRisk`, `withCap`, `facetOf`)

First, establish one clean boundary — **the dual-plane rule**:

```text
PLANE 1 · SPECIFICATION (Tier 1 — pure, zero-IO data & Freer generators)
  defineTool ──► defineCapability ──► agent("billing").pipe(withCap(...)).use(flow)
                                                    │
                                         FacetedAgentSpec<Tools, State, Req, Facets, Out>
                                         (zero Layers inside; accumulates ports in `out Req`)
─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┼ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─
PLANE 2 · PROVISIONING (Effect 4.0.7 Context.Service + Layer.provideMerge)
                                                    ▼
  interpretAgent(billingAgent, input).pipe(Effect.provide(AcmeProdLive))
```

Why are there **zero Effect `Layer` instances** inside `defineCapability` or `agent(...)`? Because Effect 4.0.7 already has `Context.Service` and `Layer.provideMerge`! Keeping `Layer`s out of Tier 1 means capability definitions stay 100% serializable, inspectable in `0ms` without sockets or API keys, and swappable between production Postgres layers and in-memory test layers at the edge. Every `Context.Service` yielded inside a capability simply accumulates covariantly in `Capability<Id, Meta, Tools, Req>`.

### Private per-turn `Ref<CapState>` via `instantiateInterceptors`

Look at how Team Security writes `pciAudit` with `defineCapability`:

```ts title="pci-audit.capability.ts"
import { Context, Effect, Schema } from "effect"
import { defineCapability, definePromptPart, promptParts } from "@xandreed/sdk"

// Plane 2 port — provided at the edge via Layer, never hardcoded inside Tier 1:
export class AuditSink extends Context.Service<
  AuditSink,
  { readonly record: (entry: string) => Effect.Effect<void> }
>()("@acme/sdk/AuditSink") {}

// Plane 1 capability facet — pure data + isolated per-turn state:
export const pciAudit = defineCapability({
  id: "acme.pci-audit",
  description: "Refuses raw 16-digit card numbers in tool calls and logs attempts to AuditSink.",
  schema: Schema.Struct({ blockRawPan: Schema.Boolean }),
  build: (config) => ({
    meta: config, // exposed statically to `facetOf(spec, pciAudit)` and `inspectAgent`
    promptParts: promptParts(
      definePromptPart({
        id: "pci-tokens",
        summary: "Tokenized charge rules for billing tools.",
        instructions: "Always pass ch_tok_* payment tokens; never raw 16-digit card numbers.",
        match: ({ request }) => /refund|charge|card/i.test(request),
      }),
    ),
    // Private per-turn CapState — invisible to host `State` and sibling capabilities!
    setup: function* () {
      return { refusedPanAttempts: 0 } // [!code highlight]
    },
    aroundTool: function* (call, next, ctx) {
      if (config.blockRawPan && /\b\d{16}\b/.test(JSON.stringify(call.params) ?? "")) {
        const nextState = yield* ctx.state.updateAndGet((s) => ({
          refusedPanAttempts: s.refusedPanAttempts + 1,
        }))
        const sink = yield* ctx.port(AuditSink)
        yield* ctx.effect(sink.record(`pan-blocked:${call.name}:#${nextState.refusedPanAttempts}`))
        return ctx.refuse("PCI guard: pass a ch_tok_* token instead of raw card digits.") // [!code highlight]
      }
      return yield* next()
    },
  }),
})
```

Look at the return type of `pciAudit({ blockRawPan: true })`:

```ts
Capability<"acme.pci-audit", { readonly blockRawPan: boolean }, Record<never, never>, AuditSink>
```

Notice what is **missing** from those four type parameters: `CapState` (`{ refusedPanAttempts: number }`) does not appear in the public type at all!

Under the hood (`contracts/engine/capability.entity.functions.ts`), when a turn starts, `AgentSpec.instantiate` calls each attached capability's `instantiateInterceptors(setupInput)`:

1. It runs that capability's `setup` generator once to compute its initial `CapState`.
2. It allocates a **fresh, private `Ref.Ref<CapState>`** dedicated exclusively to that capability instance for that turn.
3. It binds `ctx.state` inside that capability's `aroundPrompt`, `aroundInfer`, and `aroundTool` wrappers to its private `Ref`.

You can attach `pciAudit`, `pedagogyTiers`, and `reviewTurnGuards` onto an agent that *also* maintains its own host `State` — and none of the four state cells can ever see or clobber another.

### `ToolRisk`, compile-time `DisjointTools`, and `Vocab`-free `Pipeable` composition

Tools declare side-effect severity once via `ToolRisk` (`"read" | "write" | "critical"`), readable inside any `.aroundTool` interceptor through `ctx.toolRisk` (or `ctx.toolAnnotation(CustomService)`):

```ts title="billing-agent.ts"
import { Option, Schema } from "effect"
import { agent, defineTool, facetOf, withCap } from "@xandreed/sdk"

const lookupCharge = defineTool("lookupCharge", {
  description: "Look up a customer's tokenized ch_tok_* charge.",
  parameters: Schema.Struct({ query: Schema.String }),
  success: Schema.Struct({ token: Schema.String, amountUsd: Schema.Number }),
  risk: "read", // [!code highlight]
  execute: function* ({ query }) {
    return { token: `ch_tok_${query.toLowerCase()}`, amountUsd: 49 }
  },
})

const issueRefund = defineTool("issueRefund", {
  description: "Refund a tokenized charge in USD.",
  parameters: Schema.Struct({ token: Schema.String, amountUsd: Schema.Number }),
  success: Schema.String,
  risk: "critical", // [!code highlight]
  execute: function* ({ token, amountUsd }) {
    return `Refunded $${amountUsd} on ${token}.`
  },
})

export const billingAgent = agent("billing")
  .system("You resolve customer billing issues accurately.")
  .tools([lookupCharge, issueRefund])
  .pipe(withCap(pciAudit({ blockRawPan: true }))) // [!code highlight]
  .use(triageFlow)

// O(1) zero-IO facet reflection for tests, CI checks, and admission gates:
const pciMeta = facetOf(billingAgent, pciAudit)
// -> Option.some({ blockRawPan: true })
```

Notice three compile-time properties here:

- **Zero `Vocab` type parameter.** `agent("billing")` inherits Effect's `Pipeable.Prototype`. Team Security didn't register `pciAudit` in a global interface; `withCap(pciAudit(...))` (or `.with(pciAudit(...))`) stamps `"acme.pci-audit"` onto `Facets` and unions `AuditSink` into `Req`, emitting a tiny, self-contained `.d.ts` signature with zero `TS2742` cross-package leaks.
- **Compile-time `DisjointTools`.** If two capabilities (or `.tools(...)` and a capability) register a tool with the same name, `DisjointTools<Existing, Added>` rejects the call at compile time with `'Duplicate tool "issueRefund" is already registered on this agent'`.
- **Automatic `Req` tracking.** Because `pciAudit` yielded `ctx.port(AuditSink)`, `billingAgent` has `Req = AuditSink`. Forget `AuditSink` in `Effect.provide(...)`, and `tsc` refuses to build.

## 2. Staged statechart flows and dual-carrier `P.*` patterns

Now look at the turn loop itself. When a workflow has multiple regimes — *"investigate with parallel reads, hold a candidate answer for deterministic verification, or enter a closing harvest stage when budget runs low"* — you face an awkward dilemma in TypeScript:

- If transition guards are **plain JavaScript closures** (`(ev) => ev.failedCount > 0`), static tools (`inspectFlow`), Mermaid diagram generators, Studio canvases, and TypeScript's exhaustiveness checker see an opaque `Function`.
- If transition guards are **pure JSON AST objects** (`{ _tag: "Compare", op: ">", bound: 0 }`), you lose `Effect.Match` compatibility and normal TypeScript predicate ergonomics.

### How `PatternGuard<In, Matched, Excluded>` solves both at once

In `@xandreed/sdk` `0.31.0`, every `P.*` combinator (`P.gt`, `P.gte`, `P.lt`, `P.between`, `P.oneOf`, `P.startsWith`, `P.includes`, `P.nonEmpty`, `P.not`, `P.guard`, `P.any`) returns a **dual-carrier function object**:

```ts title="packages/sdk/src/contracts/engine/flow.entity.ts"
export type PatternAst =
  | { readonly _tag: "Any" }
  | { readonly _tag: "Literal"; readonly value: string | number | boolean }
  | { readonly _tag: "OneOf"; readonly values: ReadonlyArray<string | number | boolean> }
  | { readonly _tag: "Compare"; readonly op: ">" | ">=" | "<" | "<="; readonly bound: number }
  | { readonly _tag: "Between"; readonly min: number; readonly max: number }
  | { readonly _tag: "StringGuard"; readonly op: "nonEmpty" | "startsWith" | "includes"; readonly arg?: string }
  | { readonly _tag: "Struct"; readonly fields: ReadonlyArray<{ readonly key: string; readonly pattern: PatternAst }> }
  | { readonly _tag: "Not"; readonly inner: PatternAst }
  | { readonly _tag: "NamedGuard"; readonly label: string }

export interface PatternGuard<in In, Matched = In, out Excluded = never> {
  (input: In): boolean // 1. Callable boolean predicate at runtime (works directly in Effect.Match!) // [!code highlight]
  readonly [PatternAstSymbol]: PatternAst // 2. Pure JSON AST for Mermaid & FlowIr inspection! // [!code highlight]
  readonly _matchedPhantom?: (_: Matched) => Matched
  readonly _excludedPhantom?: () => Excluded // 3. Sound compile-time union subtraction! // [!code highlight]
}
```

Look closely at that third type parameter, **`out Excluded = never`**, because it prevents a classic pattern-matching soundness bug:

- When you match `{ type: "tools.completed", refusedCount: P.gt(0) }` or `{ type: "answer.ready", text: P.startsWith("HOLD:") }`, `P.gt(0)` narrows the matched event, **while keeping `Excluded = never`**. Why? Because `refusedCount > 0` does *not* cover `refusedCount === 0`, and `startsWith("HOLD:")` does *not* cover normal answers! Keeping `Excluded = never` tells `SubtractPattern` **not** to cross `"tools.completed"` or `"answer.ready"` off the unhandled union yet — so `.exhaustive()` refuses to compile until you supply fallback arms for the rest.
- Meanwhile, when you match finite values like `{ type: "tools.completed", anyFailed: true }`, `SubtractPattern` distributes `boolean` into `true | false` across the `FlowStepEvent` member (`DistributedFor`), subtracts *only* the `anyFailed: true` branch, and leaves `{ type: "tools.completed", anyFailed: false }` in `StageNotExhaustive<Unhandled>` until your next `.when({ type: "tools.completed", anyFailed: false }, ...)` arm discharges it!

Here is a single-stage `flow.loop` putting `P.gt(0)` and boolean sub-union exhaustiveness to work:

```ts title="triage.flow.ts"
import { flow, inspectFlow, P } from "@xandreed/sdk"

export const triageFlow = flow.loop("billing-triage", { maxSteps: 5 }, (stage) =>
  stage
    .when({ type: "tools.requested" }, (ev, ctx) =>
      ctx.runTools(ev.calls, { concurrency: 1 }))
    // Refinement guard (`Excluded = never`): catches PCI refusals, leaves `tools.completed` open!
    .when({ type: "tools.completed", refusedCount: P.gt(0) }, (_ev, ctx) =>
      ctx.continue({ note: "Look up the customer's ch_tok_* token by name before retrying." })) // [!code highlight]
    // Sub-union distribution: `true` + `false` together discharge `tools.completed`!
    .when({ type: "tools.completed", anyFailed: true }, (_ev, ctx) =>
      ctx.continue({ note: "Inspect the tool failure and adjust parameters." }))
    .when({ type: "tools.completed", anyFailed: false }, (_ev, ctx) =>
      ctx.continue())
    .when({ type: "answer.ready" }, (ev, ctx) =>
      ctx.deliverOnce(ev.text))
    .when({ type: "spend.refused" }, (ev, ctx) =>
      ctx.deliverOnce(ev.message))
    .when({ type: "stage.cap" }, (ev, ctx) =>
      ctx.finishStepCap(ev.lastText))
    .exhaustive(), // delete ANY of the 5 event families (or `anyFailed: false`) -> compile error! // [!code highlight]
)
```

### Candidate staging, wire-invariant `{ only }`, durable `ctx.release()`, and `flowSlot`

Now scale `flow()` to a multi-stage workflow skeleton shared across teams — solving Cracks 2, 3, and 4 in forty lines:

```ts title="verified-audit.flow.ts"
import { Effect, Option, Schema } from "effect"
import { defineOp, flow, flowSlot, inspectFlow, P, suspendedCursorOf } from "@xandreed/sdk"

// Reusable abstract extension slot: framework defines the schema contract, each app binds its own port!
export const VerifyFindingDraft = flowSlot("VerifyFindingDraft", {
  input: Schema.Struct({ draft: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean, feedback: Schema.String }),
})

// Schema-validated atomic Effect operation:
export const TrimDraft = defineOp(
  "trimDraft",
  { input: Schema.Struct({ raw: Schema.String }), output: Schema.String },
  Effect.fn("flow.trimDraft")(function* ({ raw }) {
    return raw.trim()
  }),
)

export const auditFlowSkeleton = flow<string>("audit-and-harvest")
  .slots({ VerifyFindingDraft })
  // Stage 1: Investigation (up to 4 steps per visit, at most 2 visits)
  .stage("investigate", { maxSteps: 4, maxVisits: 2, onSpendRefusal: "return" }, (s) =>
    s
      .when({ type: "tools.requested" }, (ev, ctx) =>
        ctx.runTools(ev.calls, { concurrency: 4 }))
      .when({ type: "tools.completed" }, (_ev, ctx) =>
        ctx.continue())
      // Fiber-free durable suspension: writes `plugin.engine.suspended` (`skippable: true`) and exits!
      .when({ type: "answer.ready", text: P.startsWith("HOLD:") }, (ev, ctx) =>
        ctx.release({ // [!code highlight]
          ticketId: "dual-signoff",
          reason: ev.text,
          payload: { stage: "investigate" },
        }))
      // Stage candidate internally — zero unverified prose leaks before `"verify"` passes!
      .when({ type: "answer.ready" }, (ev, ctx) => {
        ctx.stageCandidate(ev.text) // [!code highlight]
        return ctx.goto("verify")
      })
      .when({ type: "spend.refused" }, (_ev, ctx) =>
        ctx.goto("harvest", { note: "Budget reached; record any final findings now." }))
      .when({ type: "stage.cap" }, (_ev, ctx) =>
        ctx.goto("harvest", { note: "Step cap reached; record any final findings now." }))
      .exhaustive(),
  )
  // Stage 2: Closing harvest — wire-invariant `only` preserves 100% of the provider's KV cache!
  .stage("harvest", { maxSteps: 2, maxVisits: 1 }, (s) =>
    s
      .when({ type: "tools.requested" }, (ev, ctx) =>
        ctx.runTools(ev.calls, { only: ["reportFinding"] })) // [!code highlight]
      .when({ type: "tools.completed" }, (_ev, ctx) =>
        ctx.continue())
      .when({ type: "answer.ready" }, (ev, ctx) =>
        ctx.deliverOnce(ev.text))
      .otherwise((_ev, ctx) =>
        ctx.deliverStaged("Harvest complete."))
      .exhaustive(),
  )
  // Stage 3: Deterministic verification over staged candidate + bound slot
  .actionStage("verify", {
    maxVisits: 2,
    run: (ctx) =>
      Effect.gen(function* () {
        const draft = yield* ctx.op(TrimDraft, {
          raw: Option.getOrElse(ctx.stagedCandidate, () => ""),
        })
        const check = yield* ctx.slot(VerifyFindingDraft, { draft })
        return { draft, ...check }
      }),
    match: (m) =>
      m
        .when({ ok: true }, (res, ctx) =>
          ctx.deliverOnce(res.draft)) // [!code highlight]
        .when({ ok: false }, (res, ctx) =>
          ctx.goto("investigate", { note: res.feedback }))
        .exhaustive(),
  })
  .finish()
```

Watch how every piece locks into place:

1. **Non-leaking candidate staging (`stageCandidate` -> `actionStage("verify")` -> `deliverOnce` / `deliverStaged`).** In `"investigate"`, `ctx.stageCandidate(ev.text)` parks the model's draft in turn-local memory and jumps to `"verify"`. If `VerifyFindingDraft` returns `{ ok: false }`, the flow loops back to `"investigate"` with a transient repair note — zero unverified answers escape.
2. **Wire-invariant `ctx.runTools(calls, { only: ["reportFinding"] })`.** In `"harvest"`, Tier 2 leaves **every** tool schema untouched on the LLM request wire (100% KV-cache hit!). If the model still tries to call `readLines` alongside `reportFinding`, Tier 2 refuses `readLines` in memory in exact `0..k-1` call order (`isFailure: true`) so `AssistantMessage.toolCalls` and `ToolResult` records stay strictly 1-to-1 paired.
3. **Fiber-free durable suspension (`ctx.release` + `suspendedCursorOf`).** When `"HOLD:"` triggers `ctx.release(...)`, Tier 2 appends a `flowSuspendedEvent` (`plugin.engine.suspended`, marked `skippable: true` so it adds **zero tokens** to future LLM prompts) holding `{ ticketId, cursor: { flowId, stageId, visit, step }, reason, payload, stagedText }` and closes the turn scope cleanly. Zero fibers or DB sockets stay parked; any worker can fold `suspendedCursorOf(result.records)` (`Option<FlowSuspensionData>`) hours later and resume in a fresh turn.
4. **Compile-time `RequireAllSlotsBound` on `.bind(...)`.** Even before binding `VerifyFindingDraft`, `inspectFlow(auditFlowSkeleton)` computes `maxTotalModelSteps = ∑ (maxSteps × maxVisits) = (4 × 2) + (2 × 1) = 10` and renders a complete `stateDiagram-v2` Mermaid chart with formatted `PatternAst` edge labels (`text startsWith "HOLD:"`). Try passing `auditFlowSkeleton` directly to `agent("auditor").use(auditFlowSkeleton)` before calling `.bind({ VerifyFindingDraft: ... })`, and TypeScript stops you cold:
   `'Cannot seal agent: flow still has unbound slots (VerifyFindingDraft); call flow.bind({...}) first'`.
   Once an app calls `auditFlowSkeleton.bind({ VerifyFindingDraft: (input) => ... })`, `UnboundSlots` empties to `{}` and any Effect `Context.Service` used inside the handler lifts automatically into `FlowSpec`'s `Req`.

### The 5-boundary rule: `flow()` graph vs. `defineOp` / `Effect.fn`

A common question when teams adopt statechart flows is: *"Should every helper function become a `flow()` stage?"* No — turning pure math or HTTP retries into statechart nodes turns clean code into spaghetti diagrams. Use this **5-boundary test**:

| Put it in the `flow()` graph when it… | Keep it in `defineOp` / `Effect.fn` when it… |
| --- | --- |
| Crosses a **model inference step** (changes `note`, `toolChoice`, or stage) | Parses data, queries SQL/HTTP, or formats domain objects |
| Changes **tool scheduling or gating** (`concurrency`, `only`) | Retries a transient socket blip (`Effect.retry` / `ExecutionPlan`) |
| **Suspends and releases** the turn fiber (`ctx.release`) | Runs deterministic validation, diff quoting, or scoring math |
| Stages, withholds, or delivers **user-visible output** (`stageCandidate`, `deliverOnce`) | Computes hashes, clips strings, or normalizes payloads |
| Needs to appear as a **node or edge** in `inspectFlow().mermaid` or Studio | Is an internal implementation detail of a single check |

## 3. Minting your enterprise SDK, sealed governance floors, and `AgentIr`

Now put on the platform engineering hat. You want to ship `@acme/agent-sdk` so twenty product teams get your catalog of capabilities, tools, ops, and flows with full IDE autocomplete — **and** you need a mathematical guarantee that no product team (and no visual Studio JSON blueprint loaded from Postgres) can strip out SOC2 controls.

### Disjoint `defaults` vs. non-bypassable `enforced` (`SealedFloor`)

`createAgentSdk` splits convenience starter settings (`defaults`) from mandatory platform invariants (`enforced`) at both the type level and the runtime execution level:

```ts title="acme-sdk.ts"
import { createAgentSdk, withCap } from "@xandreed/sdk"

export const acmeSdk = createAgentSdk({
  namespace: "@acme/agent-sdk",
  capabilities: { pciAudit },
  tools: { lookupCharge, issueRefund },
  ops: { TrimDraft },
  flows: { triageFlow },
  // Compile-time facet gate: `.use(...)` fails `tsc` unless `"acme.pci-audit"` is attached!
  requiredFacets: ["acme.pci-audit"], // [!code highlight]
  // Inner ring — overridable convenience defaults (cleared cleanly by `.replaceDefaults()`):
  defaults: {
    system: "Respond concisely and cite ch_tok_* charge tokens.",
  },
  // Outermost SealedFloor — CANNOT be cleared by `.replaceDefaults()`, app wrappers, or Studio IR!
  enforced: { // [!code highlight]
    policyId: "acme-soc2-2027.1",
    hardMaxSteps: 6,
    maxTurnSpendUsd: 1.5,
    tenantSpanAttribute: "acme.tenant.hash",
    criticalToolApproval: true,
    system: "Never output internal merchant secrets or unmasked card digits.",
  },
})

export const prodBillingAgent = acmeSdk
  .agent("billing-support")
  .replaceDefaults() // clears `defaults.system` (and resets `DefaultReq` to `never`), NOT `enforced`! // [!code highlight]
  .system("Help enterprise billing admins reconcile duplicate charges.")
  .tools([acmeSdk.tools.lookupCharge, acmeSdk.tools.issueRefund])
  .pipe(withCap(acmeSdk.cap.pciAudit({ blockRawPan: true })))
  .use(acmeSdk.flows.triageFlow)
```

Look at the **3-ring Kleisli onion** `sealSpec` builds around every prompt, model call, and tool execution:

```text
enforced( app( defaults( handler ) ) )
```

1. **Outermost `enforced` ring (`SealedFloor`).** Runs *first* on every inbound call and *last* on every outbound reply. Calling `.replaceDefaults()` clears `defaults` and resets `DefaultReq` to `never`, while keeping `EnforcedReq` and `SealedFloor` untouched.
2. **Automatic critical-tool gating.** Notice `issueRefund` never called `ctx.approve(...)` inside its body — it only declared `risk: "critical"`. Setting `criticalToolApproval: true` in `enforced` injects `"enforced.critical-tool-approval"` in the outermost ring *and* conditionally adds `Approval` to `EnforcedReq`, so forgetting to provide an `Approval` layer in `main.ts` fails `tsc`!
3. **Compile-time `RequireFacets` + clamped `hardMaxSteps`.** Remove `.pipe(withCap(acmeSdk.cap.pciAudit(...)))` and `.use(...)` fails to compile with `'Cannot seal agent: missing required organization capability "acme.pci-audit"'`. Pass a 20-step flow and `hardMaxSteps: 6` clamps `inspectAgent(prodBillingAgent).maxSteps` to `6`.
4. **Tier-3 budget & non-PII OTLP enforcement (`withEnforcedStepBackend`).** At your Effect `Layer` edge, wrap any `StepBackend` with `withEnforcedStepBackend(acmeSdk.enforcedPolicy!)(nativeStepBackend)`. On every turn, it carves a per-turn `$1.50` `makeScopedModelSpend` child ledger out of the parent `ModelSpend` service (enforcing both the turn cap and the tenant cap without double-charging) and stamps `efferent.sdk.namespace`, `efferent.policy.id`, and a 32-bit FNV-1a hashed `tenant_<8-hex>` attribute onto the OTLP span — zero raw customer emails or user IDs ever hit your telemetry collector.

### Hot-binding Studio and Postgres `AgentIr` blueprints with zero `unknown` in `R`

What happens when non-TypeScript domain analysts author workflows on a visual Studio canvas (or compile `.eflow` playbooks) and store them as JSON in Postgres?

In most TypeScript frameworks, the moment you load an agent definition from JSON at runtime, static dependency tracking evaporates: the dynamic runner returns `Effect<TurnResult, Err, unknown>` (or uses an untyped service locator that crashes mid-turn when a blueprint references a capability whose service port wasn't wired).

In `@xandreed/sdk` `0.31.0`, `AgentIr` and `FlowIr` are canonical Effect `Schema` entities — and `acmeSdk.bindIr(ir)` bounds Effect's `R` channel statically via **`CatalogUpperBoundReq`**:

```ts title="studio-hot-bind.ts"
import { Effect, Schema } from "effect"
import { AgentIr, interpretAgent, projectStatechart } from "@xandreed/sdk"

export const runStoredBlueprint = (rawJsonFromPostgres: unknown, customerId: string) =>
  Effect.gen(function* () {
    // 1. Validate canonical JSON blueprint with Effect Schema (zero `JSON.parse`, zero `eval`):
    const ir = yield* Schema.decodeUnknownEffect(AgentIr)(rawJsonFromPostgres)

    // 2. Project nodes, edges, and `stateDiagram-v2` Mermaid for the Studio UI with zero IO:
    const chart = projectStatechart(ir.flow)
    void chart.mermaid

    // 3. Validate against `acmeSdk` (`requiredFacets`, capability configs, tool refs, reachability)
    //    and attach `acmeSdk`'s non-bypassable `enforced` floor!
    const boundSpec = yield* acmeSdk.bindIr(ir) // [!code highlight]

    // 4. `boundSpec` has R = `Approval | AuditSink` (`DefaultReq | EnforcedReq | CatalogUpperBoundReq`)
    //    — ZERO `unknown` in Effect's R channel!
    return yield* interpretAgent(boundSpec, {
      message: "Reconcile duplicate charge ch_tok_4242.",
      owner: customerId,
    })
  })
```

Why is `R` completely free of `unknown`? Because `acmeSdk.bindIr(ir)` only admits capabilities, tools, and operations registered in `acmeSdk`'s closed catalog (`OrgIrBindError` rejects anything unknown, any invalid capability config, any missing `requiredFacets`, or any unreachable `FlowIr` node before a turn opens). TypeScript computes the exact finite union of services every item in `acmeSdk` could ever ask for:

```ts
DefaultReq | EnforcedReq | CatalogUpperBoundReq<Capabilities, Tools, Ops>
```

Provide a `Layer` satisfying that finite union once at server startup, and `tsc` proves **at build time** that every valid `AgentIr` blueprint stored in Postgres today or six months from now has 100% of its runtime Effect services wired.

## Trust, verified: three more runnable conformance kits (and Lesson 22 in your browser)

Just as `StepBackend` adapters verify equivalence with `stepBackendConformance`, `@xandreed/sdk` `0.31.0` ships runnable conformance suites for all three authoring primitives — each tested against broken mutants in CI:

- **`capabilityConformance`** — proves `static-inspection-purity`, `cache-prefix-stability` (Zone-0 `system` never mutates across turns), `kleisli-outside-in-order` (with isolated `CapState`), and `value-refusal-no-throw`.
- **`opConformance`** — proves `schema-input-rejection`, `valid-execution-and-output-schema`, and `deterministic-repeatability`.
- **`flowConformance`** — proves `static-graph-inspection` (`0` unbound slots, valid `stateDiagram-v2` Mermaid), `bounded-termination` (adversarial infinite tool-call streams halt within `maxTotalModelSteps`), and `tool-call-result-pairing` (`0..k-1` order under concurrency).

We already dogfooded the entire stack inside `@xandreed/review` ([Anatomy of a multi-turn PR reviewer](/posts/sandboxed-pr-reviewer/)), where `reviewSdk` packages `freerReviewTools`, `reviewTurnGuards`, and the staged `finderFlow` and `verifierFlow` statecharts.

And you can break and verify every piece live in your browser tab right now — zero install, zero API key:

- **[Lesson 22: Capabilities, staged flows, and your own SDK](https://xandreeddev.github.io/efferent/learn/enterprise-sdk/)** — step through a PCI refusal, a `P.gt(0)` flow repair, and an enforced-floor critical refund approval on Echo or WebGPU, then press **Run kit** to execute all seven `capabilityConformance` + `flowConformance` checks against your edited code in milliseconds.
- **[Enterprise Agent SDK tutorial](https://xandreeddev.github.io/efferent/docs/concepts/sdk-tutorial/)** — a rung-by-rung build guide from a four-line agent to a multi-team governed SDK and Postgres `AgentIr` loader.
- **[Core interfaces reference](https://xandreeddev.github.io/efferent/docs/concepts/sdk-interfaces/)** — every interface signature, variance modifier, `.d.ts` guarantee, and algebraic law in one place.

## What it costs

- **Dynamic `bindIr` hosts wire the catalog's upper-bound `Layer` stack.** A statically authored `acmeSdk.agent("x")` requires *only* the Effect services of the tools and capabilities that specific agent attached. Because `acmeSdk.bindIr(ir)` loads arbitrary valid blueprints at runtime, its `R` is `CatalogUpperBoundReq` — the union of services across the SDK catalog — so the host process running Studio blueprints provides layers for the whole catalog up front.
- **Refinement guards (`P.gt`, `P.startsWith`, `P.guard`) require an explicit fallback arm.** Because `Excluded = never` on non-finite refinements, writing `.when({ type: "tools.completed", failedCount: P.gt(0) }, ...)` followed by `.when({ type: "tools.completed", failedCount: P.lte(0) }, ...)` still asks for a general `{ type: "tools.completed" }` (or `.otherwise(...)`) arm to satisfy `.exhaustive()`. TypeScript doesn't run an SMT arithmetic solver over arbitrary numbers, and requiring one explicit fallback arm is vastly cheaper than letting a missed `NaN` or boundary value crash a turn at runtime.
- **Fiber-free `ctx.release` makes resumption an explicit turn, not hidden coroutine magic.** Releasing the fiber on human sign-off means local JavaScript closures don't hang around in RAM for three days; anything the resuming worker needs must live in the journal (`FlowSuspensionData.payload`, `stagedText`, and prior conversation records) — which is why it survives process restarts, region failovers, and `Sessions.fork` cleanly.
