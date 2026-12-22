# The setup file

A repository that uses winch keeps one setup file, `.winch/setup.yaml`. The annotated example is
[setup.example.yaml](setup.example.yaml); a test validates it, so it stays a working file.

## Setup from main

A run obeys the setup file on the default branch of the remote, not the one on the item's branch or in the working
tree, so the agent working on an item cannot loosen the rules that control it. Both loaders in `src/setup.ts` read
`.winch/setup.yaml` from a commit of the default branch (`fileAt()` in `src/git.ts`, which walks the commit's tree by
name and reads the blob with `git cat-file`) and return the validated setup, its bytes as they are, the ref and the
full commit hash, so a run can record which version it used. A `.winch/setup.yaml` there that is a symbolic link, a
directory or a submodule, or that lies behind one, is an error; it is never followed. `winch step` also reads the
lessons and the vision it hands to the agent from that same commit (docs/architecture.md, "Step inputs").

- `loadSetupFromRemote()`, used by `winch step` and `winch run`, asks the remote which branch is its default
  (`git ls-remote --symref origin HEAD`), fetches that branch into its remote-tracking ref, records it as
  `refs/remotes/origin/HEAD`, and reads the commit it has just fetched. It runs in winch's own process before the agent
  starts. If the remote cannot be asked or the fetch fails, the run stops with git's reason; it does not fall back to
  the refs the clone already holds.
- `loadSetup()`, used by `winch check`, does not fetch. It reads the branch that `refs/remotes/origin/HEAD` names (set by
  `git clone`, refreshed by `git remote set-head origin --auto`). When that ref is missing it stops and says to run
  that command; it never guesses a branch name.

The guarantee holds only when the caller refreshes the ref, as `winch step` does: the remote-tracking refs live in the
clone, and anything that can write to the clone (an agent working in it, with one `git update-ref`) can move them.
`loadSetup()` trusts them as they are.

### What the clone can still change

winch's own git calls (`src/git.ts`) run with `core.hooksPath` set to the null device and `core.fsmonitor=false`, so no
hook and no fsmonitor program the clone holds runs. They run with `--no-replace-objects`, `GIT_GRAFT_FILE` set to the
null device and `core.commitGraph=false`, so a replace ref under `.git/refs/replace/`, a graft file
(`.git/info/grafts`) or a forged commit-graph file cannot make the read of `.winch/setup.yaml` (or of the lessons and
the vision) at a commit return another file, or a commit another history, while the commit winch records stays the
real one.

winch refuses to start when the working tree git reports is not a directory whose `.git` is, or names, the git
directory git opened: `core.worktree` (or `GIT_WORK_TREE`) naming another directory, or one above the clone, would
make it write its own files and start the agent there. What it accepts is any directory that holds a `.git` directory,
or a `.git` file or link that names the git directory, because a linked worktree (`git worktree add`), a clone made
with `--separate-git-dir` and a submodule checkout (which even sets `core.worktree`) look exactly like that. So
whatever can write the clone's configuration and put that one `.git` entry into another directory can still move the
working tree there. winch also refuses a git directory that is not its own common directory (a linked worktree's
`<common>/worktrees/<name>` aside): a `commondir` file naming another repository's git directory would make git take
that repository's refs, objects and configuration, its origin included.

winch's git calls run with an environment that carries no tracker token and no
provider key: only the variables git needs (`PATH`, `HOME`, user, locale, temporary directories, `SSH_AUTH_SOCK`, proxy
and certificate settings, and `GIT_*` and `LC_*` names that do not look like a secret). Everything else in the clone's
`.git/config` still applies, and these entries can still redirect the refresh or the push to another repository or
run a program of their choosing during it:

- `remote.origin.url` and `url.<base>.insteadOf`: fetch from another repository, whose setup then rules the run;
  `remote.origin.pushurl` and `url.<base>.pushInsteadOf`: push the item's branch elsewhere;
- `remote.origin.uploadpack`, `remote.origin.receivepack`, `core.sshCommand`, `core.gitProxy`, `credential.helper`, `core.askPass`: run a
  program during the fetch;
- `http.proxy`, `http.<url>.proxy`, `remote.origin.proxy`, `http.<url>.extraHeader`, `http.sslVerify` and
  `http.sslCAInfo`: send the fetch through another host or accept another server;
- `protocol.<name>.allow` (for example `protocol.ext.allow=always`) together with an `ext::` URL in
  `remote.origin.url`: the "remote" is a command, which runs during the refresh;
- `include.path` and `includeIf.<condition>.path`: pull in more configuration from any file. With
  `extensions.worktreeConfig` set, `config.worktree` in the git directory is configuration as well.

Files under `.git/` that winch's git calls still read as they are:

- `HEAD`, `refs/` and `packed-refs`: which commit a branch or a remote-tracking ref names. `winch step` reads the
  setup from the commit it has just fetched and puts the item branch and HEAD where it decides (above, "Setup from
  main", and docs/architecture.md, "Item branch"); `winch check` trusts the refs as they are.

- `shallow`: marks commits whose parents the clone does not have, so their history ends there. A shallow clone is
  normal on CI (`actions/checkout` fetches one commit by default), so winch does not refuse it; a line added there
  changes which commits git takes as ancestors of others, and with that where winch starts the item branch.
- the object store (`objects/`, `objects/info/alternates`, packs and their indexes): git names an object by the hash
  of its content, but does not check every object it reads against its name, so whatever can write there can make a
  name read as other content.

A program started this way gets no variable that holds a secret of winch's (no tracker token, no provider key), but it
runs as the user who runs winch: with `HOME`, so it can read the user's files, including stored credentials such as
`~/.git-credentials`, the GitHub CLI's token or SSH keys, and with `SSH_AUTH_SOCK`, so it can use the user's SSH agent.
It can also change the working tree, the refs and the fetched objects. Keep agents out of `.git/config` (the launch adapter's settings refuse
writes to git files to the agent's file tools; a check the agent of `phase`, `review` or `fix` runs can still write
there, docs/architecture.md, "Launch adapter"), and treat a clone that an untrusted process could write as untrusted.

## What publishing needs

`winch step` commits on the item's branch `winch/<ref>-<slug>`, pushes it to `origin` and writes the state comment on
the item; no step opens a pull request (#44). `winch run` opens it once, after the last phase of the admitted plan, as
winch's action `pull-request`: into the default branch of the repository `origin` names, with a body built from the
item's files, linked to the item, with the "pull request opened" event on the item and the metrics comment on the pull
request (docs/architecture.md, "The pull request after the last phase"). From then on each step also writes the
metrics comment; the step after the pull request is the code review (`review`, #45). A target repository therefore sees pushes to `winch/*` branches without a pull request for the whole
plan and its phases, after a failed attempt (only `requirements.md` and the execution record are pushed), and when
opening the pull request failed. A branch that already has an open pull request into the default branch keeps it and its
body, because the code host interface has no way to edit a body: one a person opened is found and linked by the action;
one winch 0.0.1 opened after `plan` is in the record, so the action does not run, and if 0.0.1's link failed a person
links it; a body built from the item's files on such a branch is later
work. A plan that fails
winch's completeness check, or asks a question only a person can answer, pushes nothing and comments nowhere: `winch
step plan` exits 1, says on stderr what is missing or what the questions are, and leaves the plan and the record in
the working tree (docs/architecture.md, "The plan and its completeness check"). On CI that working tree goes away
with the job; the run that reports the stop on the item is #37. A branch
protection rule or ruleset must let the identity that runs winch push to `winch/*`, and nothing should treat such a
push as a pull request. `winch run` pushes the same branch after each step, once more after a finished phase (the
record with the phase's commit), once more after it opened the pull request (the record with it) and once more when it
stops (the record with `stopped`); its stop also posts an event comment on the item and sets `needs-human`.

The push uses the clone's own git setup; winch passes no token from its environment to git:

- Locally: a clone that can already push from a shell without `GITHUB_TOKEN` and `GH_TOKEN`, through SSH or a
  credential helper that keeps its own stored credentials. winch's git calls get neither variable, so a helper that
  takes its token from the environment, such as `gh auth setup-git` while `gh` has no stored login and reads
  `GH_TOKEN`, pushes in the person's shell and fails under winch. The commit identity is the clone's `user.name` and
  `user.email` (or `GIT_AUTHOR_*` and `GIT_COMMITTER_*`); without one the commit fails, and a completed attempt ends
  `publish-failed`.
- In GitHub Actions: `actions/checkout` with `persist-credentials: true` (the default), and a step that sets
  `user.name` and `user.email`. At the commit the template pins (v7.0.1, `3d3c42e5aac5ba805825da76410c181273ba90b1`)
  the checkout writes the token as an `http.<url>.extraheader` entry into a file of its own under `$RUNNER_TEMP` and
  puts only `includeIf.gitdir:<git directory>.path` entries naming that file into the clone's `.git/config` (its
  README and `src/git-auth-helper.ts` at that commit); git follows the include, so the push carries the token. The
  checkout's `token` input decides whose credentials the clone keeps, and so who pushes: the workflow's
  `GITHUB_TOKEN` by default, or a GitHub App or personal token passed there. A push or pull request made with the
  workflow's `GITHUB_TOKEN` starts no other workflow (GitHub's rule), so the `check` workflow does not run on it; a
  GitHub App token or a personal token does start them.

  Where the token lies decides whether the agent can read it. Measured on 2026-12-06 with Claude Code 2.1.337 and
  the model `anthropic/claude-haiku-5.5` through OpenRouter, under the arguments the launch adapter passes
  (docs/architecture.md, "Launch adapter"), without `--add-dir`, on a stand-in of that layout outside a runner, eleven
  cases: the agent's Read and Grep returned `.git/config` of the working directory, including a header written there
  directly; outside the working directory Read was refused for the credentials file and Grep and Glob for its
  directory, Read and Grep also through a link inside it; Edit and Write were refused for `.git/config`, Write for a
  new file under `.git/hooks/` and Edit for an existing one. So with that checkout the token is out of reach of the
  agent's file tools, and a credential written into `.git/config` itself is not. That holds for the file tools only:
  a check the agent of `phase`, `review` or `fix` runs with its shell (#42, below, `checks`) runs as the runner's
  user and can read the file under `$RUNNER_TEMP`, as any code winch's own checks run can.
  Keep the pin, and write no credential into the clone's configuration (no `gh auth setup-git`, no `extraheader`, no
  token in a remote URL). The directories winch adds with `--add-dir` are a fresh `winch-skill-*` directory and a fresh
  `winch-input-*` directory that `mkdtemp` creates under the temporary directory (`src/inputs.ts`), so no file that
  exists before the attempt, the credentials file included, lies inside either. Not measured: a real runner, Glob
  inside the working directory, a directory given with `--add-dir`, another Claude Code version, another model, a hard
  link.

  What the input directory may hold, and what the agent can do there. winch writes into it only the step's input
  files: the setup file and the lessons and vision files read from the default branch, and the files later items hand
  over (docs/architecture.md, "Step inputs"); nothing from the working tree, the item branch or winch's environment,
  and no credential. `--add-dir` makes it one of the agent's working directories, and `acceptEdits` lets the file
  tools write there without a person, so the agent can change those files and add others (this follows from the
  arguments; it was not measured with a real agent). Nothing in it is published or read back: winch has the content
  of every file in memory before the agent starts, reads nothing from the directory afterwards, commits nothing from
  it, and removes it when the attempt ends; the next attempt gets a fresh one. An agent that edits `setup.yaml` there
  changes only its own copy: the setup winch acts on is the one it read from the default branch. The same holds for
  the skill copy.

The token in `GITHUB_TOKEN` or `GH_TOKEN`, which winch itself uses for the REST API, needs on the repository `origin`
names: `contents: write` (push, through the clone's credentials when they carry this token), `pull-requests: write`
(find, open, comment on and link the pull request); and on the tracker's repository `issues: write` (read the item,
write the state comment and the event). With GitHub Issues in the same repository that is one token with all three.

A binding review (#67, below, `reviewer`) needs a second token, the reviewer's, which only the publishing job holds:
`winch publish-review` reads it from `GITHUB_TOKEN` or `GH_TOKEN` like winch's own, and every review it publishes is
under that token's account, which must be `reviewer.identity` (else the command dismisses the review and exits 1).
It needs `pull-requests: write` (read the pull request, publish and dismiss a review) and `contents: read` (the
checkout of the default branch and the fetch of the item branch). Where branch protection restricts who may dismiss
reviews, the reviewer's account must be allowed to, or an approval that moved while it was published stays until a
person dismisses it. The job checks out the default branch, holds no engine key and runs no code of the pull request;
it is given the `review.md` the review job left (an artifact of the review job), or after exit 5 of `winch run` the
one committed on the item branch, never the review job's token. The review job, for its part, reads the required
checks and the log of a failed one with winch's token, so that token must be able to read the repository's Actions
jobs and logs: GitHub's reference says "Anyone with read access to the repository can use this endpoint" for both, and
names no permission of a GitHub App or a fine-grained token. The template asks for `checks`, `statuses` and `actions`
read. Without `actions` GitHub answers the query for the required checks with "Resource not accessible by integration"
(the job `run` on 2026-12-19, which did not ask for it then; `review`, which did, read the same checks). Without it the
review on CI fails before its agent, and with `merge: auto` `run` cannot settle the merge. The review's agent gets no token. The jobs: below, "The workflow of a target repository".

Runs the reviewer on CI asks for (#75; docs/architecture.md, "Runs the reviewer asks for") take two more jobs, after
a review job whose output `runs-asked` names a commit (winch appends `runs-asked=<sha>` to `GITHUB_OUTPUT` when the
review attempt asked for runs, and the publishing job then has no verdict to publish):

- The job that runs them holds no secret and no write permission: `contents: read` only, a checkout of the
  `runs-asked` commit with `persist-credentials: false`, on a Linux runner, the dependencies installed with the
  command in the repository variable `WINCH_INSTALL` (no key of the setup names one) and
  `winch reproduce <item-ref> <output-file>`, both in its last step. It refuses, and runs nothing, while its environment holds
  a variable that names or holds a credential, or while git resolves a credential in the clone: an `http.extraheader`
  (the default checkout's credential, through its `includeIf` entries), a `credential.helper`, or a URL with user
  information (docs/architecture.md, "Runs the reviewer asks for"), so neither a secret nor the checkout's default
  `persist-credentials: true` may reach that step. The commands it runs get no `GITHUB_ENV`, `GITHUB_OUTPUT`,
  `GITHUB_PATH`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY` or `BASH_ENV`, so the pull request's code reaches no later step
  through these variables. They can still reach the steps after it, which run anyway (the post steps of the checkouts
  and of `actions/setup-node`), through the runner's own files under `RUNNER_TEMP`, `sudo` and processes of the same
  user, and there what the job holds: the runtime token, which writes this run's artifacts and Actions cache entries in the scope of the run's ref (the default branch for every start that reaches `reproduce`), the job's
  `contents: read` token, and the network. Its output file is handed to the next job as a job output, base64 on one line, and
  not at all when it is over 64 KiB: data, never run.
- The job that hands the output back holds the author's token (`contents: write`), checks out the default branch and
  runs `winch hand-back <item-ref> <output-file>`, with `WINCH_REPRODUCE_RESULT` set to how the job that runs them
  ended (`needs.<job>.result`: `failure`, `cancelled` or `skipped` name why there is no output file; any other value
  gives one fixed sentence). It commits `run-result.md` on the item branch and pushes; the workflow then starts the
  review again with a `repository_dispatch`, which is another attempt of the same round.

### The token and its end

winch takes its GitHub token from the environment only: `GITHUB_TOKEN`, else `GH_TOKEN`. It reads it once and gets no
other while it runs; there is no command, file or option for a fresh one (the owner's decision, #94). An installation
token of a GitHub App lives one hour, and a run can take longer.

`WINCH_TOKEN_EXPIRES_AT` tells `winch run` when the token ends. Its one format is the time GitHub gives as `expires_at`
of an installation token, a UTC time to the second: `2026-12-14T10:00:00Z`. Where a job has the token and not that time,
the moment before the token was made plus one hour is a safe value.

- **Not set**: winch knows no end, and the checks on the time below do nothing.
- **Set and not in that format**, the empty value included: the run does not start, exit 1, and the reason names
  `WINCH_TOKEN_EXPIRES_AT`. It leaves out the value, which may be the token put there by mistake.
- **Already past**: the run does not start, exit 1, and GitHub is asked nothing.

**Before each station** after the take, `winch run` looks at the time left. With less than **45 minutes** it starts no
station and stops with the reason `token-end`. Why 45: the one phase measured for #94 took 28 minutes with its checks, a
token of an hour leaves 15 minutes in which a station can start, and `winch-plan` cuts the phases of a plan to fit 45
minutes. The value is fixed (`STATION_MINUTES` in `src/github/token.ts`) and no key of the setup.

**While a station runs**, `winch run` watches the known end too, through the run's clock. When less than **5 minutes**
(`TOKEN_RESERVE_MINUTES` in `src/github/token.ts`, fixed, no key of the setup) are left, it stops the agent or winch's
checks as it does for a signal, puts the working tree back, and stops the run with the reason `token-end`. The reserve
covers the commit, the push, the comment and the label that follow. The unfinished change is not kept on origin (it stays
only in `failed-attempt.patch` in the git directory of the clone, and is gone with the CI job), and the comment says so
and names the station. A station can no longer outlive a known end unseen. Without `WINCH_TOKEN_EXPIRES_AT` nothing is
watched, and a signal ends the attempt as before.

**When GitHub answers 401** to a token that worked earlier in the same run, the token expired or was revoked; winch cannot
tell which, with or without a known end. The run starts no further step and stops with the same reason, `token-end`, and
what GitHub or git said stands after it. A 401 to the first request of a start is not that stop: the token never worked,
and the run ends with the plain authorization error.

**The stop** is the one stop of `winch run`: `stopped` committed and pushed, an event comment, `needs-human`, as far as
the token still allows (docs/architecture.md, "The stop"). Every station finished before it is on origin, so the next
`winch run` with a new token goes on after the last one, also in another clone. The new token needs its own
`WINCH_TOKEN_EXPIRES_AT`: with the old value the next start is refused. That start also writes the state comment on
the item that the dead token kept from being written, except after a review that approved or that waits for its binding
verdict: after such a review winch commits nothing more, and the review in the pull request carries the decision. The
same holds when the reserve is reached in the middle of a station. What an attempt left that could not be pushed stays in the clone
it ran in: a later run there goes on from it, except after a fix under a binding review (below), and on CI it is gone
with the job.

**The exit code** is 3 when this start finished at least one station and pushed it, so starting again with a new token
makes progress, and 1 when it finished none: a station that does not fit into the token's life would stop each start the
same way. When 1 comes again with a fresh token, make the station smaller: split the phase in `plan.md`. `needs-human` is set
only for exit 1: a stop with exit 3 posts its comment and sets no label, since `resume` starts the next run.

**With a binding review on CI** the pull request's head may carry the verdict of the review, which a further commit would
lose. When the token ends before winch read that verdict, or before or during the fix that answers it, winch commits
nothing and writes nothing on the item: the exit code and stderr are the only signal. The next start goes on from the
same head; in another clone the fix of that round may get one more set of attempts.

One case does commit: the fix is finished and committed, and its push was refused. The stop is then committed after it,
and when its push is refused too, both stay in that clone while the pull request's head stays where it was. A later run
in that clone does not go on by itself: it says that the item waits, with exit 0, and pushes nothing. Push the item
branch from that clone, or start the run in a fresh clone, which does the fix again.

`winch step` runs one attempt and reads neither the variable nor the time.

## The workflow of a target repository

`templates/winch.yml` in this repository is the workflow a target repository installs as
`.github/workflows/winch.yml`, byte for byte: nothing in it names a repository. It never runs here;
`test/workflows.test.ts` pins its wiring and runs its shell blocks with stand-ins for `node`, `gh` and git remotes. The
release tarball holds `dist/winch.mjs` and the `package.json`, `README.md` and `LICENSE` that npm always adds, not
`templates/`, so the file is taken from a tag of this repository that contains it, for example
`gh api 'repos/lucaskasprzyk/winch-cli/contents/templates/winch.yml?ref=<tag>' -H 'Accept: application/vnd.github.raw'`.
A tag made before #76 holds the earlier one-job version. There is no `winch init` that installs it.

**Starts.** Five events start the workflow; GitHub runs the file of the last commit on the default branch for each:

- an issue receiving the label `winch:run` (every `labeled` event starts a run; `route` goes on only for this label,
  compared without case);
- a comment `/winch answer` on an issue (#65);
- a comment `/winch fix` on a pull request whose head is a branch `winch/<n>-*` of this repository (#69); both comments
  arrive as `issue_comment`, and `route` takes them only from an author GitHub calls `OWNER`, `MEMBER` or
  `COLLABORATOR` (`author_association`). Anyone else's command starts a workflow run whose jobs are all skipped:
  nothing is written on the item or the pull request, and winch never sees it. No step of the template relies on a
  comment written by an app; winch's own check of who may start stays as it is;
- a `repository_dispatch` of the type `winch-run` whose `client_payload.item` is the issue number, which the workflow
  sends itself to go on (below), and which anyone with write access can send;
- `pull_request_target` `closed` of a branch `winch/*` of this repository, for `winch close` (#70).

Decision: `pull_request_target` and not `pull_request` for the close, so that the default branch's copy of the file
runs, as for every other start, and never the copy on the closed branch; no job checks out the pull request for it.

**Jobs.** The workflow's own token has no permission (`permissions: {}`); each job asks for what it uses. Each job runs
on a fresh `ubuntu-latest` runner, checks out what it needs at the pinned commit of `actions/checkout` and, where it
calls winch, with its whole history (`fetch-depth: 0`): in a clone of depth 1 the action `pull-request` cannot find
where the item branch left a default branch that moved, and an answer already taken counts as asked again. The one
exception is `reproduce`, whose two checkouts are one commit deep: winch reads only that commit there.

| Job             | Runs when                                                                          | Holds                                                              | Does                                                                                               |
| --------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `route`         | one of the starts above                                                            | the workflow token, `contents` and `pull-requests` read; no secret | finds the item, and whether a run, a close or nothing follows                                      |
| `run`           | `route` says run                                                                   | the author token, the engine key                                   | the installs, then `winch run <item> --until review --wait-checks`, again on exit 6                |
| `resume`        | exit 3 of `run` or of `review`, exit 4 of `review`                                 | the author token, `contents: write`                                | a `repository_dispatch` for the item                                                               |
| `resume-failed` | `resume` failed, hit its timeout or was cancelled                                  | the workflow token, `issues: write`; no secret                     | sets `winch:needs-human` and writes one comment of fixed text with the run's link on the item      |
| `review`        | exit 4 of `run`                                                                    | the author token, the engine key                                   | `winch run <item> --until fix`: the review attempt, its agent without a shell (#67)                |
| `reproduce`     | `review` named a commit in `runs-asked`                                            | `contents: read`; no secret, no write token                        | the commands the review asked for (#75)                                                            |
| `hand-back`     | `review` named a commit in `runs-asked`, unless the run was cancelled              | the author token, `contents: write`                                | `winch hand-back`, then a `repository_dispatch`                                                    |
| `publish`       | exit 5 of `run`, or exit 0 of a review that wrote `review.md` and asked for no run | the reviewer token (environment `reviewer`)                        | `winch publish-review` on a checkout of the default branch                                         |
| `continue`      | `publish` succeeded                                                                | the author token, `contents: write`                                | a `repository_dispatch`: the fix after `request-changes`, the merge decision after `approve` (#68) |
| `close`         | `route` says close                                                                 | the author token                                                   | `winch close`, asked again while it exits 3                                                        |

`route` holds no secret and decides from the event only through the environment: the item number must match
`^[1-9][0-9]{0,9}$` and a rejected value is not printed; a `/winch fix` must start with that text and a space, a tab or
a no-break space, in this letter case, else the job ends green before winch starts; the item of a `/winch fix` is the
part of the head branch between `winch/` and the first `-`, and only the comment's numeric id reaches winch
(`--fix-comment`); a `/winch answer` on an item whose record stopped with `human-check` starts no run (#65, "Which
questions take one").

**The order in `run`.** The token's end is taken first (`WINCH_TOKEN_EXPIRES_AT`, an hour from the job's start, never
later than the token's own end; above, "The token and its end"). Then a read-only checkout without a kept credential,
Claude Code at an exact version (2.1.337, `claude --version` fails the job when its install script did not run, where
npm only warns), and the repository's dependencies with the command in the repository variable `WINCH_INSTALL` (no key
of the setup names one; empty installs nothing). Only then is the author app's token minted (`contents`,
`pull-requests`, `issues` write, `checks`, `statuses` and `actions` read) and the repository checked out again with it, so no
install script runs while a token file lies on the runner's disk. What an install script writes into `GITHUB_ENV`,
`BASH_ENV` or `GITHUB_PATH` still reaches the later steps (measured for #76); the order keeps the token off the disk
during the installs, not the repository's code away from the token, which the run's checks execute anyway. Then the
commit identity of the app's bot account, `git remote set-head origin --auto` (`winch check` reads the setup from the
branch `refs/remotes/origin/HEAD` names, and the pinned checkout does not write that ref), `winch check` and
`winch run`.

**Exit codes of `winch run` in the workflow.**

- 0: in `run`, done or the run waits, and nothing follows; in `review`, the outputs decide: `reproduce` and
  `hand-back` when the attempt asked for runs, else `publish` when this run wrote `review.md`, else nothing.
- 1 (and any code the list does not name): the job fails; nothing follows. A host that cannot be read is exit 1.
- 3: the token ran out after a station this start finished and pushed (#94): `resume` starts the next run with a new
  token, without a person. A start that finished no station exits 1, so a station that does not fit into the hour is
  not repeated without end. The stop sets no `needs-human`; when `resume` itself cannot start the next run, the job
  `resume-failed` sets it and writes a comment with the run's address.
- 4: the run ended before the station `--until` names. In `run` (`--until review`) the job `review` takes it. In
  `review` (`--until fix`) the verdict is already published as a native review and the fix is next: `resume` starts the
  next run, which fixes in a job that installs the dependencies, and nothing is published again.
- 5, in `run` only: the committed `review.md` was published as a native review of an earlier commit, and winch's own
  commits since moved the pull request's head past it. `publish` publishes the same verdict again from the item
  branch, with no new review attempt, and `continue` goes on. It sends the SHA-256 of that `review.md` as
  `client_payload.republished`; when the next `run` ends with 5 again on a `review.md` with that hash, the job does
  not publish a third time: it sets the label `winch:needs-human`, writes one comment of fixed text on the item and
  fails.
- 6, in `run` only and only with `merge: auto`: the approve stands, and required checks that run or have not reported
  are all that keeps the merge (`--wait-checks`; below, "`merge`"). The job asks again every two minutes, 20 times at
  most, and no wait goes into the last ten minutes of the token's hour. While the head stands no agent runs, but the
  job's runner does: the wait costs the minutes the checks take after the approve, at most 40 and the calls themselves.
  When the limit comes first, the job sets the label `winch:needs-human` and calls `winch run` once more without the
  option: winch merges nothing and writes the comment that names `needs-human` and each check still missing. After that
  a person takes the label off the item, else winch does not merge, and starts the run again. A call that fails during
  the wait, for example because GitHub did not answer, ends it: the job sets the same label, writes one comment of fixed
  text with the run's address on the item, which asks for the same, and fails. The job never ends with 6. The wait holds
  the item's concurrency group (below, "The time"), as a run of any other station does: a `close` that waits there gives
  way to a start that comes after it.

**The review and the publishing.** `review` mints the author token with the permissions of `run` (it reads the required
checks and the log of a failed one) and installs only Claude Code: no code of the repository runs there. Its
`winch run` either asks for runs (winch appends `runs-asked=<sha>` to `GITHUB_OUTPUT`) or leaves `review.md`, which the job hands to `publish` as an artifact kept one
day, only when it differs from the `review.md` the item branch held when the job checked it out, so a review job that
wrote none (a rerun, a pending request) hands over nothing. `publish` holds the reviewer app's token from the environment `reviewer`, which only the default branch may use,
checks out the default branch and never the pull request's code, and holds no engine key. It publishes the artifact,
or after exit 5 of `run` the `review.md` committed on the item branch on origin, never a file a job of the run
handed over: winch's guard refuses an approve that a commit holds. It succeeds only when the review stands, so it is
never green without publishing. A review job with exit 0 and no `review.md` publishes nothing.

**The requested runs (#75).** `reproduce` checks out the commit `runs-asked` names with `persist-credentials: false`,
and the program from the default branch beside it, also without a kept credential; `actions/setup-node` without
`registry-url`, so no `NODE_AUTH_TOKEN` is set. Its last step runs the install of `WINCH_INSTALL` and `winch
reproduce` under `env -u` for `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY`
and `BASH_ENV`, so the commit's code reaches no later step through these variables; through the runner's files, `sudo`
and processes it still reaches the post steps and what they hold (above, "What publishing needs"). Code from a pull
request can therefore write Actions cache entries of the default branch: no job of the template reads the cache
(every `actions/setup-node` has `package-manager-cache: false`, and none uses `actions/cache`), and another workflow of
the repository that restores the cache and holds a secret is exposed to that code. The output file goes on
as the job output `result`, base64 on one line; a file over 64 KiB (winch's limit for a result) goes on as none. It
runs on Linux only: winch refuses a credential helper in git's configuration, system-wide too. `hand-back` runs
whenever runs were asked, also after `reproduce` failed or was skipped, and passes that job's result as
`WINCH_REPRODUCE_RESULT`; without an output file (none came, it was too large, or it does not decode) `winch hand-back`
commits that the runs did not happen. Then it dispatches, and the next run is the
review's second attempt of the round. When winch cannot write `runs-asked` (the review job is green, its log says `winch step: runs-asked could not
be written to GITHUB_OUTPUT`, and `reproduce`, `hand-back` and `publish` are skipped), or a person cancels the workflow
run while `reproduce` runs (`hand-back` is skipped then), running the review job again does not announce the request
again (the run only waits), so a person runs `winch hand-back <item> <a path that does not exist>` in a fresh clone of the default
branch that can push, which commits that the runs did not happen, and then sends the `winch-run` dispatch for the item.

**Workflow commands.** Text from the item, a comment or an agent reaches winch's stdout and stderr. Each step that runs
winch or prints its output runs it between `::stop-commands::<token>` and `::<token>::`, the token new for each step
(`openssl rand -hex 16`), so the runner reads no workflow command of the `::` form from that text, also not one
winch's own guard on stderr lets through. Whether the block also stops the legacy `##[` form, and whether it stays
open into the next step when a step fails inside it, is not measured on a runner.

**The time.** Each job's `timeout-minutes` is 60 or less, and no job mints a second token: an installation token lives
one hour (#94), and winch reads its token once. `close` asks `winch close` again every 5 minutes while it exits 3, at
most 9 times; `run` asks again while `winch run` exits 6 (above). One writer per item at a time: `run`, `review`, `hand-back` and `close` share the concurrency group
`winch-<item>` with `cancel-in-progress: false`. A running job is never cancelled, but GitHub keeps at most one waiting
job per group, so a third start while one runs and one waits replaces the waiting one ("By default, any existing
`pending` job or workflow in the same concurrency group will be canceled", github/docs,
`data/reusables/actions/actions-group-concurrency.md` at `336b7f546d9443dab4e1fa4f0f470e45448c7abc`). The same page
names `queue: max`; actionlint 1.7.12 rejects that key, so the template does not use it.

**Who may start a run** is not decided in the workflow: on CI `winch run` refuses unless the issue carries the `run`
signal and the one who set it is listed in `tracker.allowed` (below, "Who may start a run on CI"). A start that winch
refuses still costs a job up to `winch check`. The setup must say `reviewer.weight.ci: binding`: `publish` publishes the
verdict, and the jobs after it read it from the pull request.

**What a target repository supplies:** the program at `.winch/bin/winch.mjs`; `.winch/setup.yaml` with CI profiles
whose account is `secret:ANTHROPIC_API_KEY`, a `tracker.allowed` list and `reviewer` with `weight.ci: binding`; the
labels `winch:run` and `winch:needs-human`; the variables `AUTHOR_APP_CLIENT_ID`, `REVIEWER_APP_CLIENT_ID` and
`WINCH_INSTALL`; the secrets `AUTHOR_APP_PRIVATE_KEY` and `ANTHROPIC_API_KEY`; and the environment `reviewer`,
restricted to the default branch, with the secret `REVIEWER_APP_PRIVATE_KEY`. The author app needs `contents`,
`pull-requests` and `issues` write and `checks`, `statuses` and `actions` read; the reviewer app `contents` read and
`pull-requests` write. Another provider: put its secret's name in place of `ANTHROPIC_API_KEY` in the template (three
`secrets.` lines, and the header) and in the setup's CI profiles. A repository that uses other names changes them in
its copy, which is then no longer byte-identical. Nothing of winch goes under `.agents/skills/`: the step skills
travel inside `.winch/bin/winch.mjs`, and winch reads them only from there (docs/architecture.md, "Where the skill
comes from"), so a copy of them in the target repository is never read by winch and can only mislead whoever reads it
and drift from the skills the program carries. The repository's own skills under `.agents/skills/` are not affected.

Run by a test, in a clone built with the git commands of the pinned checkout from an origin reached by a `file://`
URL: the steps of `run` from `Commit identity` to `winch check` (docs/testing.md, "What the tests run"). Not run on a
runner yet: any job of this version of the template.

Every pull request of a winch run changes its item folder, `.winch/items/<ref>-<slug>/`. In this repository
`review.yml` approves a pull request that changes an owner-reserved path only when it is the owner's own and the owner
allows it (AGENTS.md, "Tracker and PR workflow"), and `.winch/` is reserved, but its item folders are not
(`ITEM_FOLDERS` in `.github/workflows/review-guard.ts`): a pull request that changes an item folder and code can be
approved without the owner. One that also changes `.winch/setup.yaml`, `.winch/bin/winch.mjs` or anything else under
`.winch/` still needs the owner. The exception covers only names inside an item folder (`<ref>-<slug>/<file>`): a
name directly under `.winch/items/`, such as `.winch/items/README.md` or a file in place of a whole item folder, stays
reserved. It is matched as written: a name under `.winch/items/` with an empty, `.` or `..` segment, and a name that
differs from it only in letter case or by a compatibility form (`.WINCH/items/`, `.winch/Items/`, `.winch/itemſ/`),
stay reserved.

### The first runs

The template first ran on 2026-12-06 in a private test repository, from a copy
byte-identical to `templates/winch.yml` at `v0.0.1-rc.3`, with the program of that pre-release at
`.winch/bin/winch.js` and a setup whose one profile runs `anthropic/claude-haiku-5.5` through OpenRouter and whose
`tracker.allowed` lists one login. The runner was GitHub's `ubuntu-latest` (image `ubuntu-26.04`), with Node 24.22.3
and npm 11.19.1 from `actions/setup-node`. Four runs, all at the same commit of main: the label set by the listed
login (run 47692405061) and a `repository_dispatch` for the same issue (run 47692561908) completed the step, the first
opening a pull request of the author app and the second adding its commits to that pull request; the label set by the
author app's token was refused twice (runs 47692306571 and 47692996134), as the setup does not list its bot account. What they showed:

- the token step, with the input `permission-issues`, succeeded in all four runs, and its output `app-slug` passed
  the check of `Commit identity` (both were read before at `action.yml` of
  `64ab729a6294000f5aa4a4bc0b73d1f32bc45510`);
- the global install puts `claude` on `PATH`: after it `claude --version` printed `2.1.337 (Claude Code)`. npm warned
  that the package has an install script not covered by `allowScripts` (`postinstall: node install.cjs`); the log
  does not show whether that script ran;
- the bot account's id is found: the commits of the two completed runs carry the author
  `winch-author-lab[bot] <362445573+winch-author-lab[bot]@users.noreply.github.com>`;
- `git remote set-head origin --auto` reaches origin on GitHub over an https remote whose only credentials are the
  checkout's `includeIf` entries: in all four runs it printed `'origin/HEAD' is now created and points to 'main'`, and
  `winch check` then read the setup from `origin/main`;
- how long a run takes, from its creation to its last update: 38 and 44 seconds for the completed step, 19 and 16
  seconds for the refused ones.

Not shown by these runs: a default branch other than `main`, a repository that has a `package.json`, a start by a
person who is not listed, whether a skipped job takes the concurrency group, a third start while one runs and one
waits, and what the agent's file tools reach on a runner (above, "What publishing needs").

## Schema version 1

| Key                                                    | Status                        |
| ------------------------------------------------------ | ----------------------------- |
| `version`                                              | acted on; required, must be 1 |
| `profiles`, `allowed`, `default`, `steps`              | acted on                      |
| `limits`                                               | acted on (below)              |
| `tracker.tool`, `tracker.signals`                      | acted on                      |
| `tracker.allowed`                                      | acted on (below)              |
| `tracker.required-fields`, `tracker.criteria-field`    | acted on by the take          |
| `tracker.close`, `tracker.stage`                       | parsed and kept               |
| `paths.vision`                                         | acted on by `winch step`      |
| `paths.topics`, `paths.commit-topics`, `paths.archive` | parsed and kept               |
| `checks`                                               | acted on by `winch step`      |
| `reviewer`                                             | acted on on CI (below)        |
| `merge`                                                | acted on (below)              |
| `person-merges`                                        | acted on (below)              |
| `metrics`                                              | acted on on CI (below)        |
| `product`                                              | parsed and kept               |

An unknown top-level key, or an unknown key inside an acted-on section, is an error that names the key, for example
`unknown key "budget" in limits`. Validation reports every problem it finds, one per line. An acted-on section that
is left out takes its default; one given as `null` (`profiles:` with nothing after it) is an error that names it, for
example `allowed must be a mapping, got null`. The same holds for every mapping inside one: a profile, a step's entry,
`tracker.signals` and a signal. `paths` is acted on since `paths.vision`, so it follows these rules too: `paths: null`
is an error, and a key other than `vision`, `topics`, `commit-topics` and `archive` is an unknown key. A section that
is only kept (`product`, and the kept keys of `tracker` and `paths`) is kept as
written, `null` included. Inside a section, a value left empty (`null`) counts
as not set for `default.<place>`, `steps.<step>.<place>`, `steps.<step>.fallback`, a profile's `effort`, the keys
of `limits`, `paths.vision` and `tracker.criteria-field` (which then take their default), and as an empty list for `allowed.<place>`, `tracker.allowed` and `tracker.required-fields`; `tracker.tool` left empty is an error, as any other value
that is not one of the tools, and a profile's `provider`, `model` and `account` are required. A YAML alias that refers to a
node holding it (`version: &a [*a]`) is an error that names the key where the alias stands; an alias that only
shares a value is accepted.

- A profile has `provider`, `model`, an optional `effort` and `account`. An account is `subscription` or
  `secret:NAME`, where `NAME` is an environment variable name. The file never holds the secret itself. `NAME` may not
  be `GITHUB_TOKEN` or `GH_TOKEN`, compared without case: winch reads its own GitHub token from them, and the account's
  variable is handed to the agent. The account check of `winch check` and `winch step` and the launch adapter refuse
  such a name as well, whatever built the account.
- `allowed` lists, per place (`local`, `ci`), the profiles that may run there. `default` names one profile per place.
- `steps` maps a step name to a profile per place. The step names are `plan`, `plan-review`, `phase`, `review` and
  `fix`, the steps winch has; `take` and the pull request are actions of winch without a model and have no
  profile, and the admission is written by winch with the approving plan review. Any other
  name is an error (`unknown key "reveiw" in steps`) instead of a step that runs on the default profile without a
  word. `fallback` is accepted and kept, not acted on yet: no step starts it, and `winch check` does not check it.
- Every profile name used in `allowed`, `default` and `steps` must be defined in `profiles`.
- Every profile name is compared with `allowed` for the place where it is used: `default.<place>` and
  `steps.<step>.<place>` must be listed in `allowed.<place>`. A `fallback` stands in for the step's own profile, so it
  must be listed in `allowed` for every place the step names a profile for, and a step that names none may not have
  one.
- The provider of a profile is any name; only a provider with a launch adapter (today `claude` and `openrouter`, see
  "Providers") can run, which `winch check` and `winch step` check when they use the profile.
- `paths.vision` names the vision file, relative to the repository root: `docs/vision.md` when it is left out or empty
  (`null`). It is a path winch reads from the default branch, so it must stay inside the repository: no absolute path
  (`/…`, `C:…`), no empty, `.` or `..` part (so no `//` and no trailing `/`), `/` between directories and never `\`,
  and no control character; anything else is an error that names the key (`paths.vision must be relative to the
  repository root, not an absolute path, got "/etc/vision.md"`). `winch step` reads the file at that path from the
  commit of the default branch the setup came from and hands it as `vision.md` to the steps whose row in `STEP_INPUTS`
  lists it: `plan`, `phase` and `fix` (docs/architecture.md, "Step inputs"). When the
  default branch has no file there, there is no vision: no `vision.md`, and the prompt says `There is no vision file:
  <path> does not exist on <ref> at <commit>, so no vision.md is given.` A symbolic link, a directory or a submodule at
  the path or on the way to it is not followed and is an error before the attempt starts (`the vision file
  docs/vision.md on origin/main at <commit> is not a regular file: docs/vision.md is a symbolic link; winch does not
  follow it`): the setup named a path that holds something else, which is a mistake to fix rather than a missing
  vision. A step whose row does not list the vision (`plan-review`, and `review`, which does not exist yet) does not
  read it, so it cannot stop them. The plan names the vision it was given: winch writes `## Vision` into `plan.md`
  with this path, or `none in repo` when the default branch has no file there (docs/architecture.md, "The plan and
  its completeness check").
- The lessons file has no key: `winch step` hands `docs/lessons.md` of the same commit as `lessons.md` to every step
  in `STEP_INPUTS` whose row lists it (of the registered steps, `plan`, `plan-review` and `phase`), so something other
  than a regular file there stops each of them.
  When the default branch has none, the prompt says `There is no lessons file: docs/lessons.md does not exist on <ref>
  at <commit>, so no lessons.md is given.`, and a symbolic link, a directory or a submodule there is an error, as for
  the vision.
- `tracker.signals` maps `ready`, `run` and `needs-human` to `{ label: ... }` or `{ status: ... }`; a signal left out
  keeps its default label `winch:<signal>`. The take refuses an item that does not carry `ready` (docs/architecture.md,
  "The take"); a taken item is not asked for it again. An item has one status, so on a tracker that carries signals
  as statuses setting `run` or `needs-human` would take `ready` away: `ready` mapped to a status while `run` or
  `needs-human` is a status is an error that names `tracker.signals.ready`; map `ready` to a label then.
  `winch run` sets `needs-human` when it stops for a person and clears it when a later run goes on past the stop; the
  take sets it for a missing field and clears it once origin holds the take (a start that finds the take in this
  clone only pushes it first, then clears the signal).
- `tracker.required-fields` lists the fields of the description an item must have before winch takes it, by the
  label its issue form gives each field: `[Context, What]`. `tracker.criteria-field` names the field the criteria come
  from, `Done when` when it is left out or empty; it is required too, whether the list names it or not. A field is the
  part of the description under a heading `### <name>`, as an issue form writes it, up to the next `#` heading of
  level 1 to 3 (a heading underlined with `===` or `---` does not count); names are compared with the white space at
  the ends dropped, each run of white space as one space and letter case ignored, every other character exactly. HTML
  comments are read as nothing. A field that is not there, or holds only white space, comments, empty fenced blocks or
  `_No response_`, is missing, and a criteria field that is there twice or holds no criterion is too; the take then asks a
  question on the item and sets `needs-human` (docs/architecture.md, "The take"). A form whose criteria field is
  labelled `Acceptance criteria` sets `criteria-field: Acceptance criteria`. Left out, empty or `[]`,
  `required-fields` lists nothing and only the criteria field is required. A value that is not a list, an entry that
  is not a string, a blank name, a name that holds a line break or another control character, a name that ends in a
  run of `#` after a space or is only `#` (a heading drops that run, so no field could have the name; `C#` is fine),
  and a name listed twice (compared as above) are errors that name the key (`tracker.required-fields must be a list of
  field names`); `criteria-field` must be a non-blank string with no control character and no such run of `#`.
  A setup written from the example of winch 0.0.1, `required-fields: [acceptance-criteria]`, now requires a field
  `### acceptance-criteria`, which no form writes, besides `### Done when`, so every item stops with a question: write
  `required-fields: []` (or the fields the form has) instead, and `criteria-field: Acceptance criteria` when the form's
  criteria field is labelled so.
- `tracker.allowed` lists who may start a run on CI, as the tracker names them: on GitHub the login of the person who
  set the `run` label, and an app as `name[bot]`, which YAML needs in quotes (`["winch-author-lab[bot]"]`). A name YAML
  would read as something other than text needs quotes as well: a login made only of digits (`["123"]`; unquoted,
  `123` is a number and an error), and `true`, `false`, `null` or `~`. Left
  out, empty (`allowed:`) or `[]`, it lists nobody, so every `winch step` on CI is refused; a value that is not a list,
  or an entry that is not a non-empty string, is an error that names the key (`tracker.allowed must be a list of names
  of the tracker's users`, `tracker.allowed[1] must be a non-empty string`). ASCII letters are compared without case
  and every other character exactly; nothing is trimmed and no `[bot]` suffix is added or dropped, so a name with white
  space at either end would match nobody and is an error (`tracker.allowed names "alice ", which has white space at an
  end and so matches nobody; write it without`). Locally the list is not consulted for a start: a person at the keyboard
  starts the run. It also lists whose `/winch answer` comments answer a question that stopped a run, on CI and locally
  (docs/architecture.md, "An answer from the item"); while it is empty, nobody's do.
- `checks` is a list of commands, each a non-empty text without a NUL character; left out, it is an empty list, and
  `checks:` with nothing after it is an error (`checks must be a list of commands, got null (leave the key out
  instead)`), as is a value that is not a list (`checks must be a list of commands`) or an entry that is empty or not
  text (`checks[1] must be a non-empty string`). After the agent of a step that changes code (`phase`, `fix`), winch
  runs each command in order with `/bin/sh -c` in the repository root, in a process group of its own, with no input
  and an environment from an allow list that holds no token or key (docs/architecture.md, "The write boundary, the
  checks and the change", names each variable), and stops at the first command that does not exit 0 within
  `limits.check-seconds`. Checks may only read: a path that is not ignored and that a check added, changed or removed
  makes the checks red even when every command exited 0, and the paths are named on stderr and in `checks.txt`;
  writing to ignored paths (a build directory, a cache) is fine. The step's change is committed only when every command
  exited 0 and no check changed a path that is not ignored. A step that changes code does not start when the list is
  empty: `the step phase changes code, and winch commits its change only after the
  checks pass, but .winch/setup.yaml on origin/main at <commit> lists no checks`. `plan` needs no checks. Of the steps
  this winch registers, `phase` and `fix` change code: their rules act through their rows (docs/architecture.md, "The
  write boundary, the checks and the change"). A command that exits 126 or 127 (the shell cannot run or find it),
  cannot be started, or whose shell a signal winch did not send ended, is no red check of the step's change: the run
  stops without using a fix attempt, and the stop names the command
  (docs/architecture.md, "The phase step"). The checks run code the agent wrote, as the user who runs winch: they are not a sandbox, and they do not run
  on CI yet.

  `.winch/` holds the files winch writes (the setup, the program, the item folders); keep it out of every formatter
  and linter a check runs, as `"!.winch"` in `files.includes` of `biome.json` does, or a check can change or refuse
  winch's own files and stop the step. `winch check` warns when a Biome configuration has no such exclusion.

  The agent of `phase`, `review` and `fix` gets a shell that may run each command of `checks` exactly as written,
  with one permission rule `Bash(<command>)` for each (docs/architecture.md, "Launch adapter"); the agent of `plan`
  and `plan-review` gets no shell. Arguments added to a command, another command that needs approval, and a chain
  with one are refused (a chain after `;` of a command that needs no approval is not: below). A command whose text
  holds `(`, `)`, `,` or `*`, or ends in `:`, gets no rule, because Claude Code reads `,` and `*` as the syntax of a
  list of rules or of a rule (measured in issue #42: a comma between two rules, `*` in a trailing `:*`) and may read
  `(`, `)` and a trailing `:` so too (not measured, except that the rule `Bash(npm run lint:)` written by hand refused
  `npm run lint -- --fix`: pull request #57, "How verified", row 17b); one that holds `\` gets none as a precaution
  (how Claude Code reads it was not measured), and neither does one that holds a control character or line break.
  That attempt's agent cannot run it, stderr says so once
  (`winch step: the agent of this attempt cannot run the check "<command>": ...`), and winch still runs it itself
  after the agent of `phase` and `fix`. To let the agent run such a check, put it in a script and list the
  script (`npm run check`, `make check`). The verdict is never the agent's: only winch's own run of the checks
  decides whether `phase` or `fix` is green.

  An empty `checks` gives the agent of `phase` no command it may run, and no shell at all: a shell without a rule
  would still run what Claude Code needs no approval for. `phase` and `fix` do not start then, because a step that
  changes code does not start without checks (the refusal above); `review` starts, and its agent has only the file
  tools. A `checks` that is not empty but whose every command gets no rule (`checks: ["node --test
  test/*.test.ts"]`) is another case: `phase`, `review` and `fix` start, their agent has no shell and cannot run the
  tests the item is about, stderr says so once for each check, and winch still runs the checks after the agent of
  `phase` and `fix`. Put such a command in a script and list the script, as above.

  The shell's rule is a guard rail, not a boundary: a command that needs no approval (`id -un`) runs without a rule,
  and so does a chain after `;` of such a command (`npm run check; id -un`); whatever a check starts runs as the user
  who runs winch, with that user's files, the agent's environment (the provider key of a `secret:NAME` account among
  it) and the network; the agent's own tests are such code. In this stage that exposure is accepted; a separate user
  for the run is a gate before winch runs in a repository other than its own.
- `limits` has `rounds` (a whole number of at least 1), `fix-attempts` (a whole number of at least 0), `budget-usd`
  (a positive number of US dollars) and `check-seconds` (a whole number from 1 to 2147483, default 600; Node's timers hold no longer delay): the time each
  command of `checks` may run before winch stops its process group and counts it red. `check-seconds` is the one key of
  `limits` with a default, so that a command that never ends cannot hold a run for good; left empty it takes the
  default too. `winch step` compares the item's known cost in its execution record with
  `budget-usd` before every step and refuses the step at or above it: exit 1, the reason on stderr, and `stopped` in
  the record of the working tree; the check is made again on each start, so a higher budget lets the next step run.
  Inside `winch run` that refusal stops the run for a person: the record with `stopped` is committed and pushed, an
  event comment is posted on the item and `needs-human` is set. `winch run` asks `rounds` before the answer to a
  review's request for changes and before a new round, for the plan review loop and the code review loop each on its
  own: with `rounds: 3` the third `request-changes` of either loop stops the run. The plan review (#40), the
  code review (#45) and the fix (#46) are built, so `rounds` limits both loops; a `request-changes` of the code review
  with a round left sends the run to `fix` and back to `review`.
  `fix-attempts` is how many more attempts a failure gets that its step lists as the agent's to repair; today that is
  the incomplete plan of `plan` (`incomplete-plan`), the review winch cannot count of `plan-review`
  and of `review` (`invalid-review`), the red checks of a phase (`checks-failed`), and of a fix its red checks, an
  answer missing or refused in `review.md` (`invalid-review`) and a `review.md` left as it was (`stale-artifact`),
  inside `winch run`. A phase's count is kept in
  the execution record (`phases[].fixAttempts`), and the count of the fix of a code review round in its round
  (`rounds.codeReview[].fixAttempts`), and committed by the stop when it is used up, so a later run attempts that
  phase or that fix once and stops again at its first failure of that kind until `fix-attempts` is raised; a run that ends between two
  attempts without a stop leaves the count in that clone's working tree, and a run in another clone counts from the
  branch's, or from zero when no stop committed the count. Checks that cannot run at all (exit 126 or 127, not
  started, their shell ended by a signal winch did not send) stop the run without using a fix attempt.
  Details: docs/architecture.md, "Limits", "The phase step" and "winch run".

  A key left out, or left empty, sets no limit, for each of `rounds`, `fix-attempts` and `budget-usd`; they have no defaults. `winch run` does not
  start without `rounds` and `fix-attempts`: it ends with exit 1 before its first station and a sentence that names
  the key and `.winch/setup.yaml`, without a stop, because without them a loop of the run has no end. `winch step`
  does not ask for them. Why "no limit" and not a
  refusal: a setup without `limits` ran its steps before the limits were acted on, and a refusal would stop it at its next step with no limit reached;
  `fix-attempts: 0` already says "no fix attempt", so an empty value needs a meaning of its own; and one meaning for
  all three keys is one thing to remember. A run with an API key on CI and no `budget-usd` therefore has no budget:
  set one there. A `budget-usd` of 0 is not "refuse every step" but an error of the setup
  (`limits.budget-usd must be a positive number`), so even the first step of an item, whose known cost is 0, does not
  start until it is fixed.

  What changes for a setup that already carries `limits`: before #35 its values were validated and nothing else. Now
  `budget-usd` refuses the next step of every item whose known cost is at or above it, also an item that passed it
  before; raising the value lets the step run. `rounds` and `fix-attempts` are acted on by `winch run` (#37), which no setup
  ran before, and `winch run` needs both.

- `reviewer` says whether the code review on CI is binding (#67): `reviewer.weight` has `local` and `ci`, each
  `advisory` or `binding`, and the **default is `advisory` in both places**, so a setup without the section keeps the
  advisory comment of #45. `weight.local: binding` is an error: a local review never counts toward the merge, which a
  person decides. `weight.ci: binding` needs `reviewer.identity`, the account whose native review of the pull request
  counts, as the code host names it: on GitHub a GitHub App's account is `<slug>[bot]` (`"winch-reviewer[bot]"`, in
  quotes in YAML), and `app:<slug>`, the form the example of winch 0.1.0 documented, is read as `<slug>[bot]`. An
  identity with white space, a control character or another `:` is an error; an unknown key in the section, or in
  `weight`, too. What binding does (docs/architecture.md, "The binding review on CI"): the review job's agent writes
  `review.md` and no advisory comment; `winch publish-review <item-ref> <review-file>`, run with the reviewer's token,
  checks the pull request and publishes the verdict as a native review of its head; and `winch run` on CI takes the
  verdict from the pull request, never from `review.md`, and waits (exit 0) while none is published; a head pushed
  after a committed request for changes is reviewed again in a new round, which counts toward `limits.rounds`, and a
  pull request from a fork or into another branch than the default one fails the run. On CI the reviewer has no
  shell whatever the weight, and gets the required checks' result instead.

  What changes for a setup that already carries `reviewer`: before #67 it was kept and not acted on. A setup copied
  from the example of 0.1.0 holds `weight: { local: advisory, ci: binding }` with `identity: app:winch-reviewer`, so
  its review on CI becomes binding: a run on CI waits after each review until `winch publish-review` has published the
  verdict, which needs the publishing job (#76). Until a target repository has that job, set `ci: advisory` (or drop
  the section) to keep the advisory comment. The example (`setup.example.yaml`) shows `ci: advisory` for that reason,
  with the binding line in a comment.

- `merge` says who merges the pull request of an approved item (#68): `manual`, the **default** also when the key is left
  out, or `auto`. Any other value is an error that names the key, `merge:` with nothing after it included.

  With `manual` a person merges, and after a binding approve winch says so in one comment on the pull request. With
  `auto` winch asks the host to merge exactly the approved commit, with squash, when all of this holds: the binding verdict
  for the head is `approve`, which needs `reviewer.weight.ci: binding` and a run on CI; the required checks of the head are
  green; the item's files mark nothing as not checked; nothing is open for a person; the change touches no path that
  `person-merges` (below) lists; the item's description is the one `requirements.md` was taken from, or a `keep` committed before
  the review names it (#179); winch's account may not bypass the branch's rules. winch asks for no bypass of the
  host's rules. When something is missing, or the host refuses, nothing is merged and one comment on the pull request
  says what is missing or that the host refused. `auto` without a binding review is no error: every approve then gets that
  comment, also of a local run. An item whose plan has a condition `check: human` or `check: agent-product` is always merged
  by a person, and so is a change that adds, moves or removes a submodule, whatever `person-merges` lists (#186). The merge commit gets the item's title and the pull request's number, with every `[` and `]` of the title
  left out when it holds a skip marker such as `[skip ci]`, and a fixed message of winch's own; the title and body of the
  pull request do not reach the default branch through it. Details: docs/architecture.md, "The merge after an approve".

  **To keep winch from merging** while `auto` is on. What lasts: `needs-human` on the item, set when no review runs or
  follows (a step that completes takes an earlier one off); for every item, `merge: manual` on the default branch. What does
  not last: dismissing the reviewer's approve holds only until the next review approves, because the next run reviews the
  same head again and the run after it merges. A person's request for changes stops winch only through the branch rule:
  winch reads the verdict of `reviewer.identity` alone, and GitHub refuses the merge where the rule requires approvals.

  What `auto` needs from the repository, all of it made by its owner. winch makes none of it, and reads of it only whether its
  token may bypass the rule:
  - A branch rule on the default branch with at least one required check, a branch protection rule or a ruleset. winch
    reads the names of both (`requiredCheckNames`), and a required check that has not reported on the head is named
    `has not reported` in its comment and keeps it from asking for the merge. Without a rule winch finds no required
    check, and the condition never holds. `winch run <item> --wait-checks` ends with exit 6, writing nothing, while the
    required checks are the only condition missing, one runs or has not reported and each of the others is `success`;
    the caller starts it again, as the template's job `run` does. The name of a required check is written in the rule
    exactly as the workflow reports it, capitals included: winch compares the two names exactly, and "`Check` has not
    reported" beside a green `check` is the sign that the two differ.
  - In the same rule one required approval, and the dismissal of stale approvals on a push.
  - A token that cannot bypass this rule: winch's account has no admin rights on the repository, or the rule applies to
    administrators too ("Do not allow bypassing the above settings"), and it is on no bypass list of a ruleset. GitHub's
    documentation: "By default, the restrictions of a branch protection rule do not apply to people with admin permissions to
    the repository or custom roles with the "bypass branch protections" permission in a repository", and a ruleset can grant
    the bypass to an app. The rule is what stops a merge for a rule winch cannot read: GitHub then refuses, and winch
    says so. Before it asks for the
    merge, winch reads GitHub's `viewerCanMergeAsAdmin` and merges only when that is `false`. Not measured: the value `true` on a
    live host; whether it covers the bypass list of a ruleset, so keep winch off that list yourself; and an administrator
    whom the rule does not include, for whom winch may then never merge, also when every check is green.
  - Squash merges allowed, and no merge queue on the default branch: GitHub's endpoint does not merge into one.
  - A token that is not the workflow's own `GITHUB_TOKEN`. GitHub's documentation: "When you use the repository's `GITHUB_TOKEN`
    to perform tasks, events triggered by the `GITHUB_TOKEN` will not create a new workflow run", and of the `pull_request`
    event: "Other `pull_request` activity types (such as `labeled`, `edited`, or `closed`) do not create workflow runs"
    (<https://docs.github.com/en/actions/concepts/security/github_token>, "When `GITHUB_TOKEN` triggers workflow runs"). A merge made
    with it would start no check on the default branch and no job on the closed pull request, so `winch close` would not run and nobody would
    hear of a default branch that turned red. Use the token of the author's GitHub App. The merge needs `contents: write`
    (<https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps>, 'Repository permissions for
    "Contents"'), the comment `pull-requests: write`, and the reads what "What publishing needs" lists for the review on CI.
    winch does not check which token it got.

  The rules are a second guard, never the only one. This repository has seen GitHub stop enforcing the branch rules of a
  private repository while the account's payment failed: a pull request without a review and without checks then read as
  ready to merge. So winch reads the verdict and the checks itself, right before it asks, and leaves no merge armed for a
  commit pushed later.

  What changes for a setup that already carries `merge`: before #68 it was kept and not acted on, whatever it held. Now a value
  other than `manual` and `auto` is an error, and `auto` acts as above.

- `person-merges` is a list of paths that a person merges also with `merge: auto` (#177). Left out or `[]`, nothing
  changes. These places are the repository's own rule, not winch's: in another repository `templates/` is ordinary code,
  so the setup, which winch reads from the default branch and no step may change, names them. The list of
  this repository, should its `merge` be `auto`, must hold `.github/workflows/`, `.claude/`, `.codex/`, `.winch/`, `templates/`,
  the three `CODEOWNERS` places and `package.json`.
  - A path is relative to the repository root and covers the path itself, everything below it, and a name on the way to
    it (`.github` for `.github/workflows/`). Letter case does not count, for the entry and for the path. A `/` at the end
    of an entry is optional.
  - An entry is a whole file or directory. A file of which only a part matters is listed whole: `package.json` is listed
    for its version, so a new dependency waits for a person too.
  - Refused, each with the index and the entry (`person-merges[0] …, got "…"`): an entry that is not a non-empty text;
    white space at its start or end; a `*` anywhere, because an entry is not read as a pattern and a directory already
    covers everything below it; and a path that is not inside the repository (absolute, with `\`, with an empty, `.` or `..`
    part). `person-merges:` with nothing after it is an error that says to leave the key out instead, and so is anything
    but a list. Only the form is judged: that the path exists is not checked, so a typo in a name is not found. A path may
    be listed because it must never appear (`docs/CODEOWNERS`). The list is checked whatever `merge` says.
  - With `merge: auto` and a list that is not empty, a change that touches a listed path is not merged by winch: one
    comment names the entries it touches, and a person looks at the change and merges. The change is the one the
    publishing guard compares: from the merge base with the default branch to the head, both names of a rename, without
    the item's own folder. Whatever the change is (new, changed, deleted, renamed) it touches the entry. The reviewer's
    approve is still published and still satisfies the branch's rule; only winch's own merge stops. With `merge: manual`
    the change is not compared. The write boundary and `RESERVED_PLACES` are not changed by this key.

  **Update the program first.** A winch that does not know this key refuses the whole setup, with
  `unknown key "person-merges" in the top level`, and then every run stops. So update the program, in every place that
  runs it (the pinned `.winch/bin/winch.mjs`, the workflow, a local install), and add the key then or in the same change.

- `metrics` has one key, `ci`: where the journal of the attempts made on CI is collected (#71). `winch-metrics`, the
  **default** also when the section or the key is left out, is the branch of that name on `origin`; `file` is only the file
  `.winch-metrics/journal.jsonl` in the job's clone, which goes away with the job. Any other value is an error that names
  the key. Outside CI the journal is always that file, and winch neither reads nor writes the branch.

  In plain words, for the owner of a repository that runs winch on CI:
  - **The default creates the branch `winch-metrics`** on `origin` on the first run on CI, and adds two commits to it for
    each attempt.
  - **`metrics: { ci: file }` turns it off**: no branch is written, and the metrics comment then shows the rows of one job
    only, as outside CI.
  - **Everyone with read access to the repository can read the records**, in a private repository too, and in a public
    one everybody: the cost, the tokens, the times, the model and the outcome of each attempt on CI, with its item, step
    and the cause of a failure (docs/architecture.md, "Metrics journal", lists every field). The metrics comment on the
    pull request shows cost, times and models either way, and the job summary the cost.
  - **A rule that forbids deleting `winch-metrics` is advised**: the branch stays until a person deletes it, and a deletion
    loses the journal of every earlier run.

  What the branch needs: the push goes through the clone's credentials, as that of `winch/*` does ("What publishing
  needs"), with `contents: write`; a branch rule or ruleset must let that identity create `winch-metrics` and push to it
  directly. A rule against force pushes does no harm: winch never forces. Where the push is refused, the step goes on and
  stderr names the records that are missing. Each commit's message ends in `[skip ci]`: a push with a personal token or a
  GitHub App's token starts workflows, and in a repository whose workflow starts on every push each attempt would start
  CI twice.

## Who may start a run on CI

On CI, before it resolves the profile, builds the code host, touches the item branch or starts an agent, `winch step`
reads the item and refuses the start unless the item carries the `run` signal now and the one who set it is listed in
`tracker.allowed` of the setup on the remote's default branch; a list on the item's branch or in the working tree does
not count. Two reads decide: the item as read (on GitHub, the labels the issue carries) says whether the signal is set,
and the tracker's history (on GitHub, the issue's `labeled` and `unlabeled` events) says only who set it, so a history
that names a setter of a signal the item does not carry starts nothing. The start is also refused when the item is
closed, when it carries the signal but the history names no setting of it, when the tracker names nobody (GitHub shows
a deleted account as `ghost`, which counts as nobody), and when the origin cannot be read.

A refusal exits 1 with the reason on stderr and posts one event comment of the kind `question` on the item. The
comment always names the reason, the setup's ref and commit, and what to do: a listed person removes the signal and
sets it again, or sets it when it is not set (the one who set it last counts). When the tracker gave an origin it also
names who set the signal and when, and when the list is what refused it says that adding that name would let the start
through. Nothing else is left: no journal entry, branch, push or pull request. Every refused run posts its own comment.
Details: docs/architecture.md, "Who may start a run on CI".

## Providers

`winch check` and `winch step` take the launch adapters from one table (`src/launch/adapters.ts`), so they agree on
which providers can run. Both adapters start the `claude` command with the same arguments and read the same result;
they differ only in the agent's environment (docs/architecture.md, "Launch adapter").

Both need the `claude` command on `PATH` whatever the account; `winch check` looks for it ("winch check").

- `claude`: Claude Code against Anthropic's API. The account is `subscription` (locally only, with `claude` on
  `PATH`) or `secret:NAME`, whose value reaches the agent as `ANTHROPIC_API_KEY`, or under its own name when `NAME` is
  `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_AUTH_TOKEN`.
- `openrouter`: Claude Code through the OpenRouter gateway, supported with Claude models only. `model` is passed to
  Claude Code as it is written; OpenRouter's id (`anthropic/claude-haiku-5.5`) and Claude Code's
  (`claude-haiku-5-5`) both worked when measured. The account must be `secret:NAME` with `NAME` holding an OpenRouter
  key; what `NAME` is called does not matter. The key reaches the agent as `ANTHROPIC_AUTH_TOKEN`, with
  `ANTHROPIC_API_KEY` empty and `ANTHROPIC_BASE_URL` set to `https://openrouter.ai/api`, a constant in the code that
  neither the setup nor the environment can change. A `subscription` account is refused, locally and on CI, by
  `winch check` and `winch step` with one reason (`Claude Code through OpenRouter takes only a secret:NAME account
  that holds an OpenRouter key, never a subscription`), and the adapter never starts one. The cost of an attempt is
  the figure Claude Code reports (`total_cost_usd`, cost source `reported`); winch neither reads nor compares
  OpenRouter's own figure. In the measurements of 2026-12-04 and 2026-12-05 (Claude Haiku 5.5) the key's usage at
  OpenRouter rose by exactly the sum of the reported costs; no other model was measured.
- Any other provider, `codex` included, has no launch adapter: a profile that uses it fails `winch check` and
  `winch step` with `profile "cx-review" uses provider codex, which has no launch adapter`.

## Profile resolution

`resolveProfile(setup, step, place)` returns the profile from `steps.<step>.<place>` when it is set, otherwise
`default.<place>`. The result must be listed in `allowed.<place>`; validation already refuses a setup where it is not,
and `resolveProfile` refuses it again, whether it comes from the step or from the default.

## winch check

`winch check` reads the setup with `loadSetup()`, without fetching, from the repository in the current directory, and
for the place it runs in (CI when `GITHUB_ACTIONS` or `CI` is set and non-empty, otherwise local) answers for every
profile a step would use there: for each of `plan`, `plan-review`, `phase`, `review` and `fix` it resolves the profile
as `winch step` does ("Profile resolution"), and it checks each profile once. Its provider must have a launch adapter,
or the check fails with the reason `winch step` gives (`profile "cx-review" uses provider codex, which has no launch
adapter`); then its account, by the rule `winch step` uses too:

- an account the provider's adapter never starts is refused with the adapter's reason, wherever the check runs
  (`subscription` with `openrouter`);
- `secret:NAME` is confirmed when the variable `NAME` is set and non-empty;
- `subscription` is confirmed only locally, and only when the provider's command is on `PATH` (`claude` for
  `claude`); a provider without a known command cannot use a subscription. `codex` has a known command but no launch
  adapter yet, so a `codex` profile fails on the launch adapter first.

Last, whatever the account, the command the adapter starts (`claude` for `claude` and `openrouter`, the adapter's
`command`) must be on `PATH`. For a `subscription` the account rule above accepts (locally, with `claude`), that rule
has already looked for it, so `winch check`, and `winch step` before the launch, refuse with that rule's reason (`the
command claude for provider claude is not on PATH`); where the rule refuses a subscription (on CI, or with
`openrouter`), nobody looks for the command and nothing starts. For `secret:NAME` the check fails with the reason the launch gives (`claude is not on PATH`): `winch step`
looks for the command of a `secret:NAME` account only when it launches the agent.

The output has one block per profile: `Default profile:` when it is `default.<place>`, else `Profile:`, with its
provider, model and effort; `Steps:` with the steps that would use it; `Account:`; and `Can start without a human:`
with `yes` and what was confirmed (`yes, OPENROUTER_API_KEY is set and claude is on PATH`), or `no`. The default
comes first when a step uses it, then the other profiles in the order of the steps that use them. After the blocks,
`winch check` prints one `Warning:` line on stdout when `biome.json` (else `biome.jsonc`) at the root of the commit the
setup was read from, never the working tree, does not leave `.winch/` out of `files.includes` (a file `JSON.parse`
cannot read counts as not leaving it out; no such file, no warning); a warning never changes the exit code or stderr:

```
Place: ci
Setup: .winch/setup.yaml from origin/main at <commit>
Default profile: opus-api (provider claude, model claude-opus-5-5, effort high)
Steps: plan, plan-review, phase, fix
Account: secret:ANTHROPIC_API_KEY
Can start without a human: yes, ANTHROPIC_API_KEY is set and claude is on PATH
Profile: or-review (provider openrouter, model anthropic/claude-haiku-5.5)
Steps: review
Account: secret:OPENROUTER_API_KEY
Can start without a human: no
```

Decisions for several profiles (issue #21):

- One block per profile, not per step: what can start is decided by the profile, so five steps on one profile are one
  answer, and `Steps:` still says which steps a `no` stops. A default no step uses (every step names its own profile
  for the place) is neither shown nor checked, because no step starts it.
- The check exits 1 when any one profile a step would use cannot start, with one line `winch check: <reason>` on
  stderr for each such profile, in the order of the blocks (before them a step whose profile cannot be resolved, such
  as one that falls back on a `default.<place>` that is not set), and a reason two profiles share once. `winch run`
  may reach every step (`fix` after a request for changes), so a profile that cannot start stops the run at its step,
  after the steps before it have run and cost money; the check is there to say before the run that it would not get
  through without a human.
- `steps.<step>.fallback` does not count: no code starts a fallback yet ("Schema version 1"), so a `no` for it would
  refuse a run that can start, and a `yes` would confirm nothing that runs. When a fallback is acted on, the check has
  to take it up with it.

`winch check` checks the form of `tracker.allowed` with the rest of the setup (a value that is not a list of names
makes it exit 1), but it does not look at who is listed and asks the tracker nothing: it says whether the profiles
can start, not who may start them, so it passes on CI with an empty list that makes every `winch step` there
refuse.

The command never calls a model and never checks whether a key is valid or has credit left. It runs git with its own
environment, as `winch step` does. It exits 0 when every profile a step would use is confirmed, and 1 with the reasons
on stderr otherwise, including when the setup cannot be read or is invalid (an account that names `GITHUB_TOKEN`
included), a profile is not allowed for the place, a step would use `default.<place>` and it is not set, the working tree
or the git directory is not the clone's own (above), or git cannot read `biome.json` or `biome.jsonc` of that commit.

## Maintaining this repository

A user of winch in another repository needs nothing of this section.

### The approve script

In this repository an ordinary item pull request is approved without the owner (#99). The leading session runs
`.github/workflows/review-approve.ts` from a copy the owner installs outside every working clone, and that copy is
the only command the leading session's host lets start `review.yml`:

```text
/usr/local/libexec/winch-approve/review-approve.ts <pr> <sha> <body-file> <sha256 of the body file>
```

It takes these four arguments and nothing else, so no argument can choose the repository, the ref, the verdict or
`approve-owner-reserved`. In order, it:

1. reads the body file once, without following a link, and refuses unless its sha256 is the one given;
2. refuses unless its copy and the copy of `review-guard.ts` beside it are, byte for byte, the files on `main`
   (read through the contents API);
3. runs the guard of `review.yml` with `approve-owner-reserved` off and the token of `gh auth token`, so it refuses
   what the workflow would refuse: a sha that is not the head, a head behind `main`, a required check that is not
   `success` on the sha, an owner-reserved path and a version change;
4. starts `review.yml` on `main` with `verdict=approve`, the bytes it hashed as the body and `approve-owner-reserved`
   `false`.

A pull request that changes an owner-reserved path or the package version stays with the owner, who approves it with
the command file (`gh workflow run review.yml` with `approve-owner-reserved=true`) and merges it by hand. The script
names the matched files and never tells its caller to set that input.

`review.yml` does not rely on the script: its guard refuses an approve on a sha that is not the head, on a head
behind the default branch (`behind_by` of the comparison above 0), and on a head where a check the default branch
requires is missing or not `success`. The required checks are those of the branch protection (`check` of GitHub
Actions, app 15368) and of the active rulesets (`guards`), read on every run; the check runs and commit statuses are
read with the job's own token (`checks: read`, `statuses: read`), so the reviewer app keeps its permissions.

The owner installs the copy with one command from a clone of this repository (`<clone>` is its path). Whoever can
write a parent can replace the directory, so before it writes anything the command checks `/`, `/usr` and
`/usr/local`: each must be a directory, not a link, owned by root and writable by neither its group nor others, and a
path `find` cannot read refuses. Only then does it extract the archive into a temporary directory that is removed on
every exit and is not in the caller's temporary folder: `mktemp -d` runs as root under `sudo`, so on macOS it takes
root's own temporary folder (`_CS_DARWIN_USER_TEMP_DIR`) ahead of `TMPDIR`, and on Linux it takes `/tmp`, since
`TMPDIR` is unset first for a `mktemp` that honours it (GNU). The command then refuses unless both files are in it,
makes `/usr/local/libexec` if it is missing and checks it the same way, and refuses a copy directory that is a link or
holds anything but the two files. Afterwards the directory and both files belong to root and root's own group (`id -gn root`: `wheel` on macOS and the BSDs, `root` on Linux), the files have mode 0555 and the directory 0755, and the command shows them and their
sha256:

```sh
git -C <clone> fetch origin && git -C <clone> archive origin/main .github/workflows/review-approve.ts .github/workflows/review-guard.ts | sudo sh -c 'set -eu; unset TMPDIR; u=root; g=$(id -gn "$u"); p="/ /usr /usr/local"; l=/usr/local/libexec; d=$l/winch-approve; w=.github/workflows; chk() { bad=$(find "$@" -maxdepth 0 \( ! -type d -o ! -user "$u" -o -perm -g+w -o -perm -o+w \) -print); test -z "$bad" || { echo "refused: not a directory only $u can write: $bad" >&2; exit 1; }; }; chk $p; t=$(mktemp -d); trap "rm -rf \"\$t\"" EXIT; tar -x -C "$t"; for n in review-approve.ts review-guard.ts; do test -f "$t/$w/$n" || { echo "refused: the archive holds no $w/$n" >&2; exit 1; }; done; test -d "$l" || install -d -o "$u" -g "$g" -m 0755 "$l"; chk "$l"; if [ -e "$d" ] || [ -L "$d" ]; then chk "$d"; bad=$(find "$d" -mindepth 1 \( ! -type f -o \( ! -name review-approve.ts ! -name review-guard.ts \) \) -print); test -z "$bad" || { echo "refused: $d holds more than the two files: $bad" >&2; exit 1; }; else install -d -o "$u" -g "$g" -m 0755 "$d"; fi; for n in review-approve.ts review-guard.ts; do install -o "$u" -g "$g" -m 0555 "$t/$w/$n" "$d/$n"; done; chk "$d"; ls -ld "$d" "$d/review-approve.ts" "$d/review-guard.ts"; shasum -a 256 "$d/review-approve.ts" "$d/review-guard.ts"'
```

A change to `review-approve.ts` or `review-guard.ts` on `main` means the owner installs the copy again by hand with
the same command; until then the script refuses every approve and prints the command.

The host rule is the one line `"Bash(/usr/local/libexec/winch-approve/review-approve.ts *)"` in `permissions.allow`
of the leading session's user settings, written by the owner outside this repository. It names the copy by its
absolute path and nothing else; whether the host then refuses `gh workflow run review.yml`, `gh api` and `node` is to
check on the first run (below). It is a guard rail, not a boundary.

What stays unprotected:

- The owner and the leading session start runs under one GitHub account, so `review.yml` cannot tell which of them set
  `approve-owner-reserved`. Only the host rule keeps the session from setting it: anything that brings the owner's
  token to GitHub another way (`gh` named by another path, `sh -c`, `curl` with the token of `gh auth token`, a
  browser) can approve the owner's own pull request that changes an owner-reserved path or the version.
- The copy is root-owned, but it starts through `/usr/bin/env node` and takes its token from the `gh` on `PATH`. A
  session that can put its own `node` or `gh` earlier on `PATH`, or set `NODE_OPTIONS`, runs its own code under the
  rule.
- The conditions hold at the approval, not at the merge. `main` can move after the approve; GitHub does not dismiss
  the approval then, and the explicit squash of the reviewed head lands on the new `main` without a run on the
  result, since the ruleset's `strict_required_status_checks_policy` is `false` (read on 2026-12-10).
- The body's sum shows that the body did not change between its hashing and the start, not who wrote it.

To check on the first run, since none of it is measured yet:

- that the host rule lets the script through;
- that the host still refuses a bare `gh workflow run review.yml …`, and the script started behind `NODE_OPTIONS=…` or
  `PATH=…`;
- whether GitHub answers the start with 200 and the run, or with 204;
- at the first install, that `sudo getconf DARWIN_USER_TEMP_DIR` names a folder owned by root, where `mktemp -d` makes
  the temporary directory on macOS.
