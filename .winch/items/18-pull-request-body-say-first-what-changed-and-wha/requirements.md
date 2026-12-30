# Pull request body: say first what changed and what to look at, not a copy of the logs

- Item: 18
- Description revision: sha256:773b2aeb98db36d47c3db769d5f457ee08c615a2f72c965e18c18ac888566c90

## Criteria

- C1: For the item of `runWorld()` with two phases, a test holds the order of the sections, the two lines and the table of decision 4, with a phase that had a fix attempt and one that had none.
- C2: Tests hold decision 2 for a line with and without a marker, and decision 4 for a phase without a title, a missing file, each missing section alone and both together.
- C3: Tests hold the answer to the open question with a marker line of its own in both sections of each phase file: under A none of them is in the body, under B each stands inside the folded section of its phase and nowhere else.
- C4: The cases of "what the cut takes first" hold for the kinds of text the answer leaves, and a body that still does not fit when nothing is left to cut throws as today.
- C5: The phase file quotes the whole rendered body of one two-phase example, so that a person can read it.
- C6: Each existing assertion that changes or goes away is listed in the phase file with its text before and after and the decision or answer it follows from. No other existing assertion changes.
- C7: The texts of decision 6 are changed (read in the files). `npm run check:phase` passes.

## Resources

- R1: src/pull-request.ts (read 2026-12-30)
- R2: src/content/model.ts (read 2026-12-30)
- R3: test/pull-request.test.ts (read 2026-12-30)
- R4: test/publish.test.ts (read 2026-12-30)
- R5: src/host/github.ts (read 2026-12-30)
- R6: package.json (read 2026-12-30)
- R7: .github (read 2026-12-30)
- R8: templates (read 2026-12-30)
- R9: .winch (read 2026-12-30)
- R10: .winch/items (read 2026-12-30)

## Description

> ### What
> The body winch gives an item's pull request (`pullRequestContent()` in `src/pull-request.ts`) is hard for a person to read. It copies two sections of every phase file line by line: winch's checks with the last lines of their output, and the agent's conditions with its code quotes. The renderer shows every string as plain text, so tables and code fences come out as list entries full of `|` and `~~~`. In #17 this is 166 of 187 lines, and it stands above "To look at", the part a person needs. The squash merge then made the whole body the message of commit 763a344 (307 lines). The same text is already in the item folder, on the branch and after the merge on the default branch.
>
> Decisions already made; the only question to ask is the one under Human decisions, during planning:
> 1. Order of the sections: `End state`, `To look at`, `Not checked`, `Phases`. The title, the fields above them and the closing link the tracker adds stay as they are.
> 2. `End state`: a line that starts at column zero with `- ` or `* ` loses that one marker, since the renderer writes its own. Every other character stays.
> 3. `To look at` and `Not checked` keep their entries, wording and order, the sentence for an empty section included.
> 4. One section `Phases` replaces the section of each phase. It starts with these two lines:
>    - `winch ran the setup's checks after each phase and committed the phase only with every check green.`
>    - `See the listed files for the output of the checks and for how the agent shows each condition; winch does not check the agent's text.`
>
>    Then a table (`Section.table`) with one row for each phase, in the order of the phases, and the columns `Phase` (`1: <title>`, or `1` without a title), `Commit` (the full sha), `Fix attempts` (`fixAttempts`, `0` included) and `File` (the path). A phase file that is not on the branch, or has no `## Checks by winch` or no `## Conditions`, keeps its row and gets the sentence the body has for it today, which names the file, as a further line above the table.
> 5. The renderer does not change: every string stays plain text (docs/architecture.md, "What a line of an agent's text can do in the body").
> 6. The texts that describe the body say what it holds now: docs/architecture.md ("The body, in this order", "The size of the body"), the row `item pull request` of docs/glossary.md, the entry of `src/pull-request.ts` in AGENTS.md, and docs/testing.md where it names the body's parts. One line under `[Unreleased]` in CHANGELOG.md.
> ### Human decisions
> One, open on purpose. The plan asks it under `## Open questions` and does not choose:
>
> **Does the body still carry the text of the phase files?**
> - **A: no.** The body holds the four sections above; the copied checks and conditions and the lines that introduce them are gone, and the `File` column says where the text is. The cut shortens `End state`, then the changed files, as today; its third kind, the output of the checks, goes away. Existing assertions about the copied lines are removed with them.
> - **B: yes, folded.** After `Phases` comes one folded section for each phase (`collapsed: true`, heading `Phase <n>: the text of its file`) with the lines of checks and conditions the body has today; the sentences for missing text stand only above the table. The cut stays as it is. A reader sees four short sections; the commit message of a squash merge stays as long as today.
> ### Done when
> - For the item of `runWorld()` with two phases, a test holds the order of the sections, the two lines and the table of decision 4, with a phase that had a fix attempt and one that had none.
> - Tests hold decision 2 for a line with and without a marker, and decision 4 for a phase without a title, a missing file, each missing section alone and both together.
> - Tests hold the answer to the open question with a marker line of its own in both sections of each phase file: under A none of them is in the body, under B each stands inside the folded section of its phase and nowhere else.
> - The cases of "what the cut takes first" hold for the kinds of text the answer leaves, and a body that still does not fit when nothing is left to cut throws as today.
> - The phase file quotes the whole rendered body of one two-phase example, so that a person can read it.
> - Each existing assertion that changes or goes away is listed in the phase file with its text before and after and the decision or answer it follows from. No other existing assertion changes.
> - The texts of decision 6 are changed (read in the files). `npm run check:phase` passes.
> ### Spec / context reference
> `src/pull-request.ts`: `parts()`, `contentOf()`, `CUT_ORDER`, `pullRequestContent()`. `src/content/model.ts`: `Section` with `table` and `collapsed`. `test/pull-request.test.ts` and the pull request case of `test/publish.test.ts`, the tests that hold the body today. docs/architecture.md, from "The body, in this order" to the end of "The size of the body".
> ### Out of scope
> The renderer and `src/host/github.ts`; the metrics and state comments; the text of the merge commit winch writes when it merges (#176); the plan skill and how the agent words `## End state`; bodies of pull requests that are already open; `package.json`, `.github/`, `templates/`, `.winch/` (except the item folder that winch itself writes under `.winch/items/`).
