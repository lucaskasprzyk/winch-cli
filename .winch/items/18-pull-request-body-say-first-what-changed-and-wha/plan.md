# Plan: Pull request body: say first what changed and what to look at, not a copy of the logs

## End state

`pullRequestContent()` in `src/pull-request.ts` builds a body whose sections stand in the order `End state`, `To look at`, `Not checked`, `Phases`. `End state` loses the one leading `- ` or `* ` marker of a line. `Phases` opens with the two lines of decision 4 and a `Section.table` with one row per phase (`Phase`, `Commit`, `Fix attempts`, `File`); a missing phase file, or one without `## Checks by winch` or `## Conditions`, keeps its row and gets today's sentence above the table. Whether the body still carries the text of the phase files (A: no; B: yes, folded) is a person's decision, asked below; phase 2 is written once it is answered. The renderer and `src/host/github.ts` do not change.

## Resources

- R1: the body's code (`parts()`, `contentOf()`, `CUT_ORDER`, `pullRequestContent()`); read, phase 1 changes it
- R2: `Section` with `table` and `collapsed`; read, phase 1 uses `table`
- R3: the tests that hold the body today; read, phase 1 changes and adds tests here
- R4: the pull request case of `test/publish.test.ts` (lines about "Checks by winch" and "Conditions", about 2630 and 2908); read, it holds the body today
- R5: `src/host/github.ts`; read, not changed
- R6: package.json; read, not changed, it holds `check:phase`
- R7: .github; read, not changed
- R8: templates; read, not changed
- R9: .winch; read, only the item folder is written by winch
- R10: .winch/items; read, only the item folder is written by winch

## Phase 1 — Order, End state marker and the table of Phases

Intent: change what the answer does not touch: the order of the sections (decision 1), the marker of `End state` (decision 2), the two lines and the table of `Phases` with the sentences for missing text (decision 4). The per-phase sections stay as they are for now, after `Phases`, so the existing tests of the copied text keep holding until the answer says what becomes of them.

- [C2] A line of `## End state` that starts at column zero with `- ` or `* ` loses that one marker and every other character stays; a test holds a line with a marker and one without — check: agent-command — read the new test in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C1, C2] The `Phases` section starts with the two lines of decision 4 word for word, then a table with the columns `Phase`, `Commit`, `Fix attempts`, `File`, one row per phase in the order of the phases (`1: <title>`, or `1` without a title; the full sha; `0` included); tests hold it for the item of `runWorld()` with two phases, one with a fix attempt and one without, and for a phase without a title — check: agent-command — read the tests in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C2] A phase file that is not on the branch, one without `## Checks by winch`, one without `## Conditions` and one without both each keep their row and give today's sentence, naming the file, as a line above the table; a test holds each of the four cases — check: agent-command — read the tests in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C1] `End state`, `To look at`, `Not checked` and `Phases` come in this order, with the title, the fields and the entries and wording of `To look at` and `Not checked` as before; a test holds the order of the section headings — check: agent-command — read the test in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C6] The phase file lists each existing assertion that this phase changes or removes, with its text before and after and the decision it follows from, and no other existing assertion changes — check: agent-command — read `phases/1.md` of the item folder for the list and compare it with the diff of test/pull-request.test.ts and test/publish.test.ts

## Open questions

- Does the body still carry the text of the phase files? A: no. The body holds the four sections; the copied checks and conditions and the lines that introduce them go, the `File` column says where the text is, the cut shortens `End state`, then the changed files, and its third kind (the output of the checks) goes away; existing assertions about the copied lines are removed. B: yes, folded. After `Phases` comes one folded section per phase (`collapsed: true`, heading `Phase <n>: the text of its file`) with the lines of checks and conditions the body has today, the sentences for missing text stand only above the table, and the cut stays as it is. The criteria C3, C4, C5, the rest of C6 and C7 (the texts of decision 6, the marker-line tests, the cut cases, the quoted body) depend on it; a phase 2 to carry them out is planned once a person answers.

## Vision

docs/vision.md
