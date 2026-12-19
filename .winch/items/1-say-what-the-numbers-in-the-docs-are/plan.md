# Plan: Say what the numbers in the docs are

## End state

`CONTRIBUTING.md` ends its section "How this repository is worked" with the paragraph that says `#N` numbers are history of the private predecessor repository. `AGENTS.md` holds, as one line in its "Writing" section, the rule not to copy such a number into an issue, pull request or commit message. Each text appears once, word for word. No other file or number changes, and the setup's checks pass.

## Resources

- R1: CONTRIBUTING.md — read; its section "How this repository is worked" (lines 3–14) ends with the paragraph that starts "The agent hosts carry guard rails", so the new paragraph goes after it.
- R2: AGENTS.md — read; the section "Writing" (lines 25–31) holds three bullets after "All three are conventions.", so the new bullet goes after the third.
- R3: docs — read as scope only; nothing in it changes (out of scope).
- R4: src — read as scope only; nothing in it changes (out of scope).
- R5: test — read as scope only; nothing in it changes (out of scope).

## Phase 1 — Add the two texts

Intent: Add the paragraph to `CONTRIBUTING.md` and the line to `AGENTS.md`, word for word as the item gives them, and change nothing else.

- [C1] `CONTRIBUTING.md` holds, as the last paragraph of "How this repository is worked" (directly before "## A human contribution"), exactly: "Numbers such as `#95` in the docs and in code comments name items of the private repository that came before this one. They are history, not links: the same number here is another item." Once — check: agent-command — read `CONTRIBUTING.md`; the text is there once, after the paragraph that ends "section "6. Tracker and PR workflow"." and before "## A human contribution". Run `grep -c "name items of the private repository that came before this" CONTRIBUTING.md`, which must print 1.
- [C1] `AGENTS.md` holds, as one line among the bullets of "## Writing", exactly: "- `#N` in docs and code comments names an item of the private repository before publication; do not copy such a number into an issue, a pull request or a commit message." Once — check: agent-command — read `AGENTS.md`; the line is in "## Writing" before "## Commands". Run `grep -c "names an item of the private repository before publication" AGENTS.md`, which must print 1.
- [C1] Nothing else changed — check: agent-command — run `git diff --stat` against the commit before the phase; only `CONTRIBUTING.md` and `AGENTS.md` appear, and the diff only adds lines (the paragraph with its blank line, and the one bullet).
- [C2] The setup's checks pass — check: agent-command — run `npm run check:phase`; it exits 0.

## Open questions

- AGENTS.md "Writing" says "All three are conventions." Adding a fourth bullet makes that sentence wrong, but the item says nothing else changes. Choices: (a) leave the sentence as it is, with the count stale; (b) change it to "All four are conventions." as one extra edit. A person decides.

## Vision

docs/vision.md
