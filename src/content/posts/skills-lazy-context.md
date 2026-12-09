---
title: 'Pay for the index, not the book: progressive skills folded from the journal'
description: 'A skill in Efferent unlocks both instructions and tools through one loadSkill call — and what is unlocked is a pure fold over the conversation journal, with zero side state.'
pubDate: 2026-11-16
tags: [agents, ai, effect]
series:
  name: 'Architecture of an agent kernel'
  order: 3
---

Give an agent forty tool schemas and fifteen thousand tokens of domain procedures on turn one and you pay twice: first on your invoice, and then in tool-selection accuracy.

Most turns in a real session touch three or four baseline tools — reading a file, searching text, answering a question. Yet the standard way teams add new capabilities to an agent is to append another five JSON Schemas to the global toolkit and another eight paragraphs of SOP rules ("when migrating SQL, always check...") to the system prompt. Every simple greeting carries the full tax, and crowding forty overlapping schemas into step one measurably degrades which tool the model picks.

The alternative is progressive disclosure: pay for a one-line table of contents on every turn, and let the model load the chapter — **both its instructions and its tools** — only when the task actually enters that domain.

The trap is *where* you keep the "unlocked" state. Put a `Set<SkillId>` on an in-memory session object and a server restart silently strips the agent's tools mid-conversation while past tool calls referencing them still sit in the prompt. Inject loaded instructions into the system prompt and you rewrite byte `0` of the prompt on every load.

In [Efferent](https://github.com/xandreeddev/efferent) (ADR 0013), a skill stores **zero side state**. Loading a skill is an ordinary `loadSkill` tool call whose result lives in the [conversation journal](/posts/conversation-as-memory/), and which tools exist on step $n$ is a pure fold over that journal.

## One value over tools and skills

A skill is a plain value declared with `defineSkill({ id, summary, instructions, tools })`, and `skills(base, ...list)` binds your base toolkit and every skill into a single `SkillSet` so their names, schemas, and handlers can never drift apart:

```ts title="packages/sdk/src/skills.test.ts"
import { Effect, Layer, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import { defineSkill, skills } from "@xandreed/sdk"

const Convert = Tool.make("convert", {
  description: "Convert a length from one unit to another.",
  parameters: Schema.Struct({
    value: Schema.Number,
    from: Schema.Literals(["km", "mi"]),
    to: Schema.Literals(["km", "mi"]),
  }),
  success: Schema.Number,
  failure: Schema.String,
  failureMode: "return",
})

const units = defineSkill({
  id: "units",
  summary: "Convert a length between kilometres and miles.", // 1 line, <= 200 chars
  instructions: "Convert with the convert tool, never in your head.\nAnswer to one decimal.",
  tools: Toolkit.make(Convert), // [!code highlight]
})

const haiku = defineSkill({
  id: "haiku",
  summary: "Answer in a haiku.",
  instructions: "Answer in three lines of five, seven and five syllables.",
  tools: Toolkit.empty,
})

const skillSet = skills(baseTools, units, haiku) // [!code highlight]
const handlers = Layer.mergeAll(baseLive, unitsLive, skillSet.handlers)
const SYSTEM = `Use a tool when it helps.\n\n${skillSet.catalogue}`
```

At module load, `skills(...)` validates every invariant up front: skill IDs must be lowercase hyphenated words (`<= 64` chars), summaries must be single lines (`<= 200` chars), duplicate skill IDs fail immediately, and no tool name may appear in two places across `base`, `loadSkill`, and the skills (`skillsProblem`).

Look at `skillSet.catalogue`:

```text
You have skills: instructions and tools you are not given until you load them. Before you do something a skill covers, call loadSkill with its name and follow what it returns.
- units: Convert a length between kilometres and miles.
- haiku: Answer in a haiku.
```

Notice what the catalogue does *not* say: it never mentions which skills are currently loaded. Because the catalogue is static, the system prompt never mutates when a skill unlocks.

## Unlocked tools are a pure fold over `loadSkill` results

We originally considered defining a dedicated `plugin.skills.loaded` journal event. ADR 0013 rejected it: a second record could disagree with the tool result, and the `loadSkill` tool result *already* records what happened.

`LoadSkill` is annotated `.annotate(SentWhole, true)` so [result pointers](/posts/context-management/) never clip a skill's instructions. When the model calls `loadSkill({ skill: "units" })`, `callTool` stores `{ skill: "units", instructions: "..." }` as an ordinary `conversation.tool.result`. From that moment on, `loadedOf` and `skillSet.offered` derive the active toolkit purely from the journal:

```ts title="packages/sdk/src/contracts/skill/skill.entity.functions.ts"
export const loadedOf = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<SkillId> =>
  Array.from(new Set(journal.flatMap((event) => {
    const message = event.message
    if (message === undefined || message._tag !== "ToolResult" || message.name !== LOAD_SKILL || message.isFailure) {
      return []
    }
    return Option.match(loaded(message.result), {
      onNone: () => [],
      onSome: (result) => [result.skill], // [!code highlight]
    })
  })))

export const rankOf =
  (skills: ReadonlyArray<Skill>, loadedSkills: ReadonlyArray<SkillId>) =>
  (tool: string): Option.Option<number> => {
    const owner = skills.find((skill) => Object.hasOwn(skill.tools.tools, tool))
    if (owner === undefined) return Option.some(0) // base tools + loadSkill come first
    const at = loadedSkills.indexOf(owner.id)
    return at === -1 ? Option.none() : Option.some(at + 1) // [!code highlight]
  }
```

Inside [your host's loop](/posts/agent-loop-anatomy/), each step computes the offered toolkit from `session.journal` and passes the *exact same* toolkit to both `streamText` and `callTool`:

```ts title="packages/sdk/src/skills.test.ts"
for (let step = 1; step <= 5; step++) {
  const toolkit = yield* skillSet.offered(yield* session.journal) // [!code highlight]
  const prompt = Prompt.make([{ role: "system", content: SYSTEM }, ...(yield* memory.context(session))])
  const answer = yield* modelAnswer(
    model.streamText({ prompt, toolkit, disableToolCallResolution: true, toolCallValidation: "deferred" }),
    session,
  )
  if (answer.toolCalls.length === 0) return answer.text
  for (const call of answer.toolCalls) yield* callTool(toolkit, call, session)
}
```

Watch what falls out for free:

- **Self-healing refusals on premature calls.** If the model guesses `convert` before loading `units` — or calls `loadSkill({ skill: "units" })` and `convert` in the *same* assistant response — `toolkit` for that step does not yet hold `convert`, so `callTool` rejects it as an unknown tool and stores the failure. If the model typos a skill name in `loadSkill`, `noSkillNamed` clips the bad name safely and replies: `No skill is named "unitz". The skills are: units, haiku.`
- **Zero-effort persistence and branching.** Kill the worker, reload the browser, or cut a branch at turn 4 with `Sessions.fork`: `loadedOf` folds the journal and offers the exact tools unlocked up to that turn, in the exact order they were first loaded (`rankOf`), so existing tool definitions never shuffle position.
- **Compaction resilience without re-injecting full manuals.** When `summaryMemory` eventually folds turn 2 away, `loadedOf(journal)` still sees `units` in the full journal (so `convert` stays unlocked and never disappears mid-session), while `instructionsIn(context)` notices the instructions were compacted out. Wrapping memory with `skillSet.withReloadNote(memory)` appends a single tail `hostNote` naming `units` and reminding the model it can call `loadSkill` again if it needs to re-read the rules:

```ts title="packages/sdk/src/plugins/skills/skills.adapter.ts"
export const LoadSkill = Tool.make(LOAD_SKILL, {
  description:
    "Load a skill: returns the skill's instructions, and from your next step its tools are yours to call. " +
    "Load a skill before you do what it covers. Loading one again returns its instructions again.",
  parameters: Schema.Struct({ skill: Schema.String.annotate({ description: "The skill's name." }) }),
  success: LoadedSkill,
  failure: Schema.String,
  failureMode: "return",
}).annotate(SentWhole, true) // [!code highlight]

// Inside skills(base, ...list):
withReloadNote: (below) =>
  Layer.effect(Memory, Effect.map(Memory, (memory) => Memory.of({
    context: Effect.fnUntraced(function* (session) {
      const context = yield* memory.context(session)
      const held = instructionsIn(context)
      const gone = loadedOf(yield* session.journal).filter((id) => known(id) && !held.includes(id)) // [!code highlight]
      return gone.length === 0 ? context : [...context, { role: "user" as const, content: reloadNote(gone) }]
    }),
  }))).pipe(Layer.provide(below))
```

- **Full compile-time dependency checking (`OwnSkills`).** Even though `convert` is hidden on step 1, `Offered<Tools>` preserves the static union of every tool in `SkillTools<Base, Skills>`. Forget to provide a service that `Convert` declares in `dependencies` — or widen a skill to an erased `Skill` type (`OwnSkills`) — and your program refuses to compile before step 1 ever runs.

## What it costs

Progressive disclosure trades three explicit costs against the permanent token tax of a monolithic toolkit:

- **One prompt-cache miss each time a tool-bearing skill first unlocks.** Anthropic and OpenAI place tool definitions at the very start of the cached prompt prefix (`[tools, system, messages]`). Adding `convert` to `offered(journal)` after `loadSkill` mutates the tool prefix once, causing a single cache miss on the step immediately following the load (every subsequent step hits the new prefix, and `rankOf` appends newly unlocked tools after existing ones). Instructions-only skills (`tools: Toolkit.empty`, like `haiku`) add zero tools and cause **zero** cache misses.
- **One extra round-trip on first use.** Unlocking a domain costs one `loadSkill` step before the model can invoke the domain's tools. Put tools the agent uses on 80% of turns in `base`; put specialized workflows in skills.
- **Skills only grow within a session, and dependencies wire up front.** Nothing unloads a skill inside one conversation (removing a tool schema mid-session would bust the prompt cache again and orphan earlier tool-call parts in history), and every skill's Effect `Layer` dependencies must be provided when the program starts, whether or not a given conversation ever loads it.
