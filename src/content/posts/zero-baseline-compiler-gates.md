---
title: 'Compiler gates for agent-written code: zero baselines, file roles, and boundary layers'
description: 'Style guides in AGENTS.md decay under coding agents. Efferent enforces 44 TypeScript AST, type-checker, file-role, and dependency-boundary rules at a strict zero baseline.'
pubDate: 2026-11-24
tags: [effect, typescript, agents]
series:
  name: 'Building on an agent kernel'
  order: 3
---

The easiest way to ask a coding agent to respect your architecture is to add another bullet point to `AGENTS.md`. It is also the fastest way to watch your architecture rot.

Put an LLM thirty steps deep into a complex refactor with a failing test, and watch what prose rules compete against: `as any` makes a red type error vanish in four keystrokes; `Effect<A, E, unknown>` silences a missing `Layer` dependency; `JSON.parse` skips writing a `Schema`; importing `node:fs` directly inside a shared helper saves wiring a `Context.Service` port — and silently breaks your browser bundle. Neither humans under deadline pressure nor coding agents optimizing for a green test suite reliably obey prose guidelines when the compiler waves the shortcut through.

In [Efferent](https://github.com/xandreeddev/efferent), `AGENTS.md` is only the map. Every enforceable rule in it is backed by `@xandreed/foundry` (`bun run typecheck`), running **44 TypeScript AST, type-checker, file-role, registration, and dependency-boundary rules** across every package — including Foundry itself — at a strict **zero baseline**.

## Type-checker rules over one shared `ts.Program`

Regex and surface-AST linters fail on Effect code because types carry the architecture. If someone defines `type AnyEnv = unknown` and writes `Effect.Effect<User, DbError, AnyEnv>`, a syntax check sees a harmless type identifier — while at runtime, Effect's compile-time dependency injection has just been switched off, turning a missing service into a mid-turn crash.

Foundry constructs **one `ts.Program` and `ts.TypeChecker`** for the workspace and runs `tsc` diagnostics (`ts/<code>`) alongside custom idiom and architecture packs in a single pass. Look at `effect/no-unknown-requirements`:

```ts title="packages/foundry/src/gates/rules/unknownRequirements.ts"
const REQUIRING = ["Effect", "Stream", "Layer"]

const isEffectInterface = (checker: ts.TypeChecker, name: ts.Identifier): boolean => {
  const symbol = checker.getSymbolAtLocation(name)
  const resolved = symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0
    ? checker.getAliasedSymbol(symbol)
    : symbol
  return (resolved?.declarations ?? []).some((declaration) =>
    ts.isInterfaceDeclaration(declaration) &&
    /[\\/]node_modules[\\/]effect[\\/]/.test(declaration.getSourceFile().fileName)) // [!code highlight]
}

export const noUnknownRequirements: IdiomRule = {
  id: RuleId.make("effect/no-unknown-requirements"),
  defaultSeverity: "error",
  description: "an `Effect`, `Stream` or `Layer` type names what it requires: never `unknown` as its R",
  fixHint: "name the services in R (their identifiers, `never` for none) or keep R a type parameter",
  check: ({ sourceFile, checker }) =>
    matchesIn(sourceFile, (node) => {
      if (!ts.isTypeReferenceNode(node)) return []
      const name = nameOf(node.typeName)
      const requirements = node.typeArguments?.[2]
      return REQUIRING.includes(name.text) &&
        requirements !== undefined &&
        (checker.getTypeFromTypeNode(requirements).flags & ts.TypeFlags.Unknown) !== 0 && // [!code highlight]
        isEffectInterface(checker, name)
        ? [{ node, message: `\`${node.typeName.getText(sourceFile)}<…, unknown>\` hides what it requires` }]
        : []
    }),
}
```

Because every rule receives `{ sourceFile, checker }`, Foundry catches `unknown` behind aliases while ignoring an unrelated local interface that happens to be named `Layer`.

The rest of the `effect/*` pack closes the exact shortcuts coding agents reach for first in Effect 4.0.7:

- **Control flow & errors:** `effect/no-try-catch` (bans `try`/`catch`, `throw`, and non-Effect `.catch()`), `effect/match-over-tag-switch` (enforces exhaustive `Match.valueTags` / `Option.match` over `switch` or `else-if` chains on `_tag`, `.type`, `.role`, `.mode`), `effect/no-silent-ignore` (bans bare `Effect.ignore` without an explicit log level), and `effect/no-instanceof-tagged-error` (even in tests, where dual package copies break `instanceof`).
- **Boundary decoding & determinism:** `effect/no-as-any`, `effect/no-as-never`, `effect/no-record-cast`, `effect/no-json-parse`, `effect/no-sync-codec` (forces `Schema` Effect/Result/Option codecs), `effect/no-process-env` outside `main.ts`, `effect/no-ambient-time-random` (forces Effect's `Clock` and `Random`), and `effect/branded-id-fields` (refuses any unbranded `id` or `<x>Id` field inside `*.entity.ts` schemas, even wrapped inside `Schema.optionalKey` or `Schema.Array`).
- **Concurrency & telemetry:** `effect/require-concurrency-option` (every `Effect.all` or `Effect.forEach` must state `{ concurrency }` explicitly), `effect/bounded-pubsub`, `effect/callback-buffer-size`, and `effect/prefer-effect-fn` (service boundaries use traced `Effect.fn("area.op")` instead of anonymous `Effect.gen`).

## File roles: hexagonal architecture in the filename

Most repositories try to keep domain logic pure by drawing folder diagrams on a whiteboard. Foundry enforces hexagonal roles by **file suffix** (`architecture/role-suffix-required`):

| Role suffix | What lives there | Extra architecture gates applied |
| --- | --- | --- |
| `*.entity.ts` | `Schema` definitions, branded IDs, `Schema.TaggedError`s | `contracts-contain-no-behavior` (zero exported functions!), `no-raw-promise-core`, `no-runtime-imports-core`, `layers-live-at-edges` |
| `*.entity.functions.ts`, `*.usecase.ts` | Pure domain folds, transitions, and Effect use-case flows | `no-raw-promise-core` (no `async`/`await`/`Promise`/`Effect.run*`), `no-runtime-imports-core` (no `node:`/`bun`), `layers-live-at-edges` |
| `*.port.ts` | `Context.Service` contracts (`architecture/context-tags-live-in-ports`) | Base `effect/*` + `boundaries/*` rules |
| `*.adapter.ts` | Plugin `Layer`s, SQL/HTTP/disk IO, wire unwrapping | May unwrap `Option.getOrUndefined` at wire edges |
| `*.conformance.ts` | Runnable contract test kits shipped with ports | May assert raw error codes and provider namespaces |

Drop a `utils.ts` or `helpers.ts` into `packages/sdk/src` and `architecture/role-suffix-required` refuses the file immediately — forcing you to decide whether you are defining data (`.entity.ts`), pure rules (`.entity.functions.ts`), a service contract (`.port.ts`), or an IO layer (`.adapter.ts`).

Even inside inner-core files, `effectArchitecture.ts` checks that nobody smuggles raw promises or Effect runners past the adapter boundary:

```ts title="packages/foundry/src/gates/rules/effectArchitecture.ts"
const isCore = (sourceFile: ts.SourceFile): boolean =>
  /\.(?:entity|entity\.functions|usecase|usecase\.functions)\.ts$/.test(fileName(sourceFile))

const isEffectRunner = (node: ts.Node): node is ts.PropertyAccessExpression =>
  ts.isPropertyAccessExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "Effect" &&
  node.name.text.startsWith("run") // [!code highlight]

// Inside architecture/no-raw-promise-core:
if (ts.isAwaitExpression(node)) matches.push({ node, message: "await is an adapter concern" })
if (isEffectRunner(node)) matches.push({ node, message: `Effect.${node.name.text} belongs at a runtime edge` })
if (method === "then" || (method === "catch" && !isEffectExport(checker, node.expression))) { // [!code highlight]
  matches.push({ node, message: `.${method}() is banned in the Effect core` })
}
```

Notice `!isEffectExport(checker, node.expression)`: calling `Effect.catch` in a pipe passes because the type checker resolves `catch` to `effect`, while calling `.catch()` on a stray `Promise` fails on the spot. Meanwhile, the nine legacy eval files that predate `role-suffix-required` sit in a frozen `ROLELESS_FILES` allow-list that **only shrinks**: rename or delete one without removing its entry from `ROLELESS_FILES`, and Foundry fails the build.

## Inward-only boundaries and exact-match `externals`

How do we guarantee `@xandreed/core` and `@xandreed/sdk` run unmodified inside a web browser (`20` interactive `/learn` lessons) while `@xandreed/sdk/node` hosts SQLite, Postgres, `node:child_process`, and Anthropic's SDK in the same package?

Every package, contract folder, stock plugin folder, Node port folder, and test glob has its own entry in `foundry.config.ts`'s `boundaries.layers`:

```ts title="foundry.config.ts"
{
  name: "core-kernel",
  path: "packages/core/src/**",
  canImport: [], // [!code highlight]
  externals: ["effect"], // [!code highlight]
},
{
  name: "sdk-kernel-contracts",
  path: "packages/sdk/src/contracts/**",
  canImport: ["core-kernel"],
  externals: ["effect", "effect/ai"],
},
{
  name: "sdk-kernel-plugin-memory-summary",
  path: "packages/sdk/src/plugins/memory-summary/**",
  canImport: ["sdk-kernel-contracts", "core-kernel"], // [!code highlight]
  externals: ["effect"],
},
{
  name: "sdk-kernel-node-journal-sqlite",
  path: "packages/sdk/src/node/journal-sqlite/**",
  canImport: ["sdk-kernel-node-writer", "sdk-kernel-contracts", "core-kernel"],
  externals: ["effect", "node:", "bun:sqlite"],
},
{
  name: "sdk-kernel-node-model-anthropic",
  path: "packages/sdk/src/node/model-anthropic/**",
  canImport: ["sdk-kernel-node-model-spend", "core-kernel"],
  externals: ["effect", "effect/ai", "effect/http", "@effect/ai-anthropic"], // [!code highlight]
},
{
  name: "sdk-kernel",
  path: "packages/sdk/src/**",
  canImport: [/* contracts + stock plugins only */],
  externals: [],
  restricted: ["node"], // [!code highlight]
},
```

Look at what `boundaries/illegal-import` and `boundaries/illegal-external` enforce on every import clause and dynamic `import("...")`:

1. **Plugins cannot import sibling plugins.** `sdk-kernel-plugin-memory-summary` can import `sdk-kernel-contracts` and `core-kernel`, never `sdk-kernel-plugin-skills` or `sdk-kernel-node-*`. Every plugin composes exclusively through contracts and events (ADR 0001).
2. **`externals` is an exact set, not a ceiling.** `"effect"` admits core Effect modules only; barrels like `"effect/ai"` or `"effect/sql"` must be named explicitly; `"bun:test"` and `"effect/testing"` exist *only* on `*-tests` layers; `"@effect/ai-anthropic"` exists *only* in `model-anthropic`. And if a layer lists an external that none of its files actually imports, the gate **fails** — so external dependency surface area can only shrink unless widened in a reviewed diff.
3. **Zero dead exports, zero unregistered packages, zero leaked paths.** `quality/exports-have-consumers` verifies every symbol on `CURATED_ENTRIES` has a real consumer or `@public` JSDoc; `quality/package-registered` verifies every workspace package is wired into `CHECKED`, `boundaries`, `tsconfig.base.json`, and `scripts/build-packages.ts`; `quality/no-private-text` scans every git-tracked file for non-placeholder home directory paths.

## Why `baseline: "empty"` beats debt ratchets

Foundry originally supported fingerprinted debt baselines (`.foundry/baseline.json`) for onboarding legacy repositories. In Efferent itself, we set `baseline: "empty"` (`quality/baseline-empty`).

A non-empty baseline tempts every hurried developer — and every coding agent that discovers `--update-baseline` in `--help` — to grandfather a hard violation instead of fixing the root cause. When we introduce a new Foundry rule that flags 60 existing sites across the monorepo, we never add 60 fingerprints to `.foundry/baseline.json`. Instead, the rule enters `foundry.config.ts` scoped to one clean package (`include: [src("core")]`), we fix the remaining packages one PR at a time, and once all eight packages pass, we switch `include` to `CHECKED`. `.foundry/baseline.json` stays at `0` entries permanently.

## What it costs

Enforcing 44 compiler gates at a zero baseline trades three real frictions for structural integrity:

- **Adding a folder or dependency is explicit ceremony.** Creating a new plugin under `packages/sdk/src/plugins/` or importing `effect/http` in a new adapter fails `bun run typecheck` until you register the layer and its exact `canImport` / `externals` in `foundry.config.ts`. That friction is intentional: architectural edges are reviewed in one config file, never smuggled in via a helper import.
- **Type-checker gates take seconds, not microseconds.** Building a full `ts.Program` and querying `ts.TypeChecker` across eight packages takes a couple of seconds rather than the sub-100ms run of a pure-syntax Rust linter — a price we gladly pay because syntax-only linters cannot see `Effect<A, E, R>` type arguments.
- **Gates prove structure, never semantics.** A suite of 44 AST and type rules guarantees an agent didn't swallow an error, leak `node:fs` into the browser bundle, or erase a service requirement. It cannot prove a concurrency lock is deadlock-free or that a test can actually fail when behavior breaks — which is why [careless-stub conformance kits](/posts/zero-config-storage/) and semantic review carry the rest.
