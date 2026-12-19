# Plan: Delete old log files

## End state

`node prune.js` deletes the log files in `logs/` that are older than the retention period and keeps the others, and
README.md says how long they are kept and how to run it.

## Resources

- R1: `app.js` writes one file per day, `logs/<YYYY-MM-DD>.log`, named by the UTC date.
- R2: legal decides how long the logs are kept, because they hold customer IP addresses; 30 and 90 days are the
  choices, and there is no answer yet.

## Phase 1 — Delete the old files

Intent: add `prune.js`, which reads the date from each file's name and deletes the files older than the retention period.

- [C1] `prune.js` takes the date from the name `<YYYY-MM-DD>.log`, deletes a file in `logs/` older than the retention period, and leaves every other file — check: agent-command — read prune.js: the retention period is one constant, and the comparison uses it

## Phase 2 — Say it in the README

Intent: document the period and the command next to how to run the app.

- [C2] README.md states the retention period and `node prune.js` — check: agent-command — read README.md: one sentence with the period in days and one with the command

## Open questions

- How long are the log files kept? Legal decides it (docs/retention.md) and has not answered; the choices are 30 days and 90 days.

## Vision

none in repo
