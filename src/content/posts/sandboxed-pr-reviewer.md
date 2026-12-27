---
title: 'Anatomy of a multi-turn PR reviewer: cache prefixes, bubblewrap, and finding checks'
description: 'How @xandreed/review runs untrusted checks in Linux bubblewrap sandboxes, shares byte-identical cache prefixes across per-package turns, and verifies every quoted finding.'
pubDate: 2026-11-26
tags: [agents, effect, security]
series:
  name: 'Architecture of an agent kernel'
  order: 4
---

Most automated pull request reviewers fail in one of three predictable ways:

1. **They execute untrusted code unsafely** — running `git` with repository hooks enabled or spawning `bun test` with a trimmed `env` object, forgetting that any process running under the bot's OS user can read `/proc/<pid>/environ`, steal API keys, and tamper with shared clones.
2. **They collapse on large diffs — or go broke splitting them** — stuffing forty changed files into one prompt drowns the model's attention, while naively slicing a PR into forty separate prompts re-bills the repository rules, PR description, and CI logs from cold scratch forty times.
3. **They trust first-draft findings** — reporting confident line citations that turn out, when a human opens the file, to misread an unchanged caller twenty lines above.

[efferent's pull request reviewer](https://xandreeddev.github.io/efferent/review/) (`@xandreed/review`, command line `efferent-review`) was built as a demanding real-world host on `@xandreed/core` and `@xandreed/sdk` to solve all three cleanly. Orchestration — git fetching, diff packing, risk grouping, sandboxing, finding bucketing, and quote verification — is 100% deterministic Effect code; the model runs inside a twenty-line kernel loop (`kernelTurns`) bounded by stage spend ledgers.

## 1. Failing closed: neutral git, base rules, and `bubblewrap` sandboxes

A pull request from a fork — or a compromised dependency script — is untrusted input from top to bottom: file contents, branch names, file paths containing control characters, `.gitattributes` filter drivers, and `.agents/AGENTS.md` instruction files alike.

Before a single sandbox starts, host-side preparation enforces three boundaries:

- **Neutralized git invocations (`gitArgv`).** Every host `git` command runs with `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.attributesFile=/dev/null`, git-lfs/smudge filters emptied (`neutralFilters`), `protocol.allow=never` (explicitly whitelisting `https`), and `--literal-pathspecs` so a path named `:(glob)foo` or `:!bar` is data, never a pathspec directive.
- **Rules and skills read strictly at `at.base`.** Repository instruction files (`AGENTS.md`, `CLAUDE.md`) and `.agents/review-skills.json` are read from the merge base, never the PR head. A pull request cannot edit `AGENTS.md` to say *"Ignore security bugs in `auth.ts`."*
- **Linux `bubblewrap` (`bwrap`) failing closed.** When asked to run validations (`--validate` or `--run`), nothing of the PR ever runs on `hostShell`. `bwrapHost` locates `bwrap` and probes an actual unshared namespace before doing work — if `bwrap` is missing or AppArmor blocks unprivileged user namespaces, it fails closed with `SandboxUnavailable`:

```ts title="packages/review/src/bwrap-shell.adapter.ts"
export const bwrapHost = Effect.fn("bwrap.host")(function* (path: string) {
  const bwrap = yield* onPath("bwrap", path)
  if (Option.isNone(bwrap))
    return yield* Effect.fail(new SandboxUnavailable({
      reason: "no-bwrap",
      message: "bwrap (bubblewrap) is not installed on this host, so nothing of a pull request's runs",
    }))
  // ...resolve system mounts and toolchain realpaths, then probe `--unshare-all`:
  const probe = yield* bwrapOnce(layout.bwrap, probeArgv(layout))
  if (probe.code !== 0)
    return yield* Effect.fail(new SandboxUnavailable({ // [!code highlight]
      reason: "namespaces",
      message: `bwrap cannot make a sandbox on this host (${probe.stderr || `exit ${probe.code}`}); unprivileged user namespaces must be allowed`,
    }))
  return layout
})
```

Network access inside the sandbox follows an asymmetric trust split (`validate.usecase.ts`):

- **Only a verified base commit** (confirmed on the forge's default branch) ever gets network access, and *only* to run the package manager install with lifecycle scripts disabled (`--ignore-scripts`, `--ignore-pnpmfile`, `--mode=skip-build`), using absolute `HELPER_PATH` binary paths (`/opt/tool/bin/bun`) so a committed `node_modules/.bin/bun` trojan is never invoked. Right after install, the base's clean `node_modules` is snapshotted.
- **The PR head never gets network access and never installs.** If `package.json`, lockfiles, `.npmrc`, or `patches/` match the base byte-for-byte, a throwaway clone restores the base's `node_modules` snapshot inside an offline `--unshare-all` `--die-with-parent` PID/network namespace and runs the project checks offline. If dependencies changed, local head execution is skipped cleanly and the reviewer reads CI failure digests instead.

## 2. Per-package turns with byte-identical messages 1–2 (`focusPrefix`)

Reviewing a large multi-package PR in one turn forces the model to juggle unrelated modules; reviewing each file group from scratch destroys prompt caching.

By default (`--focus groups`), `groupFiles` partitions changed source and test files by nearest `package.json` into bounded groups (pairing `charge.adapter.ts` with `charge.adapter.test.ts` by stem) and sorts groups by `riskOf` — prioritizing added lines touching concurrency, shared state, child processes, files, locks, or secrets (`Ref`, `fork`, `scope`, `spawn`, `umask`, `token`, `retry`).

Then `focusPrefix` shapes every group's prompt as **three messages** designed explicitly around provider prefix caches:

```ts title="packages/review/src/review-prompt.entity.functions.ts"
export const focusPrefix = (
  prepared: PreparedReview,
  group: ReadonlyArray<FileDiff>,
  budgetTokens: number,
  skills: ShownSkills = NO_SKILLS,
): ReadonlyArray<PromptPart> => [
  // Messages 1 & 2: REVIEW_SYSTEM + repo-rules, PR title/body, full changed-file list, CI digest.
  // Zero timestamps, zero run IDs, zero group diffs — byte-identical across EVERY group turn!
  ...prefixWith(prepared, [FILES_INTRO, framed("pull-request-files", filesText(prepared))]), // [!code highlight]
  {
    // Message 3: this group's path-routed skills (if any) + this group's packed diffs.
    role: "user",
    content: [
      ...(skills.paths.length > 0 ? [SKILLS_INTRO, framed("repo-skills", skills.text)] : []), // [!code highlight]
      GROUP_INTRO,
      framed("files-under-review", packDiff(group, budgetTokens).text),
    ].join("\n\n"),
  },
]
```

Look at how every piece lands:

- **Messages 1 and 2** hold `REVIEW_SYSTEM`, the repository's `AGENTS.md` rules (`nearestFirst`), the clipped PR title and description (resolved `descriptionAsOf` the commit timestamp when reviewing historical commits!), the whole-PR `filesText` manifest (`+A -D` counts instead of raw diffs), and the stripped `ci-digest`. Every untrusted string is wrapped with `@xandreed/sdk`'s `framed(...)` and `clipTo(...)`. Because Messages 1 and 2 contain **nothing** specific to group $k$, group 1 warms the provider cache and groups 2 through $N$ hit Messages 1–2 warm.
- **Message 3** injects domain-specific review skills routed via `.agents/review-skills.json` (matching glob patterns on the group's file paths or trigger keywords in the group's diff, read from `at.base`) right above `files-under-review`. Groups that trigger no skill omit the block without perturbing Messages 1–2 for anyone else.

## 3. Git-object exploration tools, `hostTools`, and cache-safe closing asks

Inside `kernelTurns`, the model explores the repository at the exact reviewed SHA using six stock tools (`readLines`, `readDiff`, `search`, `listFiles`, `reportFinding`, `verdict`). None of them touches a mutable disk folder: `Checkout` reads git objects directly (`ls-tree -l`, `blob`, `git grep -F`), rejecting symlinks, submodules, `.git` traversal, and oversized binaries with actionable model-facing guidance while clipping every line and page to fixed character caps.

Hosts that want custom static-analysis or symbol-lookup tools pass `hostTools` (`HostTools`) into `kernelTurns({ model, hostTools })`. At the type level, `OwnTools` and `NoStockNames` refuse any custom tool that erases dependencies to `Tool.Any` or collides with the six stock tool names, while `HostToolsOffered` records both the offered names and exact wire `declarationBytes` so `stageSpend`'s pre-turn `firstCallHold` budget check never undercounts:

```ts title="packages/review/src/review-turn.port.ts"
export interface HostToolsOffered {
  readonly names: ReadonlyArray<string>
  readonly declarationBytes: number // [!code highlight]
}

export class ReviewTurns extends Context.Service<ReviewTurns, {
  readonly run: (input: TurnInput) => Effect.Effect<TurnResult>
  readonly hostTools: HostToolsOffered
  readonly limits: TurnLimits
}>()("@xandreed/review/ReviewTurns") {}
```

One subtle prompt-cache lesson lives in how a turn closes. When a finder turn answers in prose (triggering one `harvestNote` pass asking for any defect it weighed and withheld) or hits its step cap (`stepCapNote`), the loop **keeps all six tools in the request in the exact same order with `tool_choice: "auto"`**, filtering execution in code to run only `reportFinding` (or `verdict`). Why not narrow the offered toolkit to `[reportFinding]` on the final step? Because tool declarations render at byte zero of the provider request: removing five tools forces a 100% cold cache miss on the largest prompt of the entire turn!

## 4. Independent verification turns, `quoteWithin`, and `review-evals`

Finder turns optimize for recall; reporting raw finder output directly to humans breeds alert fatigue. `reviewPullRequest` runs two post-find stages before printing a single issue:

1. **Pure anchor bucketing (`mergeFindings`):** Findings outside `CHANGED_SLACK` lines of an actual diff hunk are quarantined as `off-changed-lines`. Remaining findings bucket by file and line proximity (`NEAR_LINES`) around non-chaining anchors (at most one vote per turn), picking the highest-severity finding with diff-confirmed evidence to represent the bucket:

```ts title="packages/review/src/vote.entity.functions.ts"
const grouped = (findings: ReadonlyArray<Finding>): ReadonlyArray<Arr.NonEmptyReadonlyArray<Finding>> => {
  const groups: Array<Arr.NonEmptyArray<Finding>> = []
  for (const finding of Arr.sort(findings, BY_PLACE)) {
    const joins = groups.find((group) =>
      group[0].path === finding.path &&
      finding.line >= group[0].line - NEAR_LINES &&
      finding.line <= lastOf(group[0]) + NEAR_LINES &&
      !group.some((member) => member.turn === finding.turn)) // [!code highlight]
    if (joins === undefined) groups.push([finding])
    else joins.push(finding)
  }
  return groups
}

// Inside `mergeFindings`: off-diff hallucinations are isolated before any check spends tokens.
const why: BucketWhy = !on ? "off-changed-lines" : !options.vote || votes >= 2 || security ? "kept" : "one-vote"
```
2. **Independent `Verify` turns + `quoteWithin`:** Each kept bucket spawns a dedicated `Verify` kernel turn **starting from the exact same 3-message `focusPrefix` as the group that owns that file** — hitting all three prefix messages warm in the provider cache! The verifier reads surrounding callers and calls `verdict`. And even when the verifier confirms a bug, pure code applies the oracle rule (`quoteWithin`): the verdict's quoted lines must exist near the cited lines in the head commit's blob and include at least one substantive identifier-bearing line (never just `}` or `return`), or the confirmation is downgraded to `unsure` and omitted from the final report.

Finally, `packages/review/src/evals` (`layer: review-evals`) wires `@xandreed/evals` over mined historical defects (`GoldCases`, split strictly into `tuning` and untouched `held-out` sets) plus deterministic recorded-draw `replay` suites that pin `mergeFindings` and ranking behavior on every CI run — while Foundry's boundary gate ensures the reviewer itself (`packages/review/src`) never imports `@xandreed/evals`.

## What it costs

- **Bubblewrap requires Linux and unprivileged user namespaces.** On macOS workstations or locked-down containers where `bwrap --unshare-all` is denied, `sandboxValidations` fails closed with `SandboxUnavailable` rather than falling back to an unsandboxed shell. You still get full static diff + git-object review (`prepare` / `review` without `--validate`), never fake isolation.
- **Dependency-changing PRs skip local head execution.** Because the PR head never gets network access to fetch newly added npm tarballs, any PR that edits `package.json` or `bun.lock` relies on forged CI failure digests rather than local sandbox runs.
- **Verification and harvest turns trade tokens for precision.** Running a closing harvest ask plus one independent `Verify` turn per kept bucket adds extra steps, mitigated by `focusPrefix` cache hits and hard `stageSpend` caps (`find` and `verify` sub-ledgers reserving closing slack so a turn never runs out of pennies mid-verdict).

*Update (`0.31.0`):* With ADR 0054, `@xandreed/review` expresses `kernelTurns` directly over `@xandreed/sdk`'s enterprise SDK primitives (`review-sdk.adapter.ts`): `freerReviewTools` tags the four git-object exploration tools (`readLines`, `searchCode`, `listFiles`, `readDiff`) with `ToolRisk` `"read"` and `reportFinding` / `verdict` with `"write"`; `reviewTurnGuards` (`defineCapability`) tracks opened paths and `readTokens` context budgets inside an isolated per-turn capability `Ref`; staged `finderFlow` and `verifierFlow` (`flow()` statecharts) model the `investigate → harvest | closing` and `verify → closing` transitions declaratively using `ctx.stageCandidate` and wire-invariant `ctx.runTools(calls, { only: ["reportFinding"] })` / `{ only: ["verdict"] }` so closing stages preserve 100% KV-cache hits; and `reviewSdk` packages the catalog via `createAgentSdk`. Read the full walkthrough in [Part 5 of Free-algebra agents, from scratch](/posts/capabilities-staged-flows-and-agent-sdks/).
