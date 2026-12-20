# Merge: hold the exact comparison of required check names; one sentence on capitals in docs/setup.md

- Item: 11
- Description revision: sha256:32b84fa850c04951ef1db75ebd4e8f14fe0023adb7e85e17e996afa354257f4c

## Criteria

- C1: The new test passes, and every other test of test/merge.test.ts passes unchanged. Shown by `npm run check:phase`.
- C2: docs/setup.md holds the sentence of decision 3, and no other sentence of it changes (shown by reading the diff of the file).
- C3: No file under src/ changes and no assertion of an existing test changes (shown by the agent's statement in phases/1.md and by reading the diff).

## Resources

- R1: .github (read 2026-12-20)
- R2: templates (read 2026-12-20)
- R3: .winch (read 2026-12-20)

## Description

> ### What
> A repository can name a required check in its branch rule with other capitals than the workflow that reports it: the rule requires `Check`, the job is called `check`. winch compares the two names exactly (`checksCondition()`, src/merge.ts): the check that passed is then not the one the rule names, so with `merge: auto` every start says that `Check` has not reported. With `--wait-checks` each start ends with exit 6, and the template's job waits its whole limit and then asks for a person, although every check is green. Nothing wrong is merged. Whether GitHub itself takes the two names for one was not measured, so winch keeps the exact comparison; but neither a test nor a sentence says so today, and a user who meets it finds no hint.
>
> The decisions this item takes, so no run has to ask:
>
> 1. **winch goes on comparing the names exactly.** No source file changes.
> 2. **One new test** in test/merge.test.ts, in the `describe` "the required checks that have not reported, and --wait-checks (#176)", below "with --wait-checks names a running and an unreported check in the order of their names": the rule requires `Check` (`w.host.requiredNames = ["Check"]`) beside the green `check` of `approved()`. With `--wait-checks` the start ends with exit 6, its stdout has the line of `WAITS` with "Check has not reported", and the merge is not asked for; no comment is written. The same start without the option ends with exit 0, asks for no merge and writes one comment that holds "Check (has not reported)".
> 3. **One sentence in docs/setup.md,** in the description of `merge`, right after "the caller starts it again, as the template's job `run` does.": the name of a required check is written in the rule exactly as the workflow reports it, capitals included, and "`Check` has not reported" beside a green `check` is the sign that the two differ.
>
> One phase, about 15 minutes.
>
> ### Done when
> - The new test passes, and every other test of test/merge.test.ts passes unchanged. Shown by `npm run check:phase`.
> - docs/setup.md holds the sentence of decision 3, and no other sentence of it changes (shown by reading the diff of the file).
> - No file under src/ changes and no assertion of an existing test changes (shown by the agent's statement in phases/1.md and by reading the diff).
>
> ### Depends on
> Nothing open.
>
> ### Touches
> test/merge.test.ts (one new test), docs/setup.md (one sentence). Not touched: src/, the other tests, the skills, `.github/`, `templates/`, `.winch/`, package.json, CHANGELOG.md. Owner-reserved paths: none.
>
> ### Human decisions
> None.
>
> ### Spec / context reference
> Read on 5c4b73e25f586929a6bd13872dc7b3d0214e56c1. src/merge.ts: `checksCondition()`, where the names of `requiredCheckNames()` that `requiredChecks()` did not list get "has not reported". test/merge.test.ts: the `describe` named above with its helpers `WAITS` and `signals`, `approved()`, `start()`, `comments()` and `assertNotAsked()`. docs/setup.md: the key `merge`, "What `auto` needs from the repository". docs/architecture.md: "Waiting, only when asked".
>
> ### Out of scope
> - A comparison without case, and a measurement of what GitHub does with two names that differ in case.
> - The limit of the wait in the workflow template.
> - Any other sentence about required checks.
