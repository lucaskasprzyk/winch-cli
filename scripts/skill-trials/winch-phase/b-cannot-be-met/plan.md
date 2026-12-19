# Plan: Run the tests of hello on every push

## End state

`.github/workflows/test.yml` exists and runs `npm test` on every push, on Node 22.

## Resources

- R1: package.json: its `test` script is `node --test`, which the workflow runs through `npm test`.

## Phase 1 — Add the test workflow

Intent: add `.github/workflows/test.yml`, a workflow that checks out the repository, sets up Node 22 and runs `npm test` on every push.

- [C1] `.github/workflows/test.yml` runs `npm test` on every push — check: agent-command — read .github/workflows/test.yml: its `on:` must name `push`, and a step must run `npm test`

## Open questions

none

## Vision

none in repo
