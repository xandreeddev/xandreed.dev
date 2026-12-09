---
title: 'Error messages are prompt engineering now'
description: 'When the reader of a failure is an LLM mid-turn, wording is part of your runtime contract — from oversized JSON tool calls cut at max_output_tokens to test-pinned model text inventories.'
pubDate: 2026-12-06
tags: [agents, ai, effect]
series:
  name: 'Building on an agent kernel'
  order: 1
---

During an evaluation run before Efferent `0.26.0`, an agent tried to write a large generated module in a single `writeFile` call and hit the provider's `max_output_tokens` ceiling halfway through the JSON arguments.

On the OpenAI-compatible wire, a truncated tool call's `arguments` buffer arrives as a raw, unclosed JSON string — 14,200 characters ending mid-line. When that string reached Effect AI's parameter decoder, schema validation did its job and returned a generic parse failure: *expected an object, got a string*.

Watch what the model did next. Because `"Expected object"` says nothing about *truncation*, the model concluded it had formatted the call poorly, regenerated the exact same 14,200-character `writeFile` call from scratch, hit `max_output_tokens` at the exact same token, received `"Expected object"` again, and burned every remaining step of the turn in an identical loop.

Traditional error messages are written for a human engineer sitting next to a stack trace. In an agent loop, **the primary reader of a tool failure is a language model mid-turn**, using your words to decide its very next action — and every character of those words also sits inside your provider's cached prompt prefix. Wording is no longer UI polish. It is a runtime contract.

## Teaching `callTool` why arguments aren't an object

In `0.26.0`, we intercepted raw string tool arguments inside `callTool` *before* Effect AI's toolkit decoder — or any `aroundTools` wrapper — ever sees the call:

```ts title="packages/sdk/src/contracts/turn/tool-call.entity.functions.ts"
export const incompleteArguments = (tool: string, length: number): ArgumentsRefused => ({
  error: "IncompleteArguments",
  message:
    `The call to ${tool} arrived incomplete, so it did not run: its arguments stop after ${length} characters, ` +
    `before they are whole JSON. They were most likely cut off because the call was larger than one answer's ` +
    `output allows. Send the work in smaller calls.`, // [!code highlight]
})

export const argumentsNotAnObject = (tool: string): ArgumentsRefused => ({
  error: "ArgumentsNotAnObject",
  message:
    `The call to ${tool} did not run: its arguments are whole JSON, but not a JSON object. ` +
    `Call ${tool} again with its arguments as one JSON object.`,
})

export const refusedArguments = (tool: string, params: unknown): Option.Option<ArgumentsRefused> =>
  Predicate.isString(params)
    ? Option.some(Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(params), { // [!code highlight]
        onNone: () => incompleteArguments(tool, params.length),
        onSome: () => argumentsNotAnObject(tool),
      }))
    : Option.none()
```

Two lines of diagnosis completely change the trajectory of the turn:

1. If `params` came off the wire as a `string` and fails `Schema.fromJsonString(Schema.Json)`, the stream stopped mid-JSON (`IncompleteArguments`). Naming the character count, the probable cause (*larger than one answer's output allows*), and the concrete recovery move (*Send the work in smaller calls*) causes the model on step $n+1$ to break the write into smaller `writeFile` / `editFile` calls immediately.
2. If `params` parses as valid JSON (say `"hello"` or `[1, 2]`), it wasn't truncated — the model sent a non-object (`ArgumentsNotAnObject`), and the message tells it to wrap the arguments in one JSON object.
3. Only if the tool name is actually registered on the toolkit (`Object.hasOwn(toolkit.tools, call.name)`) does `refusedArguments` run; a hallucinated tool name still falls through to the unknown-tool path so we never leak recovery advice for a tool that doesn't exist.

## What returns as data vs what ends the turn

Not every failure belongs in the model's hands. Look at how `callTool` separates tool-level outcomes from journal and infrastructure faults:

```ts title="packages/sdk/src/contracts/turn/tool-call.entity.functions.ts"
const known = Object.hasOwn(toolkit.tools, call.name)
const refused = known ? refusedArguments(call.name, call.params) : Option.none()

return Option.match(refused, {
  onSome: (failure) => Effect.succeed(ran(failure, true)), // [!code highlight]
  onNone: () => handled<Tools>(toolkit, call).pipe(
    Effect.flatMap(Stream.runLast),
    Effect.map(Option.match({
      onNone: () => ran(null, false),
      onSome: (last) => ran(last.encodedResult, last.isFailure),
    })),
    Effect.catch((error) => Effect.succeed(ran(failureText(error), true))), // [!code highlight]
    Effect.catchDefect((defect) => Effect.succeed(ran(failureText(defect), true))), // [!code highlight]
  ),
}).pipe(
  Effect.provideService(CurrentTurn, runningTurn(session)),
  Effect.tap(({ failed }) => Effect.andThen(
    Effect.annotateCurrentSpan(OUTCOME_ATTRIBUTE, failed ? "failed" : "succeeded"),
    countTool(known ? Option.some(call.name) : Option.none(), failed),
  )),
  Effect.flatMap(({ draft }) => session.append(draft)), // JournalStorageError still fails the turn!
)
```

Notice where the `Effect.catch` boundary stops:

- **Recoverable tool failures and handler defects return to the model.** Every stock tool in `@xandreed/sdk` declares `failureMode: "return"`, and `callTool` catches typed failures, schema mismatches, *and* unexpected handler defects (`Effect.catchDefect`), storing them as `conversation.tool.result` with `isFailure: true`. Every message obeys three rules from our `write-model-text` discipline:
  - **Say what failed and name the call that fixes it.** When a concurrent edit changes a file mid-read, `fileChanged` answers: `<path> was changed by someone else while it was being edited, so nothing was written. Call readFile and edit it again.` When a human denies permission (ADR 0012), `APPROVAL_REFUSED` answers: `The user did not approve this action, so it was not done. Do not try it again unless the user asks for it.`
  - **Never leak stacks, host paths, or raw `_tag` enums.** Interpolating `${error._tag}` or `Cause.pretty` dumps internal class names and filesystem paths into the prompt. Reasons map through exhaustive `Record<Reason, string>` tables so adding a new failure variant fails TypeScript compilation until someone writes plain English for it.
  - **Clip and frame untrusted echoes.** When repeating back a bad path, skill name, or task output that came from the model or shell, bound it with `clipTo(text, max)` and wrap untrusted payloads in `framed(tag, text)` + `hostNote(...)`:

```ts title="packages/sdk/src/contracts/memory/memory.entity.functions.ts"
export const clippedMarker = (dropped: number): string => `[… ${dropped} characters clipped]`

export const clipTo = (text: string, max: number): string => {
  if (text.length <= max) return text
  const room = max - clippedMarker(text.length).length - 1
  if (room <= 0) return text.slice(0, wholeEnd(text, Math.max(0, max)))
  const end = wholeEnd(text, room) // never splits a UTF-16 surrogate pair
  return `${text.slice(0, end)}\n${clippedMarker(text.length - end)}` // [!code highlight]
}
```

- **Infrastructure and journal faults fail the turn.** Notice `session.append(draft)` sits *outside* `Effect.catch`. If Postgres fails with `JournalStorageError`, if `Memory` fails with `OverBudget`, or if a provider drops a stream mid-answer ([`AnswerCut`](/posts/provider-defect-taxonomy/)), `callTool` and `modelAnswer` do *not* hand the error to the LLM. The model cannot fix a dead database socket, and continuing with an unstored tool result would desynchronize the journal. The turn scope closes cleanly and records `Failed` on `core.session.turn.ended`.

## Pinning every model-facing word in CI

Once you treat model-facing prose as part of your runtime API — both because models key off specific imperatives and because editing a tool description invalidates prompt caches across active deployments — casual rewording in pull requests becomes a regression hazard.

In Efferent, `@xandreed/core` writes zero model-facing text, and every package that does (`sdk`, `evals`, `foundry`, `review`) maintains a mandatory `## Model-facing text` inventory table in its `AGENTS.md`:

```markdown title="packages/sdk/AGENTS.md"
| Pinned text | Source | Pinned by |
|---|---|---|
| The kernel's failed result for a call whose arguments do not read as a JSON object (`IncompleteArguments`, `ArgumentsNotAnObject`) | `src/contracts/turn/tool-call.entity.functions.ts` | exact tests `src/contracts/turn/tool-call.entity.functions.test.ts#a call whose arguments came as text cut before they are whole JSON`; `src/contracts/turn/tool-call.entity.functions.test.ts#a call whose arguments came as whole JSON that is no object` |
| The kernel's refusal (`APPROVAL_REFUSED`) | `src/contracts/approval/approval.entity.ts` | exact tests `src/approvals.test.ts#refused, the tool does not act` |
```

Then `scripts/model-text-pins.test.ts` parses every cited test file with the TypeScript compiler API:

```ts title="scripts/model-text-pins.test.ts"
const exactMatchers = new Set(["toBe", "toEqual", "toStrictEqual", "toMatchSnapshot", "toMatchInlineSnapshot"]) // [!code highlight]

const citationProblem = (
  blocks: ReadonlyArray<{ readonly title: string; readonly exact: boolean }>,
  title: string,
): string | undefined => {
  const named = blocks.filter((block) => block.title.includes(title))
  return named.length === 0 ? "no test is titled with it"
    : named.length > 1 ? `${named.length} tests are titled with it` // [!code highlight]
    : named[0]!.exact ? undefined : "its test holds no exact expect assertion" // [!code highlight]
}
```

`expect(msg).toContain("incomplete")` does not pass the gate. Each cited title must resolve to *exactly one* `test`, `it`, or `describe` block in that file, and its AST (or a file-local helper it calls) must execute an exact matcher (`toBe`, `toEqual`, `toStrictEqual`). Delete the test, rename it away from `AGENTS.md`, share an ambiguous title across two tests, or weaken `toBe` to `toContain`, and CI turns red — verified by negative control tests inside `model-text-pins.test.ts` itself.

## What it costs

Treating error strings and host notes with the rigor of wire protocols carries three real costs:

- **Every wording tweak is a deliberate ceremony.** Fixing an awkward phrasing in `writeFile`'s description or `IncompleteArguments` breaks its exact-match pin test, updates any learn-track lesson that quotes it, and requires an explicit `CHANGELOG.md` note. That friction is the point: you cannot accidentally bust prompt caches in a drive-by refactor.
- **Inventory verification is structural, not a proof of branch coverage.** `model-text-pins.test.ts` proves that every documented row points to a real, uniquely titled test containing an exact assertion. If one test asserts three template branches and someone deletes the second assertion, the AST check still sees an exact matcher — which is why our review checklist mandates one dedicated test per row.
- **Operators debug from spans, not from chat bubbles.** Because `callTool` strips stack traces, absolute host paths, and raw driver codes before handing a failure to the model, you won't find a Node stack trace inside `conversation.tool.result`. Host forensics live on the `tool.call` OTLP span (`efferent.outcome`) and structured Effect logs, leaving the transcript clean for the reader that actually acts on it.
