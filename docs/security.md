# Security of a repository that runs winch

For a person who installs winch in their own repository. It says what winch exposes there and how to stop it. The
detail lives in [setup.md](setup.md) and [architecture.md](architecture.md); each section links to it. To report a
vulnerability in winch itself, see `SECURITY.md` at the root.

## Prompt injection from issue text

The description of an item and the answers given to its questions reach the prompts of winch's agents, so whoever can
write that text can try to steer an agent. Three things limit who that is:

- On CI `winch run` refuses unless the issue carries the label `winch:run` and the login that set it is listed in
  `tracker.allowed` of the setup on the default branch. Setting that label is the owner's review of the text.
- A description edited in the second `winch:ready` was set, or later, is refused: it is not the one that was accepted.
- A comment with an answer from an author `tracker.allowed` does not list is not taken.

Keep `tracker.allowed` to people whose reading of an issue you trust, and read an item's description before you set
`winch:run`. Details: [setup.md, "Who may start a run on CI"](setup.md#who-may-start-a-run-on-ci) and
[architecture.md, "Who may start a run on CI"](architecture.md#who-may-start-a-run-on-ci).

## GitHub App permissions

The workflow's own token has no permission (`permissions: {}`); each job asks for what it uses, and the apps' tokens
are made with the permissions below.

- The author app: `contents`, `pull-requests` and `issues` write; `checks`, `statuses` and `actions` read. Some jobs
  ask for less of the same app: `contents` write alone to push and dispatch, and no `actions` read where the job does
  not need it.
- The reviewer app, in the environment `reviewer` restricted to the default branch: `contents` read and
  `pull-requests` write.
- The jobs' own tokens: `contents` and `pull-requests` read for `route`, `contents` read for the job that runs
  winch and for the job that runs the reviewer's commands, and `issues` write for `resume-failed`.
- The job that runs the commands the reviewer asked for holds no secret and no write permission.

Grant the apps no more than that. Details:
[setup.md, "The workflow of a target repository"](setup.md#the-workflow-of-a-target-repository) and
[setup.md, "What publishing needs"](setup.md#what-publishing-needs).

## Model-provider cost

`limits.budget-usd` in the setup makes winch refuse a step once the item's known cost is at or above it. Without that
key a run on an API key has no budget: winch does not guess one. The cost of an attempt winch cannot read is not in the
sum, so the limit is not a promise. Also set a spending limit at the provider. Details:
[setup.md, "Schema version 1"](setup.md#schema-version-1) (the key `limits`) and
[architecture.md, "Limits"](architecture.md#limits).

## Emergency stop

To stop a run, in this order:

1. Remove the label `winch:run` from the item.
2. Cancel the running workflow run, in the Actions tab.
3. Disable the workflow `winch.yml` in the repository's Actions settings, so no event starts it again.

Details: [setup.md, "The workflow of a target repository"](setup.md#the-workflow-of-a-target-repository).

## Credential revocation

- The engine key: rotate or delete it at the provider, then replace the repository secret.
- The apps: revoke the private keys of the author app and of the reviewer app in each app's settings and generate new
  ones, then replace `AUTHOR_APP_PRIVATE_KEY` and `REVIEWER_APP_PRIVATE_KEY`. An installation token that was already
  made works for up to one hour; to cut off its access at once, suspend the app's installation on GitHub.
- The secrets: remove them from the repository settings (and from the environment `reviewer`) when winch is not to run.

A run whose token stops working, expired or revoked, starts no further step and stops with the reason `token-end`; what
it finished is on origin and the next run with a new token goes on after it. Details:
[setup.md, "The token and its end"](setup.md#the-token-and-its-end) and
[architecture.md, "The end of the token"](architecture.md#the-end-of-the-token).
