# Changelog

All notable changes to this project are listed in this file. The project is before 1.0, so a minor version may change commands, the setup format and exit codes.

## [Unreleased]

- The plan skill asks for an end state that starts in plain words, with what changes for the people who use the product. The end state opens the pull request body.

## [0.2.1] - 2026-12-30

- The pull request body now opens with the end state, "To look at" and "Not checked" and ends with a table of each phase's commit, fix attempts and file, instead of a copy of the phase files' checks and conditions.

## [0.2.0] - 2026-12-20

The first public release.

### Added

- A README for a first-time user, CONTRIBUTING.md, SECURITY.md, CODE_OF_CONDUCT.md (Contributor Covenant 2.1) and a security page for users (docs/security.md); the project is licensed under Apache-2.0.
- `winch check` reads the setup file from the default branch, resolves profiles and checks every profile a step would use.
- `winch step` runs one step in a fresh agent process, with hardened git calls, narrow permissions, comment content kept as plain text and each attempt published on the item branch.
- An input directory for each step attempt, and its own tools for each step.
- Steps no longer need a copy of the step skills in a target repository.
- A launch adapter for OpenRouter.
- A tracker contract with a GitHub adapter: comments since a time, the time of a signal, the last description edit.
- A code host contract with native reviews, verdicts, auto-merge on an expected head, comments, state and checks.
- `winch run` carries an item through its steps in a loop, can resume, and ends with one stop; `winch run --until` stops after a chosen step with exit code 5, and on CI each step can run in a separate job.
- Taking an item: the ready signal, required fields and a `requirements.md` written from the description.
- A plan written by one agent and reviewed by another, with a completeness check; a plan is refused when its conditions name a command outside the setup's `checks`, or a `check: human` condition that a command decides.
- The step `phase` writes inside a boundary, runs the setup's checks and commits only on green; a phase counts as done only after a well-formed `status: done`.
- The pull request of an item is opened after the last phase.
- The step `review` with an advisory comment and a binding code review on CI; on CI the reviewer can ask for runs.
- The step `fix` and the review and fix loop; `/winch fix` allows one more round.
- Merging after a binding approve with `merge: auto`, waiting for the required checks first; the setup key `person-merges` lists paths that a person merges, also with `merge: auto`.
- `winch close` closes an item, also a merged one, without waiting for the checks of the merge commit when the merge brought the tested tree.
- The skills `winch-propose` and `winch-item`: a proposal is read by strict lines, an item draft is refused when it does not stand alone, a topic has a home and a choice is a letter plus the person's words.
- A stopped run takes a person's answer from a comment on the item.
- A run refuses to start on CI unless `tracker.allowed` lists who set the run signal.
- A workflow template for a target repository, with the default branch taken from origin.
- A metrics journal for step attempts, kept on the branch `winch-metrics`.
- An execution record with a budget, rounds and fix attempts, counted from the record winch wrote last.
- `winch check` warns when the configuration of Biome does not leave `.winch/` out.

### Changed

- The program file is now `winch.mjs`, so it runs whatever `type` the `package.json` of a target repository has. From v0.1.1: in one commit, put the new file at `.winch/bin/winch.mjs`, put `templates/winch.yml` of the same tag at `.github/workflows/winch.yml`, and remove the old `.winch/bin/winch.js`. A `.winch/bin/package.json` that you added only so that the old file starts can go too.
- `winch --help` fits within 80 columns.
- A description is read as GitHub renders it, and a run stops when it changes after `ready` or after the take.
- An item is not merged when its description changed after the take.
- A topic is refused when its readers and GitHub read it differently.
- A verdict counts only at the start of a paragraph.
- Item folders live outside the owner-reserved paths.
- Internal: the repository foundation, CI (Node 24 alone on pull requests), tests (a shorter test run for a phase) and docs; this repository's own workflow guards, CODEOWNERS, reviewer rules and the approval of its pull requests; the setup of this repository and its own run workflow.

### Fixed

- A run stops cleanly when the GitHub token ends, also in the middle of a station, and a token stop with exit 3 leaves its comment.
- Exit 137 or 143 counts as a failure of the environment.
- A GitHub GET is retried once.
- A run says which step failed when comment ids do not reach origin.
- A person is told when resume did not send the next start.
- With `merge: auto` the workflow template reaches the merge: its job `run` may read the required checks (`actions: read`), and it waits for checks that still run after the approve, for about 40 minutes at most.
- A new pull request no longer stays without its code review when GitHub shows its head late: the run reads it again for up to a minute, and tells a person if it still lags.
- The item branch is put back after the checks when an exception interrupts them.
- A hidden submodule is shown to the review.
- What a run publishes holds no path of the machine it ran on.

## Before 0.2.0

The releases 0.0.1 (2026-12-06), 0.1.0 (2026-12-10) and 0.1.1 (2026-12-13) were private pre-releases, and their history is kept privately and is not published. Their changes are part of `[0.2.0]` above.
