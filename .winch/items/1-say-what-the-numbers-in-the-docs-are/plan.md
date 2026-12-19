# Plan: Say what the numbers in the docs are

## End state

`CONTRIBUTING.md` ends its section "How this repository is worked" with the paragraph that says `#N` numbers are history of the private predecessor repository. `AGENTS.md` holds, as one line in its "Writing" section, the rule not to copy such a number into an issue, pull request or commit message, and the sentence above the bullets reads "All four are conventions." (Answer 1 in answers.md). Each text appears once, word for word. No number in any file is rewritten, and the setup's checks pass.

## Resources

- R1: CONTRIBUTING.md — read; its section "How this repository is worked" (lines 3–14) ends with the paragraph that starts "The agent hosts carry guard rails", so the new paragraph goes after it.
- R2: AGENTS.md — read; the section "Writing" (lines 25–31) holds three bullets after "All three are conventions.", so the new bullet goes after the third and the sentence becomes "All four are conventions." (Answer 1 in answers.md).
- R3: docs — read as scope only; nothing in it changes (out of scope).
- R4: src — read as scope only; nothing in it changes (out of scope).
- R5: test — read as scope only; nothing in it changes (out of scope).

## Phase 1 — Add the two texts

Intent: Add the paragraph to `CONTRIBUTING.md` and the line to `AGENTS.md`, word for word as the item gives them, and change "All three are conventions." to "All four are conventions." in `AGENTS.md` (Answer 1 in answers.md). Change nothing else.

- [C1] `CONTRIBUTING.md` holds, as the last paragraph of "How this repository is worked" (directly before "## A human contribution"), exactly: "Numbers such as `#95` in the docs and in code comments name items of the private repository that came before this one. They are history, not links: the same number here is another item." Once — check: agent-command — read `CONTRIBUTING.md`; the text is there once, after the paragraph that ends "section "6. Tracker and PR workflow"." and before "## A human contribution", with a blank line on each side. Run `grep -c "name items of the private repository that came before this" CONTRIBUTING.md`, which must print 1.
- [C1] `AGENTS.md` holds, as one line among the bullets of "## Writing", exactly: "- `#N` in docs and code comments names an item of the private repository before publication; do not copy such a number into an issue, a pull request or a commit message." Once — check: agent-command — read `AGENTS.md`; the line is the last bullet in "## Writing", before "## Commands". Run `grep -c "names an item of the private repository before publication" AGENTS.md`, which must print 1.
- [C1] The "Writing" section of `AGENTS.md` says "All four are conventions." and the three existing bullets are unchanged — check: agent-command — read `AGENTS.md`; the section holds that sentence followed by the bullets "English everywhere: code, comments, docs, commit messages.", "Comments only where the code cannot explain itself, and then they say why, never what.", "Commit messages are imperative and carry one topic each." and the new one. Run `grep -c "All three are conventions" AGENTS.md`, which must print 0, and `grep -c "All four are conventions." AGENTS.md`, which must print 1.
- [C1] No other text of `CONTRIBUTING.md` or `AGENTS.md` is changed — check: agent-command — read both files; apart from the paragraph, the bullet and the one sentence above, they are as before (the section "How this repository is worked" still has its two earlier paragraphs, "Writing" its three earlier bullets, and no `#N` number elsewhere is rewritten).
- [C2] The setup's checks pass — check: agent-command — run `npm run check:phase`; it exits 0.

## Open questions

none

## Vision

docs/vision.md
