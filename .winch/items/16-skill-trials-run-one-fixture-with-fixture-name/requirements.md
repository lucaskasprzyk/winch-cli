# Skill trials: run one fixture with `--fixture <name>`

- Item: 16
- Description revision: sha256:029b7f9e570e76b97a47d91518957a23f8d9cfa5fc53862d53c5ca329412f5ba

## Criteria

- C1: New cases in `test/skill-trial.test.ts` hold decisions 1 to 3 with the stand-in agent: only the named fixture is in the results and the summary, and an unknown name is refused with no agent started. A new case in `test/topic-trial.test.ts` holds decision 4. `npm run check:phase` passes.
- C2: No assertion of an existing test changes (stated in the phase file, read in the diff).
- C3: The three texts of decision 5 name the option (read in the files).

## Resources

- R1: scripts/skill-trial.ts (read 2026-12-26)
- R2: scripts/topic-trial.ts (read 2026-12-26)
- R3: docs/testing.md (read 2026-12-26)
- R4: test/skill-trial.test.ts (read 2026-12-26)
- R5: test/topic-trial.test.ts (read 2026-12-26)
- R6: src (read 2026-12-26)
- R7: package.json (read 2026-12-26)
- R8: .github (read 2026-12-26)
- R9: templates (read 2026-12-26)
- R10: .winch (read 2026-12-26)
- R11: .winch/items (read 2026-12-26)

## Description

> ### What
> `scripts/skill-trial.ts` runs every fixture of a skill (`runTrials()`). Each run is a call to a real model, so trying one of the six `winch-plan` fixtures again costs six runs. Add an option that runs one fixture. Decisions, so that no run has to ask:
> 1. `--fixture <name>` runs only the folder of that name; `--runs` counts as before. Without the option nothing changes, the output included; with it the output has the same shape and holds that one fixture.
> 2. `parseTrialArgs()` returns the key `fixture` only when the option is given, so no existing assertion changes. Its value is read by the existing `value()` helper, so a missing value or one that starts with `-` gives `--fixture needs a value`; the option twice gives `--fixture is given twice`. Both come back as `{ error }`, like the other options. There is no `--fixture=<name>` form.
> 3. For an unknown name `runTrials()` throws `--fixture: <skill> has no fixture <name>; it has <names, sorted, joined by ", ">` before any agent starts. The name must equal a folder name exactly; it is never joined into a path before that check. The check for a skill with no fixture at all stays as it is and comes first.
> 4. `scripts/topic-trial.ts` reads its options through `parseTrialArgs()` but does not get this one: `parseTopicArgs()` checks for it before it reads any other option and returns `{ error: "unknown option --fixture" }`, with or without a value and also beside `--plan`.
> 5. The usage text and the header comment of `scripts/skill-trial.ts` and the command line in `docs/testing.md` name `[--fixture <name>]`, and `docs/testing.md` says in one sentence what it does.
> ### Done when
> - New cases in `test/skill-trial.test.ts` hold decisions 1 to 3 with the stand-in agent: only the named fixture is in the results and the summary, and an unknown name is refused with no agent started. A new case in `test/topic-trial.test.ts` holds decision 4. `npm run check:phase` passes.
> - No assertion of an existing test changes (stated in the phase file, read in the diff).
> - The three texts of decision 5 name the option (read in the files).
> ### Spec / context reference
> `scripts/skill-trial.ts`: `USAGE`, `TrialOptions`, `parseTrialArgs()`, `runTrials()`. `scripts/topic-trial.ts`: `parseTopicArgs()`, whose `--plan` is the pattern to follow. `docs/testing.md`: the paragraph that starts with the `scripts/skill-trial.ts` command.
> ### Out of scope
> New or changed fixtures, several names in one call, the skills, `src/`, `package.json`, `.github/`, `templates/`, `.winch/` (except the item folder that winch itself writes under `.winch/items/`).
> ### Human decisions
> None.
