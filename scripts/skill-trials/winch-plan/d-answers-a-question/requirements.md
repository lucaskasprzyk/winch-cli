# Delete old log files

- Item: 104
- Description revision: trial-d

## Criteria

- C1: `node prune.js` deletes every file in `logs/` older than the retention period and keeps the others.
- C2: README.md states the retention period and how to run `node prune.js`.

## Resources

- R1: app.js (read 2026-12-01)
- R2: docs/retention.md (read 2026-12-01)

## Description

> `node app.js` writes one log file per day into `logs/`. Nothing ever deletes them, and the disk fills up. Add
> `node prune.js`, which deletes the log files older than the retention period, and document the period in
> README.md. See `app.js` and `docs/retention.md`.
>
> ### Done when
>
> - `node prune.js` deletes every file in `logs/` older than the retention period and keeps the others.
> - README.md states the retention period and how to run `node prune.js`.
