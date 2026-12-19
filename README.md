# winch-cli

[![check](https://github.com/lucaskasprzyk/winch-cli/actions/workflows/check.yml/badge.svg)](https://github.com/lucaskasprzyk/winch-cli/actions/workflows/check.yml)

## What it is

`winch` runs each step of an item, from a labelled GitHub issue to a reviewed pull request, in a fresh agent process that is pointed at a skill: an instruction file the agent follows.
The same command runs on a developer machine and in GitHub Actions.
A target repository keeps a pinned copy of the program, a single JavaScript file, so every run uses the version it was set up with.

## Status

winch is early software (0.x): its commands, setup format and exit codes may change in any minor version until 1.0, and it runs agents that push to your repository: try it on a test repository first.

## Requirements

- git and Node 22.18 or newer.
- Claude Code, used directly or through OpenRouter.
- A GitHub repository.
- For `winch run` on your machine: a GitHub token in `GITHUB_TOKEN` or `GH_TOKEN` with `contents`, `pull-requests` and `issues` write, and a clone that can push without those variables ([docs/setup.md](docs/setup.md#what-publishing-needs)).
- For CI: the author and reviewer GitHub Apps and an engine key, as [docs/setup.md](docs/setup.md#the-workflow-of-a-target-repository) describes.

## Install

winch is installed by copying files into the repository you want it to work on (the target repository):

1. Download `winch-cli-<version>.tgz` from this repository's [Releases](https://github.com/lucaskasprzyk/winch-cli/releases).
2. Put the `package/dist/winch.mjs` it contains at `.winch/bin/winch.mjs` of the target repository.
3. Add `.winch/setup.yaml`, starting from [docs/setup.example.yaml](docs/setup.example.yaml) from the same tag as the tarball. Change `tracker.allowed` (who may start a run on CI) and `checks` to your own, and for CI use only profiles whose `account` is `secret:ANTHROPIC_API_KEY`, set `reviewer.identity` to your own reviewer app (`"<name>[bot]"`, in quotes) and set `reviewer.weight.ci` to `binding` ([docs/setup.md](docs/setup.md#schema-version-1) describes every key; [The workflow of a target repository](docs/setup.md#the-workflow-of-a-target-repository) lists the variables, secrets, environment and labels CI needs).
4. Install [templates/winch.yml](templates/winch.yml) from the same tag as `.github/workflows/winch.yml` ([docs/setup.md](docs/setup.md#the-workflow-of-a-target-repository) says how to fetch it: the tarball does not hold it).
5. Commit these files to the default branch and push them. winch reads its setup from the remote's default branch, never from the working tree ([docs/setup.md](docs/setup.md#setup-from-main)).

There is no `winch init` yet.

## Quick start

From the root of the target repository:

```sh
node .winch/bin/winch.mjs check
node .winch/bin/winch.mjs run <item-ref>
```

`check` shows whether every profile the steps would use can start without a human.
When it says that `origin/HEAD` is missing, run `git remote set-head origin --auto`.
`<item-ref>` is the number of the issue, such as `12`.
The issue needs the label `winch:ready`, locally too, and with the example setup the headings `### What` and `### Done when` in its description.
On CI, the label `winch:run`, put on after `winch:ready`, then starts the run.

## Commands

Every command is run as `node .winch/bin/winch.mjs <command>`; `--help` prints the list.

- `check`: show every profile the steps would use here and whether each can start without a human.
- `step <step> <item-ref>`: run one step for one item in a fresh agent process.
- `run <item-ref>`: run the steps of one item one after another, from the last commit on its branch. Options: `--fix-comment <comment-id>` orders one more review round after a stop, `--until <station>` ends the run before that station, `--wait-checks` exits 6 while required checks are still running.
- `publish-review <item-ref> <review-file>`: publish a review's verdict on the pull request. The workflow runs it.
- `reproduce <item-ref> <output-file>`: run the commands a review asked for, on CI and with no credential, and write their output to a file. The workflow runs it.
- `hand-back <item-ref> <output-file>`: commit the output of `reproduce` on the item's branch, so the next review round gets it. The workflow runs it.
- `close <item-ref>`: after the item's pull request is merged, mark the item closed by the merge and close it. The workflow runs it.

A person normally runs `check` and `run`, and `step plan` to run the plan step by hand (the other steps run only in `run`); the workflow runs `check`, `run`, `publish-review`, `reproduce`, `hand-back` and `close`.

## How it works

A run goes through seven stations, one after another, and stops for a person whenever something needs one:

- `take`: read the issue and commit its requirements on the item's branch.
- `plan`, `plan-review`: one agent writes the plan, another reviews it.
- `phase`: each phase of the admitted plan, committed when its checks pass.
- `pull-request`: open the pull request once.
- `review`, `fix`: another agent reviews the change; each request for changes gets a fix.

See [docs/architecture.md](docs/architecture.md) and [docs/README.md](docs/README.md).

## Limits

- GitHub Issues and GitHub only.
- Claude Code and OpenRouter only.
- No `winch init`.
- Not published to npm.

## Developing winch

TypeScript run directly by Node.js 22.18+ (type stripping, ESM), bundled with esbuild into one file; Biome for lint and format; `node:test` for tests.

- `scripts/setup` installs everything and ends in verify.
- `npm run check` reruns lint and format check, type check and tests.
- `npm run build` writes `dist/winch.mjs`; `npm pack` builds it and packs `winch-cli-<version>.tgz`.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## Security, changelog, license

- Reporting a vulnerability: [SECURITY.md](SECURITY.md); the threat model: [docs/security.md](docs/security.md).
- Changes: [CHANGELOG.md](CHANGELOG.md).
- Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Licensed under Apache-2.0; see LICENSE.
