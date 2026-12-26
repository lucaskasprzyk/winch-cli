# Plan: Skill trials: run one fixture with `--fixture <name>`

## End state

`node scripts/skill-trial.ts <skill> ... --fixture <name>` runs only the fixture folder of that name; without the option nothing changes. `parseTrialArgs()` returns `fixture` only when given, with the errors `--fixture needs a value` and `--fixture is given twice`. `runTrials()` refuses an unknown name before any agent starts. `parseTopicArgs()` refuses `--fixture` as an unknown option. The usage text and header comment of `scripts/skill-trial.ts` and the command line in `docs/testing.md` name `[--fixture <name>]`, and `docs/testing.md` says in one sentence what it does. Only `scripts/skill-trial.ts`, `scripts/topic-trial.ts`, `docs/testing.md`, `test/skill-trial.test.ts` and `test/topic-trial.test.ts` change; no existing assertion changes.

## Resources

- R1: scripts/skill-trial.ts: read; `USAGE`, `TrialOptions`, `parseTrialArgs()` (with its `value()` helper) and the fixture listing in `runTrials()` are what changes.
- R2: scripts/topic-trial.ts: read; `parseTopicArgs()` and its `--plan` handling are the pattern for decision 4.
- R3: docs/testing.md: read; the "Skill trials" paragraph that starts with the `scripts/skill-trial.ts` command gets the option and one sentence.
- R4: test/skill-trial.test.ts: read; its `runTrials()` cases with the stand-in agent are the pattern for the new cases.
- R5: test/topic-trial.test.ts: read; the `parseTopicArgs` cases near the `--plan` describe are the pattern.
- R6: src: read; nothing changes there.
- R7: package.json: read; nothing changes there.
- R8: .github: read; nothing changes there.
- R9: templates: read; nothing changes there.
- R10: .winch: read; nothing changes there beyond the item folder winch writes.
- R11: .winch/items: read; nothing changes there beyond the item folder winch writes.

## Phase 1 — `--fixture` in scripts/skill-trial.ts, with its tests

Intent: add the option to the parser and to `runTrials()`, update the usage text and header comment, and hold decisions 1 to 3 with new test cases.

- [C1] `parseTrialArgs()` returns `fixture` only when `--fixture` is given, reads it with `value()`, gives `--fixture needs a value` for a missing value or one starting with `-`, `--fixture is given twice` for a repeat, and accepts no `--fixture=<name>` form — check: agent-command — read `scripts/skill-trial.ts` and the new cases in `test/skill-trial.test.ts` that assert these results, including that `parseTrialArgs` without the option returns an object with no `fixture` key.
- [C1] `runTrials()` with `fixture` set runs only the folder of that name (`--runs` as before), so results and summary hold that fixture only; without it the output is unchanged — check: agent-command — new cases with the stand-in agent assert the results map keys and the summary text hold only the named fixture, and one case without the option still has all fixtures; `npm run check:phase` passes.
- [C1] An unknown name throws `--fixture: <skill> has no fixture <name>; it has <names, sorted, joined by ", ">` before any agent starts, compared by exact equality with the folder names (a name like `../x` is refused, never joined into a path), and the "no fixture at all" error still comes first — check: agent-command — new cases assert the exact message and that the stand-in agent recorded no start; read `scripts/skill-trial.ts` to see the comparison precedes any `join` with the name.
- [C3] `USAGE` and the header comment of `scripts/skill-trial.ts` name `[--fixture <name>]` — check: agent-command — read both in `scripts/skill-trial.ts` and quote them in the phase file.
- [C2] No assertion of an existing test changes — check: agent-command — the phase file states that no assertion of an existing case in `test/skill-trial.test.ts` changed, and reading that file shows the new cases as added `it(...)` blocks, the existing ones left as they were.
- [C1] `npm run check:phase` passes — check: agent-command — run `npm run check:phase`; exit 0.

## Phase 2 — refuse `--fixture` in scripts/topic-trial.ts; document it

Intent: make `parseTopicArgs()` refuse the option, and name it in `docs/testing.md` with one sentence.

- [C1] `parseTopicArgs()` checks for `--fixture` before it reads any other option and returns `{ error: "unknown option --fixture" }`, with or without a value and also beside `--plan` — check: agent-command — read `scripts/topic-trial.ts` and the new case in `test/topic-trial.test.ts` that asserts exactly this for `["--fixture"]`, `["--fixture", "a"]` and `["--plan", "a", "--fixture", "b"]` (inside otherwise valid arguments).
- [C3] The command line in `docs/testing.md` (the paragraph starting with the `scripts/skill-trial.ts` command) names `[--fixture <name>]` and one sentence says what it does; the `topic-trial.ts` usage is not changed — check: agent-command — read `docs/testing.md` and quote that paragraph in the phase file.
- [C2] No assertion of an existing test changes — check: agent-command — the phase file states that no assertion of an existing case in `test/topic-trial.test.ts` changed, and reading that file shows the new case as an added `it(...)` block, the existing ones left as they were.
- [C1] `npm run check:phase` passes — check: agent-command — run `npm run check:phase`; exit 0.

## Open questions

none

## Vision

docs/vision.md
