# Contributing

## How this repository is worked

Most commits here come from winch's own pipeline. A work item is a GitHub issue; the label `winch:ready` marks its
description as accepted, the label `winch:run` (set by a login of `tracker.allowed` in `.winch/setup.yaml`) starts a
run, and `winch:needs-human` is put on the item when a run stops for a person. The run's author app writes the
commits and opens the pull request, and the reviewer app reviews it. The rest of the commits come from the
[owner](docs/glossary.md)'s agent sessions, led by the [leading session](docs/glossary.md).

The agent hosts carry guard rails: `.claude/settings.json` for Claude and `.codex/hooks.json` for Codex. The
owner-reserved paths, which only the owner changes and merges, are listed once in `OWNER_RESERVED` of
`.github/workflows/review-guard.ts`. `.winch/setup.yaml` sets `merge: manual`: every change gets a separate review,
and then the leading session merges exactly the reviewed head commit. Neither winch nor GitHub's auto-merge merges;
a change that touches a path of `person-merges` is merged by the owner.
Details are in [AGENTS.md](AGENTS.md), section "6. Tracker and PR workflow".

Numbers such as `#95` in the docs and in code comments name items of the private repository that came before this
one. They are history, not links: the same number here is another item.

## A human contribution

1. Fork the repository and work on a branch.
2. Run `scripts/setup`. It stands the environment up (`npm ci`) and ends in verify (`npm run check`).
3. Make one change per pull request and run `npm run check` before you push.
4. Open the pull request with the repository's template and answer every section.
5. The [owner](docs/glossary.md) reviews and merges it. A pull request that changes an owner-reserved path or the
   package version is merged only by the owner.

## Proposing a change

1. Start from a work item: What, Done when, a spec or context reference, Out of scope.
2. Work on a branch; keep one work item per pull request.
3. Open the pull request with the repository's template and answer every section.

## Local setup

Run `scripts/setup`. It stands the environment up (`npm ci`) and ends in verify (`npm run check`).

## Before you open a pull request

Run the verify command (`npm run check`) listed in [AGENTS.md](AGENTS.md), section "Commands", and put the command and its result in the
pull request's "How verified" section. List any check you could not run.

## Review and merge

The merge rule is in [AGENTS.md](AGENTS.md), section "6. Tracker and PR workflow": the leading session
squash-merges exactly the separately reviewed head commit of a regular item pull request, once `check` is green and the
reviewer app has approved that commit; a pull request that changes an
owner-reserved path (listed in `OWNER_RESERVED`, `.github/workflows/review-guard.ts`), the package version or a release
is merged by the owner, and `review.yml` approves it only when it is the owner's own and the owner asked for that
explicitly. `review.yml` approves only a pull request that targets the default branch.
