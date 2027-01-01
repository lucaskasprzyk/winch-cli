# Plan: Plan skill: start the end state in plain words, with what changes for the people who use the product

## End state

People who read a pull request of winch now see, first, a sentence or two in plain words about what the item changes for the people who use the product, because the plan skill asks for that.

The template in `skills/winch-plan/SKILL.md` has two placeholder lines under `## End state` (plain-words paragraph, then the technical end state), separated by a blank line. The list of rules below the template starts with the new entry about `## End state`. CHANGELOG.md has the new line under `[Unreleased]`. Only those two files change: no file under `src/`, `test/`, `scripts/`, `package.json`, `.github/`, `templates/` or `.winch/` (besides the item folder), and no existing test is changed.

## Resources

- R1: the template and the list of rules of `skills/winch-plan/SKILL.md` that the phase edits
- R2: `parts()` explains why the first paragraph is one line; nothing is changed there
- R3: nothing
- R4: nothing
- R5: nothing
- R6: the `check:phase` script, which the phase runs
- R7: nothing
- R8: nothing
- R9: nothing
- R10: nothing

## Phase 1 — Ask for the plain-words end state and note it in the changelog

Intent: change the template and the first rule of `skills/winch-plan/SKILL.md` as the decisions of the item give them, and add the changelog line.

- [C1] In `skills/winch-plan/SKILL.md`, under `## End state` in the template, stand exactly two lines, with a blank line between them: `<one or two sentences in plain words: what changes for the people who use the product, or that nothing changes for them>` and then `<what is true when the item is done, in a few sentences>` — check: agent-command — read the file; the template's `## End state` section holds those two lines and the old single placeholder line is gone
- [C2] The list of rules below the template starts with this entry, word for word (line breaks may differ): "`## End state` opens the body of the item's pull request, where a person who may not know the code reads it first. Its first paragraph, one line of one or two sentences, says in plain words what changes for the people who use the product. It names no function, file or test; a command, an option or a text those people type or see may stand there. When nothing changes for them (a refactoring, tests, internal documentation), say exactly that and invent no benefit. The technical end state follows in a paragraph of its own, as complete as it would be without the first." — check: agent-command — read the file; the first bullet after the closing code fence of the template is that entry, and the former first rule ("One line per resource…") follows it
- [C3] CHANGELOG.md has, under `## [Unreleased]` and above `## [0.2.1]`, the line `- The plan skill asks for an end state that starts in plain words, with what changes for the people who use the product. The end state opens the pull request body.` — check: agent-command — read CHANGELOG.md; the line is there, once, in that place
- [C4] The checks pass and no existing test is changed — check: agent-command — run `npm run check:phase`; it exits 0; the agent states in the phase file that it edited no file under `test/`
- Only `skills/winch-plan/SKILL.md` and `CHANGELOG.md` are changed, apart from the item folder — check: agent-command — the agent lists in the phase file every file it edited; the list holds those two files only

## Open questions

none

## Vision

docs/vision.md
