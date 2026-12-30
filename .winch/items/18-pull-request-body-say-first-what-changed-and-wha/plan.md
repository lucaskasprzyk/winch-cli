# Plan: Pull request body: say first what changed and what to look at, not a copy of the logs

## End state

`pullRequestContent()` in `src/pull-request.ts` builds a body whose sections stand in the order `End state`, `To look at`, `Not checked`, `Phases`. `End state` loses the one leading `- ` or `* ` marker of a line. `Phases` opens with the two lines of decision 4 and a `Section.table` with one row per phase (`Phase`, `Commit`, `Fix attempts`, `File`); a missing phase file, or one without `## Checks by winch` or `## Conditions`, keeps its row and gets today's sentence above the table. By the answer A (Answer 1 in answers.md) the body does not carry the text of the phase files: the copied checks and conditions and the lines that introduce them are gone, and the cut shortens `End state`, then the changed files; its third kind, the output of the checks, is gone. The texts of decision 6 say this. The renderer and `src/host/github.ts` do not change.

## Resources

- R1: the body's code (`parts()`, `contentOf()`, `CUT_ORDER`, `pullRequestContent()`); read, phases 1 and 2 change it
- R2: `Section` with `table` and `collapsed`; read, phase 1 uses `table`
- R3: the tests that hold the body today; read, phases 1 and 2 change and add tests here
- R4: the pull request case of `test/publish.test.ts` (lines about "Checks by winch" and "Conditions"); read, it holds the body today
- R5: `src/host/github.ts`; read, not changed
- R6: package.json; read, not changed, it holds `check:phase`
- R7: .github; read, not changed
- R8: templates; read, not changed
- R9: .winch; read, only the item folder is written by winch
- R10: .winch/items; read, only the item folder is written by winch

## Phase 1 — Order, End state marker and the table of Phases

Intent: change what does not depend on the answer: the order of the sections (decision 1), the marker of `End state` (decision 2), the two lines and the table of `Phases` with the sentences for missing text (decision 4). The per-phase sections stay as they are for now, after `Phases`, so the existing tests of the copied text keep holding until phase 2 removes them.

- [C2] A line of `## End state` that starts at column zero with `- ` or `* ` loses that one marker and every other character stays; a test holds a line with a marker and one without — check: agent-command — read the new test in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C1, C2] The `Phases` section starts with the two lines of decision 4 word for word, then a table with the columns `Phase`, `Commit`, `Fix attempts`, `File`, one row per phase in the order of the phases (`1: <title>`, or `1` without a title; the full sha; `0` included); tests hold it for the item of `runWorld()` with two phases, one with a fix attempt and one without, and for a phase without a title — check: agent-command — read the tests in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C2] A phase file that is not on the branch, one without `## Checks by winch`, one without `## Conditions` and one without both each keep their row and give today's sentence, naming the file, as a line above the table; a test holds each of the four cases — check: agent-command — read the tests in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C1] `End state`, `To look at`, `Not checked` and `Phases` come in this order, with the title, the fields and the entries and wording of `To look at` and `Not checked` as before; a test holds the order of the section headings — check: agent-command — read the test in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C6] The phase file lists each existing assertion that this phase changes or removes, with its text before and after and the decision it follows from, and no other existing assertion changes — check: agent-command — read `phases/1.md` of the item folder for the list and compare it with the diff of test/pull-request.test.ts and test/publish.test.ts

## Phase 2 — Take the copied text of the phase files out of the body

Intent: carry out answer A (Answer 1 in answers.md): the body no longer copies `## Checks by winch` or `## Conditions` of the phase files, nor the lines that introduce them; the `File` column says where the text is. The cut takes `End state` first, then the changed files, and no longer has the kind `checks`.

- [C3] In `src/pull-request.ts` no per-phase section, no copied lines of the checks or conditions and no `checks` kind in `CUT_ORDER` are left; a test gives a phase file with a marker line of its own (`- ` or `* `, a unique word) in both `## Checks by winch` and `## Conditions` and holds that none of the marker lines is anywhere in the body — check: agent-command — read the test in test/pull-request.test.ts and the code of `parts()`, `contentOf()` and `CUT_ORDER`, and run `npm run check:phase`, which must pass
- [C4] Tests of "what the cut takes first" hold the kinds of text that are left: `End state` goes before the changed files, a block of several lines loses its second half, a single line over 200 characters is halved, a shorter one dropped, each block cut ends with the line naming where the whole text is, and a body that does not fit when nothing is left to cut throws the same error as today — check: agent-command — read the cut tests in test/pull-request.test.ts and run `npm run check:phase`, which must pass
- [C6] Each existing assertion in test/pull-request.test.ts and test/publish.test.ts that changes or goes away (those about the copied checks, conditions and their introducing lines, and the cut of the checks' output) is listed in `phases/2.md` with its text before and after and the answer it follows from (Answer 1), and no other existing assertion changes — check: agent-command — read `phases/2.md` for the list and compare it with the diff of the two test files

## Phase 3 — Quote the body and change the texts

Intent: show a person the whole rendered body of one two-phase example and make the texts that describe the body say what it holds now (decision 6).

- [C5] `phases/3.md` quotes the whole rendered body of one two-phase example, produced by the code (the test's output or a call of `pullRequestContent()`), from title to the last section — check: agent-command — read `phases/3.md` and compare the quote with the sections the code builds for that example
- [C7] docs/architecture.md ("The body, in this order", "The size of the body"), the row `item pull request` of docs/glossary.md, the entry of `src/pull-request.ts` in AGENTS.md and docs/testing.md where it names the body's parts say: order `End state`, `To look at`, `Not checked`, `Phases`; the table; no copy of the phase files' text; the cut of `End state` then the changed files only — check: agent-command — read each of the four files at those places; none still names per-phase proof sections or the output of the checks as cut text
- [C7] CHANGELOG.md holds one new line under `## [Unreleased]` about the new body — check: agent-command — read the top of CHANGELOG.md
- [C7] The checks pass — check: agent-command — run `npm run check:phase`, which must pass

## Open questions

none

## Vision

docs/vision.md
