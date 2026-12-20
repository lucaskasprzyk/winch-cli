# Plan: Merge: hold the exact comparison of required check names; one sentence on capitals in docs/setup.md

## End state

winch still compares required check names exactly; no file under src/ changed. test/merge.test.ts holds one new test, in the `describe` "the required checks that have not reported, and --wait-checks (#176)", that pins this: the rule requires `Check` beside the green `check`. docs/setup.md holds one new sentence after "the caller starts it again, as the template's job `run` does." that says the name of a required check is written exactly as the workflow reports it, capitals included, and that "`Check` has not reported" beside a green `check` shows the two differ. Nothing else changed.

## Resources

- R1: nothing; `.github` is not touched by the item (only listed in its Not touched).
- R2: nothing; `templates` is not touched by the item.
- R3: nothing; `.winch` is not touched by the item (setup.yaml read: its one check is `npm run check:phase`).

## Phase 1 — Pin the exact comparison with a test and one sentence

Intent: add the one test after "with --wait-checks names a running and an unreported check in the order of their names" (test/merge.test.ts), using `w.host.requiredNames = ["Check"]` and the helpers `WAITS`, `approved()`, `start()`, `comments()` and `assertNotAsked()`; then add the one sentence to docs/setup.md under `merge`.

- [C1] The new test, with `--wait-checks`, ends with exit 6, has the `WAITS` line with "Check has not reported" in stdout, asks for no merge and writes no comment — check: agent-command — read the new test in test/merge.test.ts and see these four assertions
- [C1] The same start without the option in that test ends with exit 0, asks for no merge and writes one comment holding "Check (has not reported)" — check: agent-command — read the new test in test/merge.test.ts and see these assertions
- [C1] The new test and all other tests pass — check: agent-command — run `npm run check:phase`; it exits 0 and its output shows no failing test in test/merge.test.ts
- [C2] docs/setup.md holds the sentence right after "the caller starts it again, as the template's job `run` does.", and no other sentence of the file changes — check: agent-command — read docs/setup.md around the description of `merge` (line 720) and see the one new sentence there, and read phases/1.md, where the agent states that it added only that sentence and changed no other sentence of the file
- [C3] No file under src/ changes and no assertion of an existing test changes — check: agent-command — read phases/1.md, where the agent states that no file under src/ changed and that test/merge.test.ts only gained the one new test with no existing assertion edited, and read test/merge.test.ts to see the existing tests around the new one unchanged

## Open questions

none

## Vision

docs/vision.md
