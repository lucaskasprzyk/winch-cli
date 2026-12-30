# Architecture

## Overview

`winch` is a Node command-line program written in TypeScript. It answers `--version` with the version from
`package.json` and `--help` with usage, checks whether every profile a step would use can start (`winch check`), runs
one step for one item in a fresh agent process (`winch step <step> <item-ref>`; the command line runs only `plan`), and
runs the steps of one item one after another (`winch run <item-ref>`, below).
`--help` anywhere in the arguments prints usage and exits 0, so `winch step plan --help` runs no step. Any other
arguments print usage to stderr and exit 2, among them an argument after the command that starts with `-`: no step
name or item reference does, so it is an option winch does not have. `winch step` publishes what an attempt leaves: it commits on the
item's branch, pushes and writes its comments; the item's pull request opens once, after the last phase, as winch's
action `pull-request` in a run ("The pull request after the last phase", below). Both commands take an item before its
first step ("The take", below): nothing starts on an item nobody accepted, and what the steps are held to is fixed at
the take. The tool is work in progress: every station `winch run` walks is built (`take`, `plan`, `plan-review`,
`phase`, the action `pull-request`, `review` and `fix`), so a run that nothing else stops or makes fail takes the
item, plans it, has the plan reviewed, carries out the phases of the admitted plan, opens the pull request, has the
change reviewed, answers each request for changes with a fix that is reviewed again, and ends with exit 0 when a
review approves. After the merge, `winch close <item-ref>` does what is left to do ("The close step", below).

## Components

| Component        | Path                       | Responsibility                                                                                                                                                  |
| ---------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| entry point      | `src/cli.ts`               | Calls `run()` with the process arguments and stdout/stderr writers, and sets the process exit code                                                              |
| run              | `src/main.ts`              | Parses the arguments, writes output through the `Io` writers it is given (stderr through the guard below), returns the exit code                                |
| workflow command | `src/workflow-commands.ts` | Takes a line of stderr that starts with `::` apart, so that the runner of GitHub Actions reads no workflow command from it                                      |
| version          | `src/version.ts`           | Imports `package.json` and exports its `version`                                                                                                                |
| metrics          | `src/metrics.ts`           | Appends the start and the end of each step attempt to the metrics journal and reads attempts back                                                               |
| metrics branch   | `src/metrics-branch.ts`    | On CI: takes the journal's records to the branch `winch-metrics` on origin, reads the item's attempts back, writes the job summary                              |
| metrics report   | `src/metrics-report.ts`    | Summarises one item's attempts and builds the summary as comment content                                                                                        |
| content          | `src/content/`             | `model.ts` is the comment content model; `markdown.ts` is the one Markdown renderer of every comment body                                                       |
| setup            | `src/setup.ts`             | Reads `.winch/setup.yaml` from the remote's default branch, validates schema version 1, resolves a step's profile for a place                                   |
| check            | `src/check.ts`             | Decides whether every profile a step would use in the current place can start without a human; backs `winch check`                                              |
| git              | `src/git.ts`               | Runs git for the other modules and keeps git's own error text in the errors it raises; finds the repository root                                                |
| step             | `src/step.ts`              | `winch step`: setup from the remote, item branch, one agent attempt, the artifact checks, the journal, publishing, comments                                     |
| run              | `src/run.ts`               | `winch run`: the loop over the stations of one item, each attempt through the code `winch step` runs                                                            |
| stations         | `src/stations.ts`          | The graph as a table: for each station what runs it, when it is done from the item branch, and what follows                                                     |
| stop             | `src/stop.ts`              | The one stop of a run: the record with `stopped` committed and pushed, the event comment, `needs-human`                                                         |
| close            | `src/close.ts`             | `winch close`: the mark of a merged item on origin, what is left to do after the merge, the tested-tree step, the checks of the merge commit                    |
| take             | `src/take.ts`              | The take: the `ready` refusal, the required fields, `requirements.md` written once, its commit and push, its own stop                                           |
| fields           | `src/fields.ts`            | The description as text: its `### ` fields, the criteria of a field, the links of the description                                                               |
| step inputs      | `src/inputs.ts`            | The attempt's temporary directories and their one removal; the input files from the default branch and from later items                                         |
| start permission | `src/start-permission.ts`  | On CI: whether the one who set the item's `run` signal is listed in `tracker.allowed`, and the refusal's event comment                                          |
| item branch      | `src/item-branch.ts`       | Finds or creates the item's branch `winch/<ref>-<slug>` and puts the working tree on it before the agent runs                                                   |
| record           | `src/record.ts`            | The execution record: its versioned JSON format (writes version 4, reads 1 to 4), the counters                                                                  |
| limits           | `src/limits.ts`            | Whether the budget lets a step start, and whether one more review round, or fix attempt of a phase or of a code review round's fix, may start, from the record  |
| own files        | `src/files.ts`             | Writes and reads winch's own files only through real directories, never through a symbolic link                                                                 |
| publish          | `src/publish.ts`           | Commits exact bytes on the item branch, pushes it, and builds the state comment and the opened event                                                            |
| pull request     | `src/pull-request.ts`      | The action `pull-request`: the body from the item's files (cut to the host's limit), the pull request, its link, event and metrics comment                      |
| metrics comment  | `src/metrics-comment.ts`   | Where the record's counters and the journal's attempts meet: the metrics comment and the job summary                                                            |
| GitHub client    | `src/github/client.ts`     | The REST calls both GitHub adapters share: the token, no redirects, error text, checking a URL in an answer                                                     |
| token            | `src/github/token.ts`      | The known end of the run's GitHub token, the first 401 to a token that worked, and the time set aside for a station                                             |
| code host        | `src/host/`                | `contract.ts` is what the core asks of the host of pull requests; `github.ts` does it on GitHub                                                                 |
| step table       | `src/steps.ts`             | Declares each step's skill, artifact, scope, reader and retried causes, its input files, phase and round, its rules (`STEP_RULES`); finds a skill's text        |
| boundary         | `src/boundary.ts`          | Whether a changed path lies inside a step's boundary: the row, the reserved places, links, `Decision:` lines                                                    |
| change           | `src/change.ts`            | The agent's change against the attempt's start, the tree with it, its diff, and putting paths back to a commit                                                  |
| checks           | `src/checks.ts`            | Runs the setup's checks, each in a process group with a time limit and an environment from an allow list                                                        |
| unfinished       | `src/unfinished.ts`        | Keeps `failed-attempt.patch` and `checks.txt` of an unfinished attempt in the git directory for the next one, and `refused-artifact.txt` for a person           |
| launch           | `src/launch/`              | `contract.ts` is what the core asks of a provider; `claude.ts` runs Claude Code; `adapters.ts` is the one adapter table                                         |
| completeness     | `src/completeness.ts`      | The completeness check of a plan, a function of `requirements.md` and `plan.md`, and the `## Vision` winch writes into a plan                                   |
| block            | `src/block.ts`             | winch's block at the start of a step's file: stamping it over the agent's, reading its fields, the text without it                                              |
| plan review      | `src/plan-review.ts`       | The check of `plan-review.md` after the stamp (verdict, findings, their agreement) and its reader for the run; the parser `review.md` shares                    |
| code review      | `src/review.ts`            | The check of `review.md` after the stamp (`## Ran`, statuses, the round before), its reader for the run, `diff.patch`, and the fix's `Decision:` lines          |
| machine paths    | `src/machine-paths.ts`     | Where the clone and the home directory are, the one replacement of their paths in what a run publishes, and the check for what is left ("Paths of the machine") |
| binding review   | `src/binding.ts`           | On CI: `required-checks.txt` for the reviewer, the guard before a verdict is published, `winch publish-review` and the dismissal of an approval that moved      |
| review runs      | `src/review-run.ts`        | On CI: the reviewer's request for runs, its check, `winch reproduce` (the two refusals, the runs) and `winch hand-back` ("Runs the reviewer asks for")          |
| merge            | `src/merge.ts`             | After an approve: who merges, the conditions, the one call that asks the host to merge the approved head, and the comments on the pull request                  |
| step skills      | `skills/`                  | The instruction files the program hands to agents, one directory per skill (`skills/winch-plan/SKILL.md`, `skills/winch-plan-review/SKILL.md`)                  |
| build            | `scripts/build.ts`         | Bundles `src/cli.ts` with esbuild into one ESM file for Node 22, `dist/winch.mjs` by default                                                                    |
| bootstrap        | `scripts/setup`            | Installs dependencies with `npm ci`, then runs `npm run check`                                                                                                  |

## Data flow

`src/cli.ts` (or the bundled `dist/winch.mjs`) passes `process.argv.slice(2)` to `run(args, io)` in `src/main.ts`.
`run()` writes only through `io.stdout` and `io.stderr` and returns a number, which the entry point assigns to
`process.exitCode`.

## Tracker adapter

The core reaches the tracker only through the `Tracker` interface in `src/tracker/contract.ts`. It knows an item
reference as an opaque string (`42`, `PROJ-1`), the three signals `ready`, `run` and `needs-human`, and eleven
operations: read an item with a revision of its description; report who set a signal and when, where an empty actor
(null) means the caller must refuse to start; report only when a signal was set (`signalSetAt`, the time of
`signalOrigin`, null exactly when that is null); read the comments written at or after a time (`commentsSince`); report
when the description was last edited (`descriptionEditedAt`, null when it never was after the item was created); set
and clear a signal; create or overwrite the state comment by the identifier the caller stores; post an event comment of
one of six kinds; link a pull request; close the item unless the merge closed it; open an item (`openItem`). A closed item has no signals: `read` reports none and `signalOrigin` reports null, whatever the
tracker still keeps on it, and the adapter, not the caller, filters. Overwriting the state comment with an identifier
that belongs to another item fails with `not-found` and writes nothing. Failures are a `TrackerError` with the kind
`not-found`, `invalid` or `failed`.

`commentsSince(ref, since, listed)` returns each comment with its identifier (the one `writeStateComment` and
`postEvent` return, so a caller can tell winch's own comments apart), its actor as `signalOrigin` names one (null for
nobody), the time it was written, its text and `listed`: whether the actor is on the list the caller passes, which is
`tracker.allowed`. `listed` is decided by `isListed()` in the contract, with `sameActor()`, the comparison the start on
CI uses (below, "Who may start a run on CI"); an actor nobody can name is never listed. A comment from anyone else is
returned with `listed` false and never left out, so the caller decides what it counts for. Comments come oldest first,
the adapter's own state and event comments among them. The bound is the second of `since`, as for the code host's
`commentsSince` (#63): trackers give times to the second, and a comment written in the same second as a stop must not
be lost, also when the caller's `since` has a fraction; a `since` that is not a time fails with `invalid`. A later edit of a comment moves neither its time nor its place; its text is the text now. Edits and
deletions of comments are not reported (#64 leaves them out).

`openItem(item, once?)` opens an item and returns its reference. The item has a title (plain text), a description, sent
as given in the form `read` returns one, and `bug`, the mark that it is a bug; it gets no signal. Without `once` each
call opens another item. With `once` (`key`, `since`, `by`) an item that the account `by` opened in the second of `since`
or later, open or closed now, and whose description holds `key`, is returned and nothing is opened, so a caller that
died right after the opening opens no second one. An item by another account, or by nobody the tracker names, does not
count: the key may be public. It is one operation and no search beside it, because only the adapter can look and open
in the tracker's own terms. A key that is empty or not in the description, and a `since` that is not a time, fail with
`invalid` before anything is sent. Where the tracker names nobody for what winch writes, `once` finds nothing.

The in-memory stand-in (`test/helpers/memory-tracker.ts`) answers these reads the way a tracker other than GitHub could:
each comment carries its author and time, a document body (the Jira-like configuration) is read back as its text, and
`descriptionEditedAt` is the time of the last entry of a changelog of the description, as Jira keeps one per field.

The setup maps each signal to `{ label: ... }` or `{ status: ... }` (`SignalMapping`); that type is the only place in
the core-facing file where a tracker's own words appear, and a test keeps it so.

| Component      | Path                      | Responsibility                                                                        |
| -------------- | ------------------------- | ------------------------------------------------------------------------------------- |
| contract       | `src/tracker/contract.ts` | The `Tracker` interface, its types, `TrackerError`, the heading each event kind shows |
| GitHub adapter | `src/tracker/github.ts`   | The eleven operations over GitHub's REST and GraphQL APIs, token from the environment |

The GitHub adapter takes the token from `GITHUB_TOKEN`, else `GH_TOKEN`, and accepts only label mappings. It reads
the description revision as a SHA-256 of the body. Whether a signal is set now comes from the labels the issue carries,
for `read` and `signalOrigin` alike; only who set it comes from the item's `labeled` and `unlabeled` events (a deleted
account, `ghost`, names nobody), so a history that disagrees with the labels never reports an origin for a label the
issue does not carry. For a label the issue carries whose events hold no setting, `signalOrigin` reports null, and so does `signalSetAt`, which reads the same events. It reads comments from
`GET /issues/{n}/comments` through the shared client's `list()`, 100 per page, every page, as the code host reads a
pull request's comments since #63. The bound is the second of `since`: GitHub gives times in whole seconds, so a
comment of that second is kept also when `since` has a fraction. GitHub's `since` parameter filters on when a comment
was last updated, not when it was written ("Only show results that were last updated after the given time",
docs.github.com, "REST API endpoints for issue comments"), and does not say whether "after" is strict; the adapter asks
it one second before the bound, which only narrows the pages (a comment is never updated before it is written), and
keeps a comment whose `created_at` is in the bound's second or later. The actor is the comment's
`user.login`, null for no user and for `ghost`, as for events; the text is the raw Markdown `body`. Each comment must
have a positive numeric `id`, name this item in its `issue_url` and have a `created_at` that is a time, otherwise the
read fails with `failed`; for a `created_at` that is missing or not a time the error says so and names the comment.
GitHub lists comments by ascending identifier ("Issue comments are ordered by ascending ID", same page); the adapter sorts them by
`created_at` with a stable sort, so comments of the same second keep that order.

The last edit of the description comes from GraphQL, `lastEditedAt` of the issue ("The moment the editor made the last
edit", docs.github.com, GraphQL reference, "Issues"), never from REST `updated_at`. Measured on a trial issue
(issue 34 of a private test repository, created 2026-12-10T13:14:06Z, labelled 13:14:11Z, commented 13:14:16Z, its body edited
once 13:15:25Z): before the edit `lastEditedAt` was null and `userContentEdits` empty while REST `updated_at` had moved to
the comment's time; after it `lastEditedAt` was the edit's time.
`test/fixtures/github/trial-34.json` keeps the REST answers, cut down, and `lastEditedAt`, but not `userContentEdits`.
The measurement written into #64 (on #32 of the same repository) found the same,
and that neither the REST timeline nor `/events` nor GraphQL `timelineItems` carries an event for a body edit. A title edit was not measured. The adapter first reads the item over REST as every operation does,
then sends one query (`repository(owner, name) { nameWithOwner issue(number) { number lastEditedAt } }`) through
`GitHubClient.graphql()`, the client it shares with the code host since #63. That goes only to
`https://api.github.com/graphql`, GitHub.com's endpoint ("Forming calls with GraphQL"); Enterprise Server keeps GraphQL
at `http(s)://HOSTNAME/api/graphql` beside REST at `/api/v3` (the same page for Enterprise Server), so with any other
API address the read fails with `invalid` after the REST read, and nothing goes to an address guessed from the REST one.
`GitHubClient.send()` tries a GET once more when `fetch` throws (not when GitHub answers with any status), a write and a GraphQL request once only, and ends the "did not reach GitHub" error with the cause, its `code` or else its message (#157).
GitHub answers a number that names no issue, a pull request number among them, with status 200, a null `issue` and an
`errors` list of type `NOT_FOUND` (read for #9999 and for pull request #16 of the trial repository on 2026-12-10; the
answer for #9999 is kept in the fixture). The REST read before the query refuses such a number with `not-found`
already; the client fails on any GraphQL error with `failed`, so an item deleted between the two reads is `failed`. An
answer that names another repository than the setup's (compared without case) or another number is `not-found`, as
for the REST read; a `lastEditedAt` that is neither null nor a time is `failed`. It links a pull request by adding `Closes #N` to its body unless a
closing reference is already there. It opens an item with `POST /repos/{owner}/{repo}/issues` (title, body, and for `bug` the label `bug`, one GitHub gives
every new repository); the answer must name a number and, in its `url`, this repository, else the call is `failed`, saying that one may
have been opened. GitHub drops labels without a word when the token may not set them (REST "Create an issue"), so the mark
can be missing and the caller's title should say it too. With `once` it first lists
`GET /repos/{owner}/{repo}/issues?state=all&sort=created&direction=asc&since=<one second before the time>`, every page,
leaves the pull requests out and compares each item's `user.login`, `created_at` and body: the list and not the search,
whose index lags behind what was just written; an item in it without a number and a `url` in this repository, or
without a time, is `failed`, and nothing is opened. GitHub serves pull requests from the issue endpoints, so every other operation, linking
included, reads the item first (`GET /issues/{n}`) and refuses a pull request number or a missing item with `not-found`
before it writes; that read also tells `signalOrigin` that the item is closed. Every write goes to the number it was
given, never to a number taken from an answer. The adapter follows no redirect: a 3xx answer is `not-found`, saying
that the object moved and naming the `Location` the answer gave (cut to 300 characters), or no place when it gave none.
A URL in an answer counts only when it is on the API address the adapter calls (the same scheme, host, port and path
prefix, no user, query or fragment) and names this repository, compared without case; one slash at its end is accepted,
as a URL that points at the same object. An item answer must name the number asked for and, in its `url`, this repository; otherwise, as
for an item transferred to another repository, it is `not-found` and nothing is written. A renamed repository makes
every answer name the new name, so every operation fails, saying so, until the setup names the repository by its new
name. Before it overwrites the state comment the adapter reads the comment, which must answer with the identifier asked
for and name this item in its `issue_url`. The pull request read before linking must answer with that pull request's
number and URL, because its body is written back to it. GitHub acts on a closing keyword only in a pull request into the default branch, so linking reads
the base and the repository's default branch from the pull request it already fetches and fails with `invalid` when
they differ. Linking reads the body and writes it back whole: an edit made to the pull request body between that read
and that write is lost. The closing reference is found by a pattern over the body as plain text, not as Markdown. A
`Closes #5` inside a code span or an HTML comment counts, although GitHub ignores a keyword there, so the adapter adds
no line and the merge does not close the item; `closeIfOpen` closes it then. A reference written as a URL
(`Closes https://github.com/acme/widgets/issues/5`) is not recognised, so the adapter adds a second closing line. The
token needs `issues: write` (labels, comments, closing; reading items and their events needs `issues: read`) and
`pull-requests: write` (reading and editing the pull request body); a pull request in another repository needs the
same write access there. `winch step` calls `read`, `writeStateComment`, `postEvent` and `linkPullRequest`, and on CI also `signalOrigin`; `winch close` is the caller of `closeIfOpen` and `openItem`. A new
comment counts only when GitHub's answer names it with a numeric `id` and, in its `issue_url`, this item; otherwise the
write fails and nothing is stored.

### Comment content

Comment content (`src/content/model.ts`) has a title, fields (a name and a value) and sections; a section has a
heading, lines, and optionally a table (columns and rows of cells) and a collapsed flag, which shows only the heading
until the reader opens it. Every string is plain text, never markup: a renderer shows it as written, and a line break
in it is a line break. The model lives outside `src/tracker/` because a pull request comment (the metrics summary) uses
it as well; the tracker adapter and a pull request adapter both import it, and neither imports the other.

`src/content/markdown.ts` is the only Markdown renderer: the GitHub adapter renders state and event comments with it,
and the metrics summary (`summaryContent` in `src/metrics-report.ts`) is content rendered by it. Fields become a list
with bold names, a section a `####` heading and a list, a table a GitHub table, and a collapsed section a `<details>`
block whose `<summary>` is the heading, written as HTML text. A line break becomes `<br>`, so a string never starts a
source line, and the renderer backslash-escapes every character that can open or close a construct (``\ ` * _ ~ [ ]
! < > & # | :``), the `.` of `www.`, and at the start of a string a list marker, a thematic break or setext
underline, or an ordered list marker. Leading white space, any character CommonMark counts as Unicode white space,
becomes a numeric character reference: in a list item it would open a code block, and after `**` it would keep a
field name from being bold. The `:` and `www.` escapes stop GFM's autolink literals for URLs, which take their text
from the raw source and would show the other escapes. Every `@`, in Markdown text and in the `<summary>` alike, is
written as `<span>@</span>`: GitHub turns `@name` into a mention, which notifies that account, and `a@b.c` into a mail
link after rendering, and neither a backslash nor a character reference stops that, while an element around the `@`
does. Every `$` is written as `<span>$</span>` for the same reason: GitHub renders text between dollar signs as math,
and the `\$` escape does not stop it (measured on the render endpoint: `\$x\$` becomes a `<math-renderer>`,
`<span>$</span>x<span>$</span>` stays text). A table row with a different number of cells than the columns is refused rather than cut, also in a table with
no columns; a table with no columns and no rows shows nothing. The document stand-in follows the same table rule
(`checkTable` in `src/content/model.ts`).

What the promise leaves out, measured on GitHub's render endpoint except the repository's autolinks: white space at the ends of a string and in runs is
in the body but shown as HTML shows it (a table cell `foo   ` shows `foo`; two spaces after a line break show as one). And
GitHub rewrites the rendered text: `#3`, `owner/repo#3` and `GH-3` become links to item 3, a full commit id of the
repository a commit link, `:smile:` an emoji, and an autolink reference the repository configures a link. The renderer leaves
these alone: they add a link or a glyph, some are wanted (`Metrics for #3` links to the item), and not all of them can
be stopped.

## Metrics journal

The program, never the model, writes one attempt per step run to an append-only JSON Lines journal, by default
`.winch-metrics/journal.jsonl` in the repository (git-ignored; the path is a parameter). A start record and an end
record are appended separately, so an attempt without an end reads back as interrupted. Each record is one append
that starts and ends with a line break, so it starts a line of its own whatever is before it, also a line another
writer cut at any moment before the append; the blank line this leaves between two whole records is skipped on
reading, as is a cut line. A second start or end for the same attempt id that equals the first is not appended and
the call returns false; one that differs (another model, cost or outcome, as an attempt id used twice would give)
throws `JournalConflict` and is not appended either. The time is compared only when the caller gave one: a time the
clock chose cannot be repeated. On reading, the first record of each kind wins, also for two writers that passed the
check together. The end record carries the item
too, so an attempt whose start record is lost still counts for its item: the item summary includes it, counts its cost,
and says that its start record is missing. The start record's item wins when it names one; a start that names no item
takes the end's. An end record written before it carried the item reads with no item. A
value the caller cannot supply is
stored as null. The cost is `reported` when the agent reports it, `computed` from tokens and per-million rates the
caller passes, and `unknown` otherwise, or when the computed amount is not a finite number; it is never guessed. Every
rate the caller passes must be a non-negative finite number, whatever the counts are and whether a cost was reported:
`computeCost` and `recordEnd` throw otherwise. A
token count the agent did not report is null, including the input and output counts, and the totals then say that
some counts are unknown. `recordEnd` rejects an outcome other than `completed`, `blocked` or `failed`, and a failed
attempt without a cause. `winch step` writes one start and one end per attempt; the end is `blocked` for a plan with
open questions, the one outcome that waits for a person.

**On CI** (#71) every job is a fresh clone, so the local file holds the attempts of that job alone. There winch writes the
local file as everywhere and also takes the item's records to the branch `winch-metrics` on origin
(`src/metrics-branch.ts`), unless the setup says `metrics.ci: file` ([setup.md](setup.md), `metrics`). Outside CI no
branch is read or written. The branch holds the file `journal.jsonl`, with lines of the same form, and nothing of the
repository's own history: its first commit has no parent.

- When: after the start record, before the agent, so an attempt whose job dies shows as one without an end; and after
  the end record. Each time winch takes along every record of the item's attempts on CI that this clone's journal holds
  and the branch does not, so a record whose push failed comes with the next one of the same clone. A record whose job
  ends before that is lost.
- What: one commit for each record, `Record the <kind> of attempt <id> [skip ci]`. `[skip ci]` is there because a push
  with a personal token or a GitHub App's starts workflows, and one that starts on every push would run twice for each
  attempt. Only the fields winch knows are written (`PUBLISHED` in `src/metrics.ts`): of a start the attempt id, the
  item, the step, the phase, the commit, the versions of the skill and the setup, the profile, the model, the effort,
  the place, the round and the time; of an end the attempt id, the item, the time, the tokens, the cost and its source,
  the outcome and the cause of a failure. No error text, no title and no path.
- How: git objects only (`hash-object`, `mktree`, `commit-tree`) and a push of the commit without force. The working
  tree, the index, the checked-out branch and the clone's branches stay as they are; the fetch leaves the
  remote-tracking ref `refs/remotes/origin/winch-metrics` and `FETCH_HEAD` in the clone, from before the agent on, and
  a clone of depth 1 stays one (`.git/shallow` unchanged). Lines that are there are never
  changed, one winch cannot read or of a newer version included; a last line without its line break gets one; other
  files on the branch stay.
- Two jobs at once: the push of the second is refused, because it is no fast-forward. winch then waits a moment, longer
  each time and by chance, fetches the branch again, appends to what is there and pushes again: at most five pushes,
  and at most two in a row that leave the branch where it was, since a push refused by a rule is refused again. winch
  compares the commits, not git's messages, and looks at the branch once more after the last refusal, so a push that
  arrived although git returned an error counts as arrived.
- Once each: a record is known by its attempt id and its kind. One the branch holds with the same fields, the time
  included, is not appended again. One that differs is a conflict: the first stays, stderr names it, and the other
  records go on.
- Time: an append may take 60 seconds with all its git calls and pauses, a read 30. At the limit winch kills git and what
  git started, ends the pause, and goes on.
- A failure never fails the step: stderr names each record that is not known to be on the branch, and why.

On reading, a line of the branch is a record only when every field has its type; the others are counted and left out
(`strictRecord()`), since everybody who can push can write there. The branch is never pruned: it grows by two commits and
by two lines for each attempt, and every append and read fetches the file whole. Not measured: a run on a real runner,
and how long an append takes on a long journal.

**The job summary.** On CI with `GITHUB_STEP_SUMMARY` set, `winch step` after its attempt and `winch run` once at its end
append the item's attempts and cost, in total and by step, to that file, through the renderer of the comments. The numbers
are those of the metrics comment (below, "Publishing"). When the branch cannot be read, when it is not there although
this job holds records of the item (every push of the job failed, so other jobs' may have too), or the setup says
`metrics.ci: file`, the title ends in "this job only" and the first field says that these are not the item's totals. A
start that ends before it entered the item's branch writes no summary.

## Setup file

A repository that uses winch keeps `.winch/setup.yaml`; the format and an annotated example are in
[setup.md](setup.md). The file is read from a commit of the remote's default branch, never from the working tree or
the item's branch, and returned with that commit and its bytes as they are (`fileAt()` in `src/git.ts`: the tree is
walked by name one directory at a time and the blob read with `git cat-file`; a symbolic link, a directory or a
submodule at the path or on the way to it is an error, never followed). `loadSetupFromRemote()` (used by `winch step`) asks
the remote for its default branch (`git ls-remote --symref`), fetches it into its remote-tracking ref, records
`refs/remotes/origin/HEAD` and reads the commit it just fetched; a failure is an error with git's reason, never a
fall-back to the local ref. `loadSetup()` (used by `winch check`) does not fetch: it reads the branch
`refs/remotes/origin/HEAD` names and fails, saying to run `git remote set-head origin --auto`, when that ref is
missing. The YAML is parsed by `yaml`, bundled into
`dist/winch.mjs`. `winch check` (`run()` in `src/main.ts`, then `src/check.ts`) takes the place from the environment
(CI when `GITHUB_ACTIONS` or `CI` is set), resolves the profile of each step of `winch run` for it with
`resolveProfile()`, as `winch step` does (`profilesInUse()`: each profile once, with its steps; a `fallback` is not
among them), and for each profile checks that its provider has a launch adapter (the table in
`src/launch/adapters.ts`, which `winch step` uses too, and the same reason), asks the adapter whether it ever starts
the account (`accountRefusal`), confirms the account from the environment and `PATH` only, and looks for the
adapter's `command` on `PATH`, with the reason the adapter's launch gives (`notOnPath()`); it never calls a model. It
exits 1 when a step's profile cannot be resolved or a profile cannot start, with its reasons, each once, or when git
cannot read `biome.json` or `biome.jsonc` of the setup's commit (docs/setup.md, "winch check"). After the profile
blocks `formatterWarnings()` adds one `Warning:` line on stdout when `biome.json`, else `biome.jsonc`, at the root of
that commit (read with `fileAt()`, never the working tree) does not leave `.winch/` out of `files.includes`; a warning
never changes the exit code or stderr.
`startFailure()` in `src/check.ts` is the account rule, and `winch step` calls it as well, so both refuse with the
same reason. For a `subscription` that rule accepts (locally, with `claude`), it already looks for the command,
in `winch check` and in `winch step` before the launch, and where it refuses a subscription (on CI, or with
`openrouter`) nobody looks for the command and nothing starts; for `secret:NAME` `winch step` looks for it only at the launch. `run()` takes an optional `Context` with the working directory, the environment
and the launch adapters, which tests pass in; `winch check` runs git for the setup with that environment too. A name
the setup gives (a provider, a profile, a step, a signal, the environment variable an account names) is looked up only
among the names winch, the setup or the environment holds, never among those a JavaScript object inherits, such as
`toString`: `secret:toString` with no such variable set is an account whose variable is not set.

Both loaders, and `winch step`, start from `repositoryRoot()` in `src/git.ts`: the top of the working tree git reports
must hold a `.git` that is, or names, the git directory git opened (a directory; or a `.git` file or link, as a linked
worktree, a clone made with `--separate-git-dir` and a submodule have). `core.worktree` or `GIT_WORK_TREE` naming
another directory, also one above the clone, is refused, because winch would write its own files and start the agent
there; a directory that also holds a `.git` entry naming the clone's git directory is accepted, because a submodule
looks the same (docs/setup.md, "What the clone can still change"). The git directory must be its own common directory,
or a linked worktree's `<common>/worktrees/<name>`, so a `commondir` file cannot hand git another repository's refs,
objects and configuration.

## winch step

`winch step <step> <item-ref>` (`src/step.ts`) runs one attempt of one step:

1. finds the repository root, loads the setup from the remote (above) before any agent runs, and resolves the step's
   profile for the place; the profile's provider must have a launch adapter and its account must be able to start (the
   same rule as `winch check`). On CI, before the profile, it reads the item (step 2) and refuses the start unless the
   one who set the item's `run` signal is listed in `tracker.allowed` (below, "Who may start a run on CI");
2. reads the item through the tracker adapter the setup names and refuses a closed item. GitHub: the repository from
   `GITHUB_REPOSITORY`, else from the URL of `origin`; the API from `GITHUB_API_URL` when set, else
   `https://api.github.com`. The token (`GITHUB_TOKEN`, else `GH_TOKEN`) is sent to that address, so the adapter
   accepts only `https:`, or plain `http:` to a loopback host (`127.x.x.x`, `localhost`, `[::1]`), and no user or
   password in it. The pull requests go to the repository `origin` names (below);
3. finds the item branch (below) and, when no commit of it holds `requirements.md` in the item folder, takes the item
   with the code `winch run` takes it with (below, "The take"): refused without `ready`, stopped for a person when a
   required field is missing (exit 1, nothing made), else `requirements.md` and the record committed and pushed. Then
   it puts the working tree on the item branch, reads the execution record and refuses the step when the item has used
   up `limits.budget-usd` (below, "Limits");
4. writes the committed `requirements.md` (the bytes of the commit the branch starts at, never derived from the item
   again) and the execution record into the item folder, then the skill copy and the input directory (below, "Step
   inputs");
5. records the start of the attempt in the journal, starts the agent through the launch adapter with the path of the
   step's skill file, the item folder, the scope `item` and the input files, and waits for it;
6. judges the attempt mechanically. The step is
   `completed` only when the agent exited 0 without reporting an error and the declared artifact (`plan.md` for
   `plan`) passes every check: no component of `.winch/items/<folder>/plan.md` below the repository root (which git
   reports resolved) is a symbolic link, so the file lies in the repository's item folder; it is a regular file with
   no other hard link; it holds no NUL byte and is not empty or whitespace only; and its content differs from what was
   there before the attempt (a file that was only touched is stale). Otherwise the step is `failed` with one cause
   class: `launch-failed`, `agent-exit`, `agent-error`, `no-artifact`, `wrong-artifact` (a link on the way, not a
   regular file, a hard link, NUL bytes; for a plan also not UTF-8), `empty-artifact`, `stale-artifact`,
   `incomplete-plan` (below, "The plan and its completeness check"), `invalid-review` (below, "The plan review"),
   `out-of-bounds`, `checks-failed`, `checks-environment` (below, "The write boundary, the checks and the change",
   and "The phase step"), `machine-path` (below, "Paths of the machine"), `publish-failed` (below) or `internal-error`. A phase whose file does not let it count as done is
   `blocked`, and its end record holds no cause (below, "The phase step").
   For a plan step, a plan that passes these checks is read once more, gets winch's `## Vision`, and goes through
   the completeness check, which may leave it incomplete (`failed`, `incomplete-plan`) or with open questions
   (`blocked`). For a step whose file carries winch's block (`plan-review`), the file gets the block and goes through
   the step's check, which may find a rule broken (`failed`, `invalid-review`; below, "The plan review"). The exit code is 0 for `completed` and 1 otherwise;
7. writes its own files again, publishes (below), records the end of the attempt with the final outcome and the usage
   and cost the agent reported, and writes the comments. A plan that is incomplete or has open questions is neither
   published nor commented on: its record goes into the working tree only (below). An approve of the code review is
   commented on (the state, metrics and advisory comments) but not published: its record, with the comments'
   identifiers, goes into the working tree only (below, "The code review").

Every end record holds the attempt id, the item, the tokens and the cost the agent reported (null when it reported
none, so always null for `launch-failed`) and the outcome; a `failed` one also holds the cause. The causes, complete
(`FailureCause` in `src/step.ts`), and what each end record holds besides:

| Outcome and cause            | When                                                                                                            | Committed                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `completed`                  | everything below held                                                                                           | the artifact (or a change) and own files |
| `blocked`                    | a plan with open questions, or a phase whose file does not let it count as done; the end record holds no cause  | nothing                                  |
| failed, `launch-failed`      | the agent could not be started; no tokens, no cost                                                              | own files                                |
| failed, `agent-exit`         | the agent exited with another code than 0                                                                       | own files                                |
| failed, `agent-error`        | the agent exited 0 but reported an error                                                                        | own files                                |
| failed, `no-artifact`        | the artifact is missing                                                                                         | own files                                |
| failed, `wrong-artifact`     | a link on the way, not a regular file, a hard link, NUL bytes, a plan not UTF-8                                 | own files                                |
| failed, `empty-artifact`     | the artifact is empty or whitespace only                                                                        | own files                                |
| failed, `stale-artifact`     | the artifact did not change                                                                                     | own files                                |
| failed, `incomplete-plan`    | the completeness check found something missing                                                                  | nothing                                  |
| failed, `invalid-review`     | winch's check of a review after the stamp found a rule broken                                                   | nothing                                  |
| failed, `out-of-bounds`      | the agent changed a path outside the step's boundary                                                            | nothing                                  |
| failed, `checks-failed`      | a command of the checks was red or ran past its time limit, or a check changed a file that is not ignored       | nothing                                  |
| failed, `checks-environment` | a command of the checks exited 126, 127, 137 or 143, could not be started, or an outside signal ended its shell | nothing                                  |
| failed, `machine-path`       | the artifact still named the clone or the home directory after winch's replacement                              | nothing                                  |
| failed, `publish-failed`     | the commit or the push failed                                                                                   | what the commit got to                   |
| failed, `internal-error`     | winch itself failed: its own files, the item branch, the change list, the tree, winch could not run the checks  | own files                                |
| `interrupted`                | SIGINT, SIGTERM or SIGHUP; no end record, so the journal reads the attempt as interrupted                       | nothing                                  |

The token's end reached while a station runs (less than `TOKEN_RESERVE_MINUTES`, 5 minutes, left) is not `interrupted`:
`attemptStep()` stops the agent or the checks as for a signal, but returns the outcome `token-end`, and `runStations()`
ends the run with the stop `token-end` ("The end of the token"), with no signal exit code. The unfinished change is not kept.

"Own files" is `requirements.md` and the record; for a step that changes code, after the working tree was put back
(below, "The write boundary, the checks and the change"). An attempt whose journal winch could not write again gets no
end record either (above, "winch's own files").

An error before step 5 (setup, profile, account, tracker, a refused start on CI, an item without `ready` or a
missing field at the take, a take that failed, item branch, a link where winch
writes, a record that cannot be used or that winch did not write last, the budget, a lessons or vision path on the default branch that is not a
regular file, a file handed to a step whose row does not list it, a write into the skill copy or the input directory
that fails) exits 1 and leaves no journal entry and, but for a take that was pushed before it, no change on the git
remote. A step name that is not in the step
table exits 2, and so does a phase or a round that does not fit the step's row (below). A refused start on CI also posts one
comment on the item (below), and a missing field posts the take's question and sets `needs-human` (below, "The
take"); no other of these errors writes to the tracker.

### Who may start a run on CI

Nobody watches a run on CI, so the start has to come from a person the setup names. On CI (`GITHUB_ACTIONS` or `CI`
set and non-empty), right after the item is read and before the profile is resolved, `prepare()` in `src/step.ts`
calls `refuseUnlessAllowed()`. That calls `startRefusal()` in `src/start-permission.ts`, which decides from the item
that was read (`Item.signals`, what is set now) whether `run` is set, then calls `signalOrigin(item.ref, "run")` for
who set it and compares that actor with `tracker.allowed` of the setup loaded from the remote's default branch. The two
reads decide different things: the item decides whether the signal is set, the origin only who set it, so a history
that still names a setter of a signal the item no longer carries starts nothing. The start is refused when:

- the item is closed;
- the item does not carry `run` now (never set, or removed again), whatever the origin says; `signalOrigin` is then
  not called;
- reading the origin fails (a failed read is not a permission);
- the item carries `run` but the tracker reports no origin for it: its history holds no setting, or the signal was
  removed between the two reads;
- the origin names no actor (on GitHub: an event without an actor, or one of a deleted account, shown as `ghost`);
- the actor is not listed; an empty or missing `tracker.allowed` lists nobody, so it refuses every run on CI.

`refuseUnlessAllowed()` prints `winch step: refused to start <step> for item <ref> on CI: <reason>` on stderr, posts
one event comment of the kind `question` on the item, and `runStep()` exits 1. The comment (`refusalEvent()`) has the
title `<step> was not started on CI` and always the reason, the setup's ref and commit, and what to do: a listed person
removes the signal and sets it again, or sets it when it is not set, because the one who set it last counts. It adds
who set the signal and when only when the tracker gave an origin, and the line "To let <actor> start runs on CI, add
that name to tracker.allowed there" only when the list is what refused. When that comment cannot be written, stderr says so on a
second line and the run is still refused with exit 1; a stop signal that arrives meanwhile does not change that exit
code, because nothing was started that it could stop. Locally nothing is asked: a person at the keyboard starts the
run, and the tracker's origin is not read.

Decisions:

- Order. On CI the check stands right after the setup is loaded from the remote, the tracker is built and the item is
  read, before the profile is resolved, the account checked and the code host built, and before `enterItemBranch()`.
  It needs the item to post on; it comes before the profile, the account and the code host so that whoever is refused
  learns it on the item even when one of them has a problem (a missing key, or an `origin` that names no GitHub
  repository while `GITHUB_REPOSITORY` names the tracker's, would otherwise end the run with a line on stderr only); a
  refused start needs no code host. It must come before anything
  that leaves a trace: the item branch and the working tree, winch's own files, the journal, the skill copy, the
  agent. A refused run leaves the event comment and nothing else: no journal entry (the journal counts attempts, and a
  refused start is none), no branch, no commit, no push, no pull request. What runs before it changes no trace
  either: the setup's fetch only refreshes `origin/<default>` and `refs/remotes/origin/HEAD`. A setup that cannot be
  read or is invalid, or a tracker that cannot be built or read, is still reported before it, on stderr only, because
  there is no setup to compare with or no item to post on. Locally the order is the one before this check: profile
  and account first, then the tracker, the code host and the item.
- The closed item. On CI a closed item is refused by this check, with the comment, from the item that was read;
  locally it is refused as before, on stderr.
- Comparing names. `sameActor()` compares ASCII letters without case and every other character exactly, and
  trims nothing. GitHub logins are ASCII and compared without case by GitHub, and a setup is written by hand;
  full Unicode case folding would make distinct names equal (U+212A KELVIN SIGN lowercases to `k`). No suffix is
  dropped: an app's `name[bot]` and an account `name` are two actors, and each must be listed as the tracker names it.
  The comparison is `sameActor()` in `src/tracker/contract.ts` (`src/start-permission.ts` re-exports it), on the plain
  string the contract's `SignalOrigin.actor` carries, and the same function marks comments as listed or not
  (`isListed()`). The GitHub adapter reports the login as GitHub gives it (nobody for `ghost`) and calls `isListed()`
  to mark comments; it has no comparison of actors of its own. `sameActor()` assumes that two names the tracker gives
  which differ only in ASCII letter case name the same actor. It holds for GitHub logins; for Jira and Linear it is an assumption (their ids were not examined
  here). A tracker whose names differ only in letter case would need its own comparison behind the contract.
- The comment goes through `eventComment()` and the one Markdown renderer like every event, so the actor's name is
  text: it can become no markup and mention nobody. Its fields are described above: who set the signal and when only
  when the tracker gave an origin, the line about adding the actor only when the list is what refused.
- A second refused run of the same item writes a second comment. Each refusal answers its own start (a label event or
  a `repository_dispatch`); winch would need to read the item's comments, which the tracker can since #64 but winch does not do yet, or keep state on the
  item branch, which a refused run must not touch, to recognise an earlier one. One comment per start costs no more
  than the start itself.
- Reading the origin costs one more read of the item and the pages of its events (100 per page) on GitHub; it is made
  at most once per run on CI, and not at all when the item read does not carry `run`.

What holds for the siblings of "who may make an agent start on CI":

- a closed item: refused, with the comment;
- a signal set, removed and set again by another person: the origin is the last setting, so the later person decides.
  Adding a label that is already set records no new event on GitHub and starts no run: on 2026-12-06 in the test
  repository of the first runs ([setup.md](setup.md), "The first runs") the author app's token set `winch:run` on an
  issue (run 47692996134, refused), the listed person added the same label 26 seconds later, and 25 seconds after that
  the issue's events still held only the app's `labeled` event and the workflow had no new run. So the first setter
  stays the origin. The comment's advice (remove the signal, then set it) does not rest on this; removing and setting
  it again was not part of those runs;
- an item whose history and labels disagree: the labels decide whether the signal is set (above), on GitHub in the
  adapter and in the core;
- a signal mapped to a status: the GitHub adapter refuses such a mapping when it is built (`GitHub Issues has no
  statuses`), so the run fails before the item is read, on CI and locally, without a comment; a tracker that has
  statuses reports who moved the item into that status, and the check is the same (a test runs it on the stand-in);
- `winch step` on CI for an item that never had the signal: refused (not set now), with the comment;
- the same through `repository_dispatch`: winch cannot tell the trigger, so the item's signal decides here too, and an
  item without it is refused.

The agent runs in a process group and session of its own. Whenever the agent ends, normally or not, winch sends
SIGKILL to that group, so nothing the agent started in that group can go on changing the clone after winch has checked
the artifact. A process that moved itself into a session of its own (`setsid`) has left the group and is not reached.

On SIGINT, SIGTERM or SIGHUP (a closed terminal or a dropped SSH session sends SIGHUP to winch only, because the agent
has its own session), winch sends SIGTERM to the agent's whole process group. When the agent process itself ends, the
rule above kills the rest of the group at once; only an agent process that ignores SIGTERM is given 5 seconds before
the group gets SIGKILL. winch then puts the item branch back, writes its own files again, for a step that changes
code keeps the attempt's diff and puts the working tree back to the start (below, "The write boundary, the checks and
the change"; also when the signal arrives while the checks run, whose group then gets SIGTERM and SIGKILL), publishes
nothing (no commit, push or comment), writes no end record, so the journal reads the attempt as `interrupted`, and prints
`Outcome: interrupted` and `stopped by <signal>`; last, in the `finally` of `runStep()`, it removes the skill copy and
the input directory, and it exits with 128 plus the signal number (129 for SIGHUP, 130 for SIGINT, 143 for SIGTERM). Not covered: SIGKILL of winch itself, which no process can handle, leaves the agent running and the skill copy
and the input directory in place (the journal still reads `interrupted`); a process the agent moved into a group of its own (`setsid`) is not
reached; and a wall-clock limit for an agent that never ends is not built yet.

### Item branch

Before the agent starts, `src/item-branch.ts` puts the working tree on the item's branch `winch/<ref>-<slug>`, where
`<ref>-<slug>` is also the name of the item folder `.winch/items/<ref>-<slug>/`. Finding the branch
(`findItemBranch()`) and moving to it (`enterItemBranch()`) are two acts: every run and step finds it first, looks at
its start for `requirements.md` in the item folder, and moves only when the item is taken or once the take's field
checks passed, so an item that is refused or stopped at the take leaves the working tree, the clone's branches and
`origin` as they were. The branch is found, in this order:
the one branch on `origin` whose name starts with `winch/<ref>-` (more than one is an error), fetched now; else the
one such branch in the clone, left by a run whose push never succeeded; else a new name from the item folder the
setup's commit already holds, or from the title. An item whose title changes keeps its branch and folder, and
`requirements.md` keeps the title it was taken with. The branch starts at:

| On `origin` | In the clone                     | Start                      |
| ----------- | -------------------------------- | -------------------------- |
| tip R       | absent, or behind R or at R      | R                          |
| tip R       | ahead of R (a push that failed)  | the local branch           |
| tip R       | diverged from R                  | refused: reconcile by hand |
| no branch   | absent, or contained in the base | the setup's commit (base)  |
| no branch   | with commits of its own          | the local branch           |

The base is the commit of the default branch the setup was read from, never the clone's local `main`. When the working
tree is not already at that start on that branch, winch moves it with `git checkout -B`, and only from a clean tree
(`git status --porcelain --untracked-files=all` empty): a change, a staged file or an untracked file would be carried
onto the item's branch, so winch refuses and says which. The journal does not count, because
`.winch-metrics/.gitignore` (written by winch, holding `*`) keeps it out of git. Nor do this item's own
`requirements.md` and record when they are regular files: an interrupted attempt or a commit that failed leaves them
uncommitted, winch sets them aside, moves, and writes them again. For a plan step, `plan.md` in the item folder is set
aside the same way (a regular file reached through real directories), because a plan winch judged incomplete or with
open questions stays uncommitted on purpose (below, "The plan and its completeness check"); after the move winch writes
it back when the branch's `plan.md` is the same at the commit the working tree left and at the commit it moved to, and
otherwise drops it, says so on stderr, and the branch's plan stands. This also carries a plan an interrupted attempt
left half written; the next attempt replaces it or is judged stale against it. Any other change is still refused. A working tree already at the start may be dirty: nothing is carried, and winch commits only its own
paths.

A later run trusts a local branch that is ahead of origin's (or that origin does not have) as commits winch made and
could not push, and pushes it as it is. That holds because winch puts the branch back after every attempt (below), also when the checks end with an
exception: a
commit the agent makes never stays on it. A commit a person makes on the item branch between two runs is pushed with
winch's own.

After every attempt, interrupted ones included, winch checks that the item branch still points at the commit the
attempt started from and that HEAD is on it. When the agent committed, reset or deleted the branch, checked out
another branch or detached HEAD, winch puts the branch back at that commit (`update-ref`), HEAD back on the branch
(`symbolic-ref`) and the index back to that commit (`reset`, mixed), leaves the working tree as it is, and says on
stderr what it found; the agent's commits stay in the clone's objects under the id stderr names. That is not a cause of
failure: the attempt is judged by its artifact like any other. Files the agent only staged are left staged and are
never committed, because winch commits by path from an index of its own.

### Execution record

`.winch/items/<folder>/execution-record.json` is what a run in another clone, or on CI, needs to go on where the last
one stopped. winch writes it; the agent's changes to it are undone. Format `winch-execution-record`, version 4, JSON
with two-space indentation and a final newline, keys in this order:

| Key            | Meaning                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`       | `"winch-execution-record"`                                                                                                                                                                                                                                                                                                                                            |
| `version`      | `4` when winch writes it; `1`, `2`, `3` and `4` are read, another version is refused, never guessed                                                                                                                                                                                                                                                                   |
| `item`         | the item reference; a record of another item is refused                                                                                                                                                                                                                                                                                                               |
| `pullRequest`  | null, or `id`, `url`, `metricsComment` (comment id or null), `openedEvent` (event comment id or null) and, from version 3, `reviewComments`: the advisory comment of each code review round, each `round` (at least 1, in increasing order) and `id` ("The code review", "The advisory comment")                                                                      |
| `stateComment` | the id of the state comment on the item, or null                                                                                                                                                                                                                                                                                                                      |
| `counters`     | `attempts`, `knownCostUsd` (the sum of the costs that are known), `unknownCostAttempts`                                                                                                                                                                                                                                                                               |
| `publishing`   | null, or `attempt`, `step`, `artifact` and `sha256` of a completed attempt whose publishing is not done                                                                                                                                                                                                                                                               |
| `rounds`       | `planReview` and `codeReview`: each a list of the rounds that loop started, in order, each `round` (1, 2, … without a gap) and `fixAttempts` (attempts of the round's fix step after a failed one the step lists as the agent's to repair: red checks, an answer missing or refused, `review.md` left as it was); a loop's round count is its list's length           |
| `admission`    | null, or the admission of one version of the plan: `planSha256` (SHA-256 of `plan.md`, hex), `way` (`review` or `unreviewed`) and `round` (the plan review round that admitted it, at least 1 for `review`; 0 when no round preceded it), never more than the rounds in `rounds.planReview`                                                                           |
| `phases`       | the phases done, numbered from 1 without a gap (`phase` 1, 2, …), each with `commit` (the full hash of the commit that finished it) and `fixAttempts` (attempts of the phase after one whose checks were red); the last entry may be the phase under way, with `commit` null; from version 4 also `humanCheck` (null, `"due"` or `"asked"`)                           |
| `stopped`      | null, or why the run stopped: `reason` (a code: a lower-case letter, then lower-case letters, digits and hyphens; winch writes `budget`, `rounds`, `open-question`, `action-failed` and the cause of a failed attempt), `step` (the step that was refused or stopped) and `round` (the round of the step's review loop, at least 1, or null when the step is in none) |
| `attempts`     | from version 4, last: the failed attempts of `plan`, `plan-review` and `review`, so a resume keeps them: a list of `station`, `phase`, `round`, `back` (the last three null when the station has none) and `again` (at least 1)                                                                                                                                       |

A record with every key of version 2 filled and `publishing` null, as it is between attempts (laid out more compactly than winch writes it; `test/record.test.ts` reads this example):

```json
{
  "format": "winch-execution-record",
  "version": 2,
  "item": "6",
  "pullRequest": {
    "id": "7",
    "url": "https://github.com/acme/widgets/pull/7",
    "metricsComment": "3003",
    "openedEvent": "3001"
  },
  "stateComment": "3002",
  "counters": { "attempts": 9, "knownCostUsd": 4.12, "unknownCostAttempts": 1 },
  "publishing": null,
  "rounds": {
    "planReview": [
      { "round": 1, "fixAttempts": 0 },
      { "round": 2, "fixAttempts": 0 }
    ],
    "codeReview": [{ "round": 1, "fixAttempts": 1 }]
  },
  "admission": {
    "planSha256": "9f2c4e0a7d1b3c5e8f6a2d4b7c9e1f3a5b8d0c2e4f6a8b1d3c5e7f9a2b4d6c8e",
    "way": "review",
    "round": 2
  },
  "phases": [
    {
      "phase": 1,
      "commit": "4b1d6e8f0a2c4e6b8d1f3a5c7e9b2d4f6a8c0e1b",
      "fixAttempts": 2
    },
    { "phase": 2, "commit": null, "fixAttempts": 0 }
  ],
  "stopped": { "reason": "budget", "step": "review", "round": 2 }
}
```

Version 3 is that record with one more key in `pullRequest`, after `openedEvent`:
`"reviewComments": [{ "round": 1, "id": "3004" }]`; a version 2 record is read with it empty.

Version 4 (#162) adds `humanCheck` to each entry of `phases` and the key `attempts`, last. A version 1, 2 or 3 record
is read as version 4 with `attempts` empty and `humanCheck` `"asked"` on each phase with a commit (null on the one under
way), so a record written before the keys existed does not ask a person's check again.

The version decides which keys must be there: a version 1 record has exactly the first seven keys and a version 2 or 3
record all eleven, a version 4 record twelve (`attempts`, and `humanCheck` in each phase), and `pullRequest` has
`reviewComments` from version 3 on, so a record with a key of a later
version, or without one of its own version, is refused. A version 1 record is read as version 4 with the new keys empty
(`rounds` with two empty lists, so 0 rounds in each loop; `admission` and `stopped` null; `phases`,
`reviewComments` and `attempts` empty), a version 2 record with `reviewComments` and `attempts` empty, a version 3
record with `attempts` empty, and the next write makes it version 4. Why a
version for one key: the reader refuses a key it does not know, so a winch of version 2 given the new key would refuse
it as an unknown key; with version 3 it refuses it as a record of a newer winch, which is what it is. A record that breaks a rule of
the table is refused, and the step does not start; among them an unknown or missing key, a wrong type, a negative
count, a round or phase not numbered from 1 without a gap, an admission in a round not yet counted and a reason that is
not a code.

Why this shape. Each loop keeps a list of its rounds instead of a count, so a fix step's red attempts can be counted
per round (#46 may count them against `limits.fix-attempts`) without a new version; the count of rounds is the length.
Phases are numbered like rounds, from 1 without a gap, so the list alone says which phases are done. A phase under way has an entry with `commit` null, because its fix attempts must survive a resume before the phase is
done. `stopped.reason` is a code rather than one of a closed list, so a later kind of stop adds a code, not a version:
nothing decides from the reason, and a stop refuses nothing by itself (below, "Limits").

The counters count every attempt that ended, completed or failed, when it ends, independently of the journal, which is
local and may be lost; an interrupted attempt is not counted. The record is read from the working tree when winch did
not have to move it, else from the commit the branch starts at. The working tree's record may be ahead of the branch on
purpose: an interrupted attempt leaves it uncommitted, and a commit that failed leaves the count it could not keep only
there (a refused step leaves its `stopped` there too). Which record a run takes when the working tree's record is not
the one winch wrote last, or when there is no trace of it, is in the table of the trace below. After a move, the record winch set aside is taken when it is the one winch wrote last and the branch's
record did not change across the move (a new start on a default branch that moved on), so the count a failed commit
could not keep survives; otherwise the branch's record, which another clone wrote since, wins. The two records are
compared after both are read, as version 4, so a branch whose record was only rewritten from an older version to version 4 has
not changed. A set-aside record that is not a valid record of this item is dropped for the branch's record when there is
no trace (below), except one of a version this winch does not read: that one is refused like a record of that version on
the branch, because it may come from a newer winch, and dropping it would lose what it counted. winch writes it back at
the path it was set aside from before it refuses, so the next run finds it in the working tree and refuses it again;
when that write fails, a second line on stderr says so. When the branch's own record is the one of an unreadable
version, the set-aside record is not put back, so the next run reads the branch's record and is refused too. On each of
the three ways a version 1 record is read as version 4.

**The trace of the record winch wrote last (#20).** Each time winch writes the record into the working tree (before the
attempt, a refused step's stop, after the attempt, before each commit, and after a plan that is incomplete or has open
questions, which is not committed), it first writes the record's git blob id (`git
hash-object --no-filters`) to `winch/records/<ref>` in the working tree's git directory (`git rev-parse
--absolute-git-dir`; `.git/winch/records/<ref>` in a plain clone), through `src/files.ts` like its other own files. It
writes the record also when the trace cannot be written, and says so on stderr: the older trace then names another
record. After the attempt the trace is written again with winch's other own files, so a trace the agent changed does not
last. The next run compares; "the branch" below is the commit the branch starts at, and for a set-aside record also
the commit the working tree was on before the move:

| The working tree's record                                                                                                                 | The run                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| is the one the trace names, or there is no trace                                                                                          | takes it, as described above                                                                                                                                                                                                               |
| of a version this winch does not read                                                                                                     | refuses it, as above, whatever the trace says                                                                                                                                                                                              |
| is another (or none), and the branch holds the one the trace names                                                                        | takes the branch's record and says so on stderr; nothing winch counted is lost                                                                                                                                                             |
| is another (or none), and it is the branch's (or the branch holds none either); for a set-aside record, it is the one the new start holds | takes the branch's record (an empty one) and says so on stderr: a person chose it (below). Across a move, a record equal to the one in the commit the tree was on is no change, is not set aside, and the record at the new start is taken |
| is another (or none), and none of the above holds                                                                                         | refuses, with no journal entry; a set-aside record is put back first, so the next run refuses it again                                                                                                                                     |

The refusal is the case where the record winch wrote last is gone: what it counted beyond the branch's record, the
attempts whose commit failed and a `stopped`, is lost with it, and a person decides how to go on. The message names the
record and both ways out: `git checkout HEAD -- <path>` (or removing the file when the branch holds no record) goes on
from the branch's record, and a record committed on the item branch is the branch's record. When the branch holds the
one winch wrote last, taking it loses nothing, so no person is needed: that is the case of an agent that wrote the
record and kept winch from writing it again, for example by taking the write permission of the item folder. The
interrupted attempt and the commit that failed keep working, because winch wrote the record they leave and the trace
names it: `test/publish.test.ts`, "keeps the count a failed commit could not keep, also across an interrupted attempt,
without a move", and, across a move, "completes after an interrupted first attempt when the default branch moved on in
between" and "keeps the count a failed commit could not keep when the default branch moved on in between".

Without a trace, the working tree's record is taken as before: a clone this winch has not written a record in, as after
an upgrade from 0.0.1, whose uncommitted count must survive. What stands at the trace's path and is not a trace winch
wrote (a link, a directory, other content) names no record. What this holds against: an agent, a person or a tool that
changes the working tree's record, and winch that cannot write it again. What it does not hold against: the git
directory is not out of the agent's reach, since a process the agent starts runs as the same user; an agent that also
writes the trace with its record's blob id, or removes the trace, and keeps winch from writing the trace again (or a
process it leaves behind that does so after winch's writes) gets its record taken. Nor does it hold against an agent
that puts the working tree's record back to the branch's, or removes it when the branch holds none, and keeps winch from
writing it again: the next run then goes on from the branch's record (the fourth row), so what winch counted only in
the working tree is dropped; nothing is added. That needs a sandbox or another user for what the agent starts, which is
out of scope here. A record changed by hand between two runs is no longer taken as
it is: it is not the one winch wrote last.

### Limits

`src/limits.ts` decides from the record and `limits` of the setup loaded from the remote, as pure functions; each
returns null when the next thing may start, else the reason. A limit left out of the setup (null) sets no limit; why is
in [setup.md](setup.md), "Schema version 1". `winch run` does not start without `limits.rounds` and
`limits.fix-attempts` (below, "The loop limits").

- `budgetRefusal(counters, limits)`: whether a step may start. It refuses when `counters.knownCostUsd` is at or above
  `limits.budget-usd`. Attempts of unknown cost are not guessed: only the known costs are summed, as the metrics comment
  does; when there are attempts of unknown cost, the reason says how many are not in the sum.
- `roundRefusal(record, limits, loop)`: whether one more round of the plan review loop or of the code review loop may
  start. It refuses when the loop's rounds in `rounds` reach `limits.rounds`; each loop is compared on its own, so the
  rounds the plan used do not shorten the code review loop.
- `fixAttemptRefusal(record, limits, phase)`: whether one more fix attempt of the phase may start. It refuses when the
  phase's `fixAttempts` in `phases` reach `limits.fix-attempts`; a phase the record does not hold yet has used 0. The
  fix attempts of a review round are not counted here.
- `fixRoundRefusal(record, limits, round)`: whether one more attempt of the fix of code review round `round` may start
  (#46). It refuses when that round's `fixAttempts` in `rounds.codeReview` reach `limits.fix-attempts`; each round is
  counted on its own, apart from the phases and the plan review loop.

`winch step` asks `budgetRefusal()` before every step, in `prepare()` right after the record is read (step 3 of "winch
step"). A refused step exits 1 with `winch step: refused to start <step> for item <ref>: <reason>` on stderr and
writes `stopped` (`reason` `budget`, the step, and `round`: the attempt's round from `AttemptOptions.round`, null for
a step without one, which is every step the command line runs today) into the record in the working tree; `winch step`
commits and pushes nothing for it, posts nothing on the item and sets no signal. Inside `winch run` the refusal becomes
the run's stop (below, "The stop"), which commits and pushes that record. When that write fails, a second line on stderr says so
and the step is still refused. Where it stands among the refusals: after who may start a run on CI, the profile and
its account, the item (closed or not), the item branch and the checks of winch's own paths, and the record's own
checks; before `requirements.md` and the record are written, the skill copy, the journal's start record and the agent.
It cannot come earlier, because the counters are in the record, which is known only once the working tree is on the
item branch. It comes before the journal and the agent, so a refused step is no attempt and leaves no journal entry.
The others come first because each of them would refuse the step whatever the budget says, and a refusal on CI must
still reach the item. A `stopped` already in the record refuses nothing: the budget is compared again from the counters
and the setup on each start, so a higher `limits.budget-usd` lets the next step run. `winch run` clears `stopped` in
the record of the first step it completes after a stop (below, "Going on past a stop"); `winch step` alone keeps it, and its publishing
commits it.

### The plan and its completeness check

The phases after a plan are held to it, so winch, not the agent, says whether a plan can be carried out:
`src/completeness.ts` judges the shape of `plan.md` against `requirements.md`. It is a function of the two texts
(`checkCompleteness(requirements, plan)`), returns what is missing, the open questions and the conditions a person
checks, and is tested on texts (`test/completeness.test.ts`). It judges the shape only; whether a condition is worth
checking is the plan review's (below, "The plan review"); how a phase is held to it, below, "The phase step". What
`winch run` does with the check's result is in "winch run" below.

The two sections of `requirements.md` it reads, which the take writes from the item ("The take", below):

```markdown
## Criteria

- C1: <criterion>
- C2: <criterion>

## Resources

- R1: <a path or a URL the description links> (read <date of the take>)
```

A criterion or resource is a top-level list item `- C<n>: <text>` or `- R<n>: <text>` (`n` from 1, text not empty;
indented lines that follow continue it). Other lines in those sections name nothing. Only the sections before the
first `## Description` section count, and the take writes the description under that heading, last, so nothing the
description holds (a `## Criteria` heading, a `- C9:` line, a fence it never closes) adds or hides an identifier; a
`requirements.md` without `## Description` (one winch 0.0.1 wrote, or a fixture) has no criteria and no resources to
assign. The rest of the check still holds.

The sections of `plan.md`, each a `## ` heading (letter case and spacing of the title do not matter; a heading inside
a fenced code block is no heading; a line that opens with three backticks and holds another backtick after them opens
no block, as in CommonMark):

| Section                  | Written by | Checked                                                                                                                                                                                            |
| ------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `## End state`           | agent      | there once, not empty                                                                                                                                                                              |
| `## Resources`           | agent      | at most once; an entry `- R<n>: <text>` with text for each resource of `requirements.md`, and none for another; may be left out when there are no resources                                        |
| `## Phase <n> — <title>` | agent      | at least one; numbered 1, 2, … in order; an `Intent:` line; at least one condition                                                                                                                 |
| `## Open questions`      | agent      | there once; `none` (also `- none`, any case, a full stop) or the questions                                                                                                                         |
| `## Phases to do again`  | agent      | at most once, not empty, at level 2, the words in no other line; `none`, or only items `- Phase <n>: <why>` at the left edge naming phases the plan has; may be left out (below, "The phase step") |
| `## Vision`              | winch      | not read                                                                                                                                                                                           |

A condition is a top-level list item of a phase, with the indented lines that follow it:
`- [C1, C3] <condition> — check: <kind> — <how>`. The brackets at its start name the criteria it shows, one or
several, separated by commas; without brackets it names none. Every criterion of `requirements.md` must be named by at
least one condition. A `C<n>` the requirements do not have, or a label in the brackets that is no `C<n>`, is missing
in the result, so a misread or invented criterion is answered like an unassigned one; a bracket a `(` follows is a
Markdown link and names no criterion. The last `check:` that follows a separator (`—`, `–`, `-` or `--`) decides, so
a condition may hold `check:` in its own words (`npm run check:unit`): its kind is `agent-command`, `agent-product`
or `human`, and the text after it (separators dropped) must say how. A question is a top-level list item of
`## Open questions`, or the section's text when it has no list. These are the checks `checkCompleteness()` makes; the
table and this paragraph list them all, and the one below.

A phase agent may run only the commands of the setup's `checks`, exactly as written, so the plan step also passes
them (`checkCompleteness(requirements, plan, checks)`; the other callers pass none, and the rule is then off). The
rule reads only the `<how>` of a condition of kind `agent-command`, the text after `check: agent-command`. A code
span, text between matching backticks, is a command when it has at least two words (split on blanks) and its first
word is one of `git`, `grep`, `rg`, `find`, `sed`, `awk`, `diff`, `wc`, `ls`, `cat`, `head`, `tail`, `jq`, `gh`,
`sh`, `bash`, `npx`, or is the first word of one of the `checks` (today `npm`). A command that is not exactly one of
the `checks` (blanks at its ends trimmed) is missing from the plan: the line names the phase, the code span and the
commands of `checks`. A lone word is no command (a plan may write of "the `git` wrapper"), and nor is a file name or
quoted text such as `node hello.js --name Ann`: `node` is not on the list, because plans quote it as text a file must
hold. Code spans before `check:`, and conditions of kind `agent-product`, are not read; a condition of kind `human`
is read by the rule below.

With `checks` given, the same function also reads the `<how>` of a condition of kind `human`, because a command or the
diff decides what a person is then asked to look at. A `<how>` is refused when it holds a command code span (read
as above, whether or not it is one of the `checks`) or, outside code spans, the whole word `diff` or `diffs` in any
letter case. The span is checked first, one line per condition: the line names the phase and the condition and says
its `<how>` names ``the command `<span>` `` or `the diff`, which decides it without a person. A refused condition still
goes into `human`, and callers without `checks` behave as before, so a plan admitted before this rule still stops on
its `human` condition and still blocks the merge; `agent-product` is not read. The rule does not catch a `<how>` that
is decided by a file and names neither (a file's content, "lines changed", "under 30 lines", a span such as
`diff.patch` or `src/diff-view.ts`); the plan review judges those. A condition about the change's scope has a third
route besides a file to read and the scope in `## End state`: `agent-command` where the `<how>` asks for the agent's
statement in the phase file, which the code review then decides against the diff.

The kind of a check says who shows the condition, and where:

| Kind            | Who shows it, where                                                                                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-command` | the agent that carries out the phase, itself, in the repository: by a command it may run (the commands of the setup's `checks`; the plan step gets `setup.yaml` among its inputs) or by reading named files; `<how>` names the command or the file and what must be there |
| `agent-product` | an agent in the running product, as its user would see it. No step checks such a condition yet, so the skill uses it only when nothing in the repository can show the condition                                                                                           |
| `human`         | a person, because it needs a person's judgement; the run stops once that phase is committed                                                                                                                                                                               |

Three results besides complete (`resultOf()`); an open question wins over what is missing, because the answer may
change the plan:

| Result         | Journal                           | Record                                                                                                      | Published          | Exit, stderr                                                                                                              |
| -------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| incomplete     | `failed`, cause `incomplete-plan` | counted, in the working tree only                                                                           | nothing            | 1; what is missing, and that the next attempt gets `completeness.txt`                                                     |
| open question  | `blocked`                         | counted, `stopped` `open-question` (the step, the attempt's `round`, as the budget stop), working tree only | nothing            | 1; the questions, and where the stop and the plan are                                                                     |
| `check: human` | `completed`                       | as any completed attempt                                                                                    | the plan, as usual | 0; one line per such condition, because the run will stop once that phase is committed; only when nothing else is missing |

"Nothing" means no commit, no push, no pull request, no state or metrics comment and no signal, as for the budget stop
(above, "Limits"). An attempt that publishes nothing leaves the stamped plan and the counted record in the working
tree only, and nothing on the branch: a machine that throws its working tree away (a CI runner) loses both. A
`stopped` `open-question` stays in the record and is committed by the next publishing, until a `winch run` that goes
on past it clears it. Inside `winch run` the open question becomes the run's stop of kind `question`, which commits
the plan with the record and sets `needs-human`, and an incomplete plan gets another attempt within
`limits.fix-attempts` (below, "winch run"). This item counts nothing for retries and adds no key to the setup: one `winch step plan` is one attempt,
and the count belongs to the run that repeats it. The attempt is still counted in the record's counters, as every
ended attempt is; the record in the working tree carries the count, and the next publishing commits it. The plan
stays in the working tree, with winch's `## Vision`: a person reads the questions in context there, and the next
attempt starts from it.

Where the next attempt's `completeness.txt` comes from. One `winch step plan` is one process; the next attempt is
another. Unless the caller hands its own files (`AttemptOptions.handed`), a plan step computes the file at the start,
after the item branch is entered and `requirements.md` is written: it reads `plan.md` in the item folder with the
artifact checks (no stale rule), runs the check against this attempt's requirements, and hands the check's text when
the plan is not complete. An absent plan, one that fails the artifact checks or is not UTF-8, and a complete one give
no file. Nothing the agent wrote is taken as winch's verdict: a plan a person completed between two runs gives none.

`## Vision` is winch's. After the agent exits and the plan passes the artifact checks, winch drops every section the
agent put under that heading and adds one at the end holding `none in repo` when the attempt got no `vision.md` (the
default branch holds no file at `paths.vision`) and that path otherwise (`stampVision()`). A dropped section runs to
the next `# ` or `## ` heading outside a fenced code block, which is kept. Every other byte, line endings included,
stays as written; winch only adds a `\n` when the agent's last line has none, and writes its own section with `\n`.
A plan that is not UTF-8 cannot be rewritten and is a `wrong-artifact`. The stamped plan is what is checked,
committed and written back into the working tree. The "differs from before the
attempt" rule compares the plan without any `## Vision` section (`fingerprintOf()` in `src/step.ts`), so neither a new
stamp nor an agent that only rewrote that section makes an unchanged plan fresh; the exemption of a pending publishing
still compares the exact bytes before the attempt with the record's `publishing.sha256`. When the agent leaves those
bytes as they were, the plan keeps its stamp: winch stamped it in the attempt that wrote it, with the vision that
attempt was given, and publishes it unchanged, even when the default branch holds another vision file by now. The
check still runs on it.

What the check does not hold, by field (the plan review judges these, below): a criterion named in brackets on a
condition that does not show it; a condition that restates the criterion; a `check:` whose `how` names a command that
does not exist or cannot show the condition, or `agent-product` for something only running it can show; `human` used
for what a command could check, unless its `<how>` names a command or the diff (the completeness check refuses that);
an `Intent:` or `## End state` with any text; a resource entry `nothing` for a
resource the plan does need; `none` under `## Open questions` for a decision the plan quietly took; and phases that are
not each a change that can be finished and checked on its own.

### winch's block in a step's file

Some fields of a step's file are winch's, not the agent's: what the attempt was about (the plan it judged, its round,
its profile). winch writes them after the agent exits, in a block at the start of the file, over whatever the agent
put there (`src/block.ts`). `plan-review.md` is the first file with a block (#40); the later step files
(`phases/<N>.md` of #43 with `phase`, `attempt`, `plan-sha256` and `profile`; `review.md` of #45 with `commit`, `round`
and `profile`) use the same block with their own fields. A step names its fields in
`StepDefinition.block`, in the order winch writes them.

The syntax:

```
---
plan-sha256: 9f2c4e0a7d1b3c5e8f6a2d4b7c9e1f3a5b8d0c2e4f6a8b1d3c5e7f9a2b4d6c8e
round: 2
profile: "opus-sub"
---
# Plan review: Add a greeting
```

- A block is a line `---`, any lines, and the next line `---`, at the very start of the file. A `---` line with no
  closing one opens no block, and a `---` line anywhere else is the agent's text. Each field is a line
  `<key>: <value>`; a key is lower-case letters, digits and hyphens. winch writes `\n` line endings; a block it reads
  may have `\r\n`.
- The values are written so that no line can break the block: `plan-sha256` as 64 lower-case hex digits, `commit`
  (the tip of the item branch when the attempt started) as the commit's full id in lower-case hex, `round`,
  `phase` and `attempt` as whole numbers, `profile` as a JSON string (a profile name may hold any character).
  `phase` is the phase the file is about; `attempt` counts the attempts of that phase under its count of fix
  attempts, 1 plus `phases[N].fixAttempts` of the record when the attempt starts (below, "The phase step"). A reader takes a key given
  twice as no value.
- winch drops every block the file starts with and puts its own in their place. Every byte after them stays as the
  agent wrote it, line endings included, and winch adds nothing at the end (unlike `## Vision`, which needs a final
  line break before it). So a stamped file stamped again with the same fields does not change, and an agent's own
  front matter at the start of the file is gone; the skill says not to start the file with `---`, since everything up
  to the next `---` line would go with it.
- The rule "the content differs from before the attempt" compares the file without its blocks (`fingerprintOf()` in
  `src/step.ts`), so neither winch's new block nor an agent that only rewrote a block makes an unchanged file fresh.
- A reader takes winch's fields only from the block, never from the agent's text: a `round:` or `plan-sha256:` line
  the agent writes below the block counts for nothing. The other way round, what the agent has to say is never taken
  from a block: a phase's result field `status:` stands in the agent's text (below, "The phase step"), and one in a
  block the agent put at the start goes with that block. A file that is not UTF-8 cannot take a block and is a
  `wrong-artifact`.
- The stamped file is what is checked, committed and written back into the working tree, so the working tree holds
  what the branch holds.

These are the rules `## Vision` set for a plan (above), applied to a block at the start instead of a section at the
end: a block at the start is read without reading the rest, and GitHub shows it as a table above the text.

### The plan review

A complete plan is right in form, not necessarily in content. No phase starts until one version of the plan is
admitted, and in a run without a person the admission comes from the step `plan-review`: another agent, in a fresh
process, with the skill `winch-plan-review` (#40). It is the first step whose agent judges another agent's work, so
what it writes is checked by winch and counted by winch, never taken at its word.

What the reviewer is given: the item folder with `requirements.md` and `plan.md`, the prompt with its round
(`Review round: <n>`), and the input directory with `setup.yaml`, `lessons.md` and, after an attempt whose file
winch could not count, `review-check.txt` (above, "Step inputs"). Not the vision: the reviewer judges the plan
against the requirements and what the phases need. The vision lies in the repository (`docs/vision.md` here), and
only the skill's instruction keeps the reviewer's `Read` from opening it; nothing in winch does.

`plan-review.md`:

| Field / section | Written by | Content                                                                                                           |
| --------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| the block       | winch      | `plan-sha256` (the SHA-256 of `plan.md` when the attempt started), `round` (the attempt's round), `profile`       |
| `Verdict:`      | agent      | one line, `approve` or `request-changes`                                                                          |
| `## Findings`   | agent      | `none`, or findings `### F<n>. critical — <title>` or `### F<n>. note — <title>`, each with Where, What, Why, Fix |

The check after the stamp (`parsePlanReview()` in `src/plan-review.ts`), on the text after winch's block. It refuses
what it would otherwise have to interpret, so that what winch counts is what the rendered file shows. Lines in a
fenced code block are never a heading, a verdict or a part. Each problem names its line in the file as committed
(winch's block counted) and the rule, so a failed attempt can be told from its message alone. The rules, complete:

- exactly one verdict line: a line of its own whose text, without the emphasis marks `*`, `_` and `` ` `` and up to
  three leading blanks, starts with `Verdict:` (any case), and whose value is `approve` or `request-changes`. A
  `Verdict:` line in a list item (`-`, `+`, `*` or a number; list marks are taken off before emphasis marks), an
  indented block (four blanks or a tab) or a heading is refused, and so is one anywhere after `## Findings`: the
  verdict line stands above it and is never the text of a finding's part. A list item holds more than the line with
  its mark: winch takes it to go on until a fence, a line at the left edge that follows a blank line, or a heading at
  the left edge (an indented heading does not end it), so an indented verdict in the item's second paragraph and one
  right under an item's line are refused too. A verdict after backticks that do not close on their line is refused up
  to the next blank line or fence, because the rendered file may show it as code: a blank line before the verdict, or
  closing the backticks on their line, makes it count. A verdict starts a paragraph: the line above it is blank, a
  heading, a thematic break, or the end of a fenced block as the reader tracks it (not any line that starts with three
  backticks), or no line stands above it after winch's block. Any other verdict is refused with its line, because the
  rendered review may show it as part of the text above it (a link definition's title over three lines, a code span, an
  autolink) and every such construct lives inside one paragraph; a blank line before the verdict makes it count;
- exactly one `## Findings` section; without findings it holds the one line `none` (also `- none`, `_none_`,
  `**none**`, any case, a full stop). A `none` line anywhere in `## Findings` beside a finding is refused;
- a heading is any line that is an ATX heading in CommonMark (up to three blanks, one to six `#`, then a blank or the
  end). A heading whose title starts with `F<n>` (any case) is a finding heading and must be exactly
  `### F<n>. <level> <separator> <title>` under `## Findings`: the level `critical` or `note` (any case), the
  separator `—`, `–`, `:`, `--`, or `-` with blanks around it, findings numbered F1, F2, … in order. A finding heading
  of another level, or outside `## Findings`, is refused, and so is any other heading of level 3 to 6 inside
  `## Findings`;
- each finding has `Where:`, `What:`, `Why:` and `Fix:` once each, none empty; a part goes on over the lines after it,
  a fenced block among them, and their order is free. A part whose text is only a thematic break (`---`, `***`,
  `___`), only a link or footnote definition (`[x]: …`) or blank is empty. winch takes every paragraph or list item that
  starts with `[label]:` for a definition, which the rendered file does not show, also where the rendered file does show
  it (`- [C1]: add npm test`), and does not tell text that follows a definition in the same paragraph from the
  definition's title, so neither counts. On the part's own line (`Fix: [x]: …`) and on the lines right after it the same
  characters are text;
- refused as whole constructs, because the rendered file may show something else than the text winch reads:
  - raw HTML anywhere outside a fence and a code span: a `<` followed by a letter, `/`, `!` or `?`. A code span is read
    as CommonMark reads one that opens and closes on its line: a run of backticks is never split, it closes at the next
    run of the same length, and a backslash before a run outside a span takes one backtick out of it. A span over
    several lines hides no such `<`: after a run that does not close on its line, every such `<` on the lines after it,
    up to the next blank line or fence, is refused, in backticks or not and also when the span has closed in between,
    because which text the rendered file shows as code then depends on where the paragraph starts and ends. On the line
    of that run itself, a `<` in backticks that close there passes. Without such a `<`, a span may go over lines that
    hold no verdict;
  - a block quote: a line whose first mark, after blanks and list marks, is `>`;
  - a fence line (three backticks or tildes) that does not start at the left edge (indented, or after a list or
    quote mark), and a fence still open at the end of the file. The rule is for the lines that open and close a
    fence: a line inside a fence that looks like one is what the block shows, and it counts as text of a part;
  - a heading right after a list mark, and a line of only `-` or `=` right under a line of text (it makes that text a
    heading);
  - a byte order mark (U+FEFF), and a carriage return without a line feed after it, which ends a line for winch and
    CommonMark and not for every reader;
- two counts that do not read Markdown, on the raw lines of the agent's text, fences and code included: the lines
  whose first word (the first run of letters and digits that starts with a letter, whatever marks or blanks stand
  before it) is `Verdict` (any case) are exactly the verdict line winch counts, and the lines whose first word is
  `F<n>` (any case) are exactly the finding headings winch counts. A line beyond either is refused, so a verdict or a
  finding that a construct the rules above miss would hide (bold, a table, a fence) is refused rather than counted
  or dropped. A finding named inside a line (`like F2, …`) is not counted;
- `request-changes` if and only if at least one finding is `critical`.

The reviewer's file is held to a shape, not to a judgement: winch cannot tell a good finding from a bad one, only that
the verdict and the levels agree and that each finding names a place and says why.

What happens to the file:

| What the check finds | Outcome                  | Committed                                                         | Record                                                      |
| -------------------- | ------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------- |
| `approve`            | `completed`              | `plan-review.md`, `requirements.md` and the record, in one commit | `admission`: `planSha256`, `way` `review`, the round        |
| `request-changes`    | `completed`              | the same                                                          | `admission` null                                            |
| a rule broken        | failed, `invalid-review` | nothing                                                           | counted, in the working tree only, as for `incomplete-plan` |

The reader of the run (`planReviewFacts()`) takes the round and the plan's SHA-256 from winch's block only, and the
verdict only from UTF-8 text whose block holds both and which passes the check. A file winch did not stamp (one a
person committed) gives no verdict, and the review is done again. The row `plan` writes the plan again only for a
`request-changes` of the loop's last round; a review of another round (a `round: 99` a person wrote, say) sends the
run to `plan-review`.

The admission is part of what the approving review commits, not a station of its own: one commit holds the approve,
the plan's hash and the round, and no action of winch runs between them. One case leaves the record with an
admission that no committed review backs: winch killed (SIGKILL, power loss) after it wrote the working tree's record
and before the commit or the reset below. The next run takes that record (the trace names it); `admitted()` still
refuses a phase, because the committed `plan-review.md` does not approve; and when the next plan review fails, its
"Record a failed plan-review attempt" commit carries that admission to the branch. Such an admission always names a
plan a review approved, since it is written only for an approve that passed every check, and the next approve or
`request-changes` replaces it. In the history it shows as a record commit with `admission` but no `plan-review.md`
with `approve` in the same commit. That the next plan review starts from an admission the committed review backs, or
null, is left to a later item; writing the record after the commit instead would lose the trace's safety in a crash. When the commit that carries the review fails (`publish-failed` before anything was committed), the record goes
back, in memory and in the working tree, to the admission it had at the start of the attempt before any later commit
of the record (`test/run.test.ts`, "keeps the admission out of the record when the commit of the approving review
fails"). `admission.planSha256` is the `plan-sha256` of the block, which is the SHA-256 of the committed `plan.md` the
reviewer read: a plan review starts only when `plan.md` in the working tree is the one the item branch holds (else it
is refused before the agent, exit 1, naming the file), and the reviewer may not change `plan.md` (its row in
`STEP_RULES` allows only `plan-review.md`; a review that changes the plan fails `out-of-bounds` and admits nothing).
A `request-changes` sets `admission` to null, so the record holds the admission of the last review's plan or none.

No phase starts without an admission of the plan the branch holds now. The rule is in one place, the row of
`plan-review` (`admitted()` in `src/stations.ts`), which is the only way on to `phase`: the record's `admission` must
name the SHA-256 of the committed `plan.md`, its `way` must be `review`, and the committed `plan-review.md` must
approve that plan in that round. The last part covers a record whose commit failed after it was written into the
working tree with the admission (`Publishing` writes the record before the commit): the working tree's record is the
one winch goes on from, but without the approving review on the branch it admits nothing, and the review is done again
in the same round. A plan changed on the branch after its admission, by a person or another clone, is reviewed again
in a new round. Tests: `test/stations.test.ts` and `test/run.test.ts`, "does not start a phase when plan.md differs
from admission.planSha256".

`invalid-review` is the agent's to repair: `plan-review` lists it in `StepDefinition.retry`, so inside a run it gets
another attempt within `limits.fix-attempts`. The next attempt is told what was wrong in `review-check.txt`, which
winch makes at the start of that attempt from the `plan-review.md` the working tree holds when it is not the one the
branch holds: winch runs its own check on that file and hands the sentences when it fails (`checkHandOver()` in
`src/step.ts`). Nothing the agent wrote is taken as winch's verdict, as for `completeness.txt`. Any other failure of a
review (no file, an empty one, the agent's exit) stops the run, as for every step.

Each attempt writes the review anew (`StepDefinition.fresh`). Before the agent starts, after every refusal of the
attempt's preparation, winch removes `plan-review.md` from the item folder, committed or not, without following a
link, and says so on stderr; when the attempt ends without one, for any reason, a failure of git right after the
removal among them, winch writes back the one the start commit holds, so the working tree is at the branch again
(`test/run.test.ts`, "puts the committed review back when an attempt of a later round leaves none"). Why: a review judges the plan as it stands, and the file of an earlier round, an
interrupted attempt or another step's agent must not become this attempt's result.

- A review interrupted and started again. The run does the review again in the same round, because its file lies
  uncommitted in the working tree (above, "Where the run is"). The repeated attempt starts without that file, so when
  its agent writes the same bytes the interrupted one wrote, the file is new to this attempt: not stale, it completes.
  The stale rule never fires for the review, because nothing stands at the path when the agent starts; an agent that
  writes nothing fails with `no-artifact`. `test/run.test.ts`, "completes a repeated review that writes the same bytes
  as the interrupted one left uncommitted".
- A new round's review may say what the last round's said, word for word (a minimal approve is two lines), and is not
  stale for it.
- A `plan-review.md` that a failed attempt left uncommitted is not set aside when winch has to move the working tree
  to another commit of the item branch (as `plan.md` is, above, "Item branch"): the move is refused, naming it, until a
  person removes it. Its next attempt would remove it anyway; between two attempts of one run the tree moves only when another clone
  pushed to the item branch meanwhile.
- A `plan-review.md` put into the item folder by anyone (an approve the plan's agent wrote out of bounds and that the
  failed plan attempt left there) is removed, so it cannot be committed as the reviewer's: `test/run.test.ts`, "does
  not take a plan-review.md that stood uncommitted in the item folder as the reviewer's".
- An approve of the plan review is committed, with the admission, unlike the approve of the code review (#45), which
  commits nothing. So `StepDefinition.uncommitted` stays unset for `plan-review`, and the run reads its end of the
  plan review from the branch alone.

The loop. After `request-changes` with a round left, `plan` runs again in a fresh process, in the round of that
review (`Review round: <n>`), with the committed `plan-review.md` in the item folder beside its usual inputs, the
vision included. `skills/winch-plan/SKILL.md` says what to do with it: the plan is written again for the same
requirements, each `critical` finding is met or answered in the plan where it points, and the rest of the plan stays.
An answer is a line `Answer to F<n>: …` of its own after a blank line, never inside `## Open questions` (where the
completeness check takes it as an open question) or indented under a condition (where it becomes part of the
condition, its `<how>` among it); `test/completeness.test.ts` pins both, and that a line of its own changes nothing.
The next reviewer does not see the review the answer answers, and `skills/winch-plan-review/SKILL.md` says how to
judge the plan with it. Then `plan-review` again, in a new round. The loop always ends on a review; with
`limits.rounds: 3` the third `request-changes` stops the run with `rounds` before any phase (below, "Rounds").

What the checks hold against an agent that wants a plan admitted or a round not counted, and what they do not:

- a verdict in two places: two verdict lines are refused, and so is a verdict in a quote, a list, an indented block,
  a heading, raw HTML or after `## Findings`; any other line whose first word is `Verdict`, in a fence, a table or
  bold among them, is refused by the count; a verdict in the agent's own block at the start is dropped with the
  block;
- a stamp of its own (`plan-sha256`, `round` or `profile` at the start or anywhere else): the start is winch's and
  replaced, and the reader takes the fields only from winch's block; a block hidden behind a byte order mark is
  refused;
- a critical finding the rendered file shows and winch would not count: a finding heading of another level, inside a
  quote or a list, underlined into a heading, in raw HTML (`<h3>`), or outside `## Findings` is refused; any other
  line whose first word is `F<n>` (bold, a table, a fence) is refused by the count; one indented by up to three
  blanks is a heading, as in CommonMark, and is counted; a finding without a level, or with another level, is
  refused;
- text the rendered file shows elsewhere than winch reads it: a fence that a list item or a quote would end, an
  unclosed fence, raw HTML and block quotes are refused whole, whatever they hold;
- an approve beside a critical finding, or `request-changes` without one: refused;
- the plan changed during the review, so the approve would be of other bytes: out of bounds, and the block names the
  plan as it was at the start;
- an approve left uncommitted for the next attempt, or put there before it: removed before the agent starts;
- an admission written into the record by the agent: winch writes the record from memory, and the agent's change to
  its own files is left out;
- the round: winch's, from the record, never the agent's; a review cannot open or skip a round.

Not held: a reviewer that approves a bad plan, or writes findings that are wrong, in the right shape; a `note` that
should have been `critical`; a heading that is no finding heading (`### Critical: x`) outside `## Findings`, which a
reader may take for one and which the count does not see, its first word not being `F<n>`; a verdict word in
characters that look like Latin letters; a Markdown construct the rules do not name that shows a line differently
(the two counts still hold for verdict and finding lines); a reviewer that reads the vision
(only the instruction forbids it). The trials show how the skill behaves on two plans (docs/testing.md, "Skill
trials"); they are evidence about a model, not a check of each run.

### The phase step

A phase is one `## Phase <n>` of the admitted plan, carried out by the step `phase` (#43): an agent in a fresh process
with the skill `winch-phase`, the item folder, the phase number (`Phase: <n>`, `WINCH_PHASE`), the input directory
(`setup.yaml`, `lessons.md`, `vision.md`, and after a red attempt `checks.txt` and `failed-attempt.patch`), file
tools, and a shell for only those commands of the setup's `checks` that a permission rule can carry (above, "The write
boundary, the checks and the change"); the prompt names the others as checks winch runs itself after the agent, and a
condition one of them shows is left to winch's checks after the agent, with that check's row of `## Checks by winch`
as its proof. It changes code within its boundary and writes `phases/<n>.md`. Only `winch run` runs it, which gives the
phase: `winch step phase <ref>` exits 2 (`the step phase needs its phase as a whole number from 1, and none was given:
winch run gives it`). No phase starts before the plan on the branch is admitted (above, "The plan review"); the phase
carries out the committed plan, whose SHA-256 goes into its block.

The file and who writes what:

| Part                    | Written by | Read by winch                                                                                         |
| ----------------------- | ---------- | ----------------------------------------------------------------------------------------------------- |
| block                   | winch      | `phase`, `attempt`, `plan-sha256`, `profile` (above, "winch's block in a step's file")                |
| `status:`, `again:`     | agent      | yes: the result field, below; `status: done` or `status: stop`, above the first `## ` heading         |
| `## Conditions`         | agent      | no; each condition of the phase with its proof (the command and its output, or the lines read)        |
| `## Deviations`         | agent      | no                                                                                                    |
| `## For the next phase` | agent      | no; the next phase reads it                                                                           |
| `## Stop`               | agent      | yes: `none` or empty with `status: done`; the reason with `status: stop`                              |
| `## Checks by winch`    | winch      | no; winch drops what the agent put under that heading and writes its own run of the checks at the end |

`attempt` is 1 plus the phase's `fixAttempts` in the record when the attempt starts, so it is in the same commit as
the record entry that explains it; a journal id would point into a file that is not on the branch. An attempt after a
stop that was not for red checks (a file that does not let the phase count as done, an agent that failed) carries the
same number as the one before it.
`plan-sha256` ties the file, and a stop in it, to the plan it was made under. The step is `fresh`: the phase's file
left by an earlier attempt (a stopped one, or the one of a phase done again) is removed from the working tree before
the agent starts and put back when the attempt ends without a result, and the clean-tree check at the start does not
count that path.

A phase is done when, after the agent, the file passes the artifact checks, its result lets it count as done, every
path the agent changed lies within the boundary of `phase`, and winch's own run of the checks is green; then winch
commits the change with the file, pushes, and records `phases[N].commit` (below, "Where the run is", the phase
entry).

**The result field.** A phase counts as done only after a well-formed `done` (`phaseStop()` in `src/phase.ts`, #74),
because a stop passed over commits a change the agent said should not be committed. Nobody has to read a stop out of
the agent's prose: the agent writes the result as a field, and everything winch cannot read as that field stops the run.

```
# Phase 2 — Greet by name

status: stop
again: 1

## Conditions
```

- `status: done` or `status: stop`, between the title and the first `## ` heading, at the left edge, in lower case and
  without marks. Only blank lines, one level-1 heading and, with `stop`, one line `again:` may stand there; any other
  line (text, a comment, a fence, a second field, a second level-1 heading, a heading of level 3 to 6) makes the field
  malformed. The place is above everything the agent quotes, so no output, unclosed fence or tag before it can hide or
  fake it, and a narrow place can be held to one shape without a Markdown parser.
- `stop` gives its reason in `## Stop`. `again: 1, 2` names the earlier phases whose finished work has to be attempted
  again; without the line it is this phase alone, which every later attempt starts again anyway. winch shows the
  numbers with the reason (the run's comment) and undoes nothing by them: which finished phases are done again is what
  a reviewed plan says under `## Phases to do again` (below).
- Why a field the agent writes, and not winch's block: the block holds what winch knows, and winch writes it over what
  stands there. The result is the agent's claim. A `status:` in the block would be winch's copy of a claim it has to
  read from the agent's text first.

Both statements of the file must agree. `done` counts only with exactly one `## Stop` section outside a fence, empty or
`none`, and no other line of the agent's text that starts with the word `Stop`; `stop` needs exactly one `## Stop` with
text. Everything else is `malformed`, a stop for a person whatever its `Route:` line says: no field, another value,
`done` beside text in `## Stop`, `stop` without a reason, an `again:` that is no list of numbers. The stop names the
first fault of the field and the first of `## Stop`, says where a field it can read and `## Stop` disagree, and then
quotes the text of every `## Stop` that does not say `none`.

| `status:`                  | `## Stop`                             | The phase                                             |
| -------------------------- | ------------------------------------- | ----------------------------------------------------- |
| `done`                     | `none` or empty, no other line `Stop` | may be done: the boundary and the checks decide       |
| `stop`                     | text                                  | stops for a person; with one `Route: plan`, to `plan` |
| anything else, or no field | anything                              | stops for a person                                    |
| `done`                     | text, missing or twice                | stops for a person                                    |
| `stop`                     | `none`, empty, missing or twice       | stops for a person                                    |

The rule about other lines is the fuse `startsWithStop()`: a line counts when, after `&nbsp;` and numeric character
references (`&#83;`, `&#x2003;`) are decoded and every `<` up to the first `>` after it, Markdown marks and every blank
and format character at its start are taken away, it starts with `Stop` in any case as a whole word (`STOP`, `stop:`;
not `Stopping`), whether it is a heading, the text of a setext heading, raw HTML, emphasis, code, a quote, a list, a
table or a line in a code block. It strips nothing else, on purpose: not other named references (`&emsp;`,
`&ZeroWidthSpace;`), not a `>` inside a tag's quoted attribute or a comment. No list of such forms is ever complete, so
the fuse does not decide. An agent that stops says so in the field; the fuse only catches one that says `done` beside a
stop a reader would see. winch's own sections are not the agent's text: the block (and a block the agent put at the
start, which winch replaces) and `## Checks by winch`. A false stop costs one person's look. For the `## Stop` section
itself, an ATX heading is a line with up to three blanks, one to six `#`, then a blank or a tab, and a line ends at
`\r\n`, `\n` or a lone `\r`; an unclosed code block hides a `## Stop` after it, and the file is then a stop. With
`status: stop`, the text of the one `## Stop` is the stop, whatever it quotes. It sends the run back to `plan` when the
section holds exactly one `Route:` line outside a fence and outside an HTML comment, and it says `Route: plan`;
otherwise it is a stop for a person.

An item an earlier winch began (v0.1.0 and v0.1.1 knew no result field) goes on without a change to its files. A phase
the record holds as done stays done: `phases[N].commit` says so, and winch does not judge that phase's file again. A
committed file of a phase that is not done is a stop, and without the field it is a stop for a person: the next run
attempts the phase again from its start, as after any such stop. That also holds for one with `Route: plan` whose plan
was not written again yet: the phase is attempted once more instead of the plan, and when it still cannot be done, its
new file says so with the field and the run goes back to `plan`. The cost is one attempt; the other choice, an exception
for files without the field, would keep the old reading alive in every later winch. `test/phase.test.ts`, "goes on with
an item an earlier winch began".

`## Checks by winch` has one row for each command of `checks`, in order, with how it ended (`exit <code>`, its time
limit, a signal, not started) and its time; the commands after the first red one read `not run: an earlier command was
red`, and when winch ran none (a stop, or an attempt that failed before them) every row says why. Below the table come
the last 20 lines of each command's output, without terminal control sequences and with a line ended by a carriage
return kept, in a tilde fence longer than any tilde run that starts an output line after up to three blanks, so no
output line closes it and none is read as the agent's text. A
red attempt's file is not committed; its report is what `checks.txt` gives the next attempt in other words.

**A stop.** A file that does not let the phase count as done fails the attempt with `phase-stop`, which the journal
records as `blocked`, without a cause. winch runs no check, puts the tree back to the attempt's start and keeps the change as `failed-attempt.patch`
(as for red checks), and leaves the stamped file in the working tree; nothing is committed as done. The run then:

- for a stop for a person, stops with kind `question` and reason `phase-stop`, committing the phase's file with the
  record, and the comment quotes the stop. The next run attempts the phase again from its start, with the patch; the
  person changes what the stop was about first: the plan (a new plan is reviewed again before any phase), the
  requirements, or the repository. For a `malformed` file the comment says that it holds no result winch can count and
  names what is wrong, and that the file needs no repair, because the next attempt writes it anew; `## Checks by winch`
  says the same instead of naming a stop. A well-formed stop also takes an answer from a comment on the item, which
  sends the run back to `plan` as `Route: plan` does ("An answer from the item", below);
- for `Route: plan`, commits the phase's file with the record (`Send item <ref> back to plan from phase <n>`), pushes
  and goes on. The row of `plan` sees that the first phase not done has a committed file that routes to `plan` and
  names the plan on the branch (`sentBack()` in `src/stations.ts`), and the plan is written again, with the prompt line
  `Sent back by phase <n>: <file> says under "## Stop" why the plan cannot be carried out as it stands. Phases 1 to
  <n-1> are done.` The new plan is reviewed in a new round like any plan, so the way back counts against
  `limits.rounds` and, with no round left, stops with `rounds` at `plan` before the plan is written. A plan written
  again has another SHA-256, so the same file sends nothing back any more.

The way back and the finished phases. A plan written again may name, in a section `## Phases to do again`, the
finished phases that no longer fit (`- Phase <n>: <why>`, or `none`); the completeness check refuses a number the plan
has no phase for, any non-blank line outside a fence that is not such an item at the left edge (text, an indented line,
an item's second line, a nested item), and every other line in which the words `Phases to do again` stand, in any
letter case and in a code block too (a heading of another level, a bold or HTML or setext heading, a sentence), because
winch would pass over what a person reads there; a sentence that only mentions them costs one more attempt. When the plan review admits that plan, winch keeps in the record only the finished phases before the
earliest phase it names, and before the first phase the plan does not have; the rest, and the entry of the phase under
way, are dropped from `phases` (`keptPhases()` in `src/step.ts`), and the run goes on with the first phase not done. Once
the admission's commit exists, also when its push then fails, winch removes the unfinished files
(`failed-attempt.patch`, `checks.txt`) of every phase it dropped, so the phase done again starts afresh rather than from
a patch made under the old plan; a stop for a person answered without a new plan keeps the patch. Only the clone that
admits the plan removes them: a clone that kept a patch of a dropped phase and did not run that admission still hands
it over.
Rule: every phase after the earliest one that no longer fits is done again, also those the plan does not name, because
a later phase was carried out on top of the earlier one's change and under the old plan. A finished phase's commit
stays on the branch; the phase done again changes the code from there and writes its file again.

**Red checks, the environment and the count.** A red run of the checks is the change's to repair or the environment's
(`checksFailure()` in `src/phase.ts`):

| What happened                                                                  | Cause                | The run                                      |
| ------------------------------------------------------------------------------ | -------------------- | -------------------------------------------- |
| a command exited with a code other than 0, 126, 127, 137 and 143               | `checks-failed`      | another attempt within `limits.fix-attempts` |
| a command ran out of `limits.check-seconds`                                    | `checks-failed`      | another attempt within `limits.fix-attempts` |
| a check changed a file that is not ignored                                     | `checks-failed`      | another attempt within `limits.fix-attempts` |
| a command exited 126 or 127 (the shell could not run or find it)               | `checks-environment` | stops; no fix attempt used                   |
| a command exited 137 or 143 (killed by SIGKILL or SIGTERM under `sh -c`)       | `checks-environment` | stops; no fix attempt used                   |
| a command could not be started, or a signal winch did not send ended its shell | `checks-environment` | stops; no fix attempt used                   |
| the agent's process failed (`launch-failed`, `agent-exit`, `agent-error`)      | that cause           | stops; no fix attempt used                   |

Why 126 and 127 are the environment's: they are what `/bin/sh` answers for a command it cannot run or find, most often
a tool missing where winch runs the checks. A phase can also cause them (it breaks a script the checks run, or adds one
without `+x`), and a test that exits 127 on purpose is misread; the stop names the command, so a person can tell.
Why 137 and 143 are too: a command killed under `sh -c` leaves the shell alive, and it exits 128 plus the signal's
number, 137 for SIGKILL (the out-of-memory killer of a CI runner) and 143 for SIGTERM. The change cannot repair that,
and a fix attempt spent on it would get a `checks.txt` that blames the change. The known cost: a test that exits 137
or 143 on purpose is read as the environment's; the stop names the command, so a person can tell. A run that ran out
of `limits.check-seconds` is `checks-failed` first, also when the shell then exits 143 after winch's own SIGTERM.
Other codes above 128 (130, 134, 139) stay `checks-failed`: a crash of the tested program is the change's to repair.
A signal that ends the shell itself is the environment's too. The resume text of `checks-environment` asks for the checks to be made
runnable where winch runs them; the stopped attempt used no fix attempt.

The count of a phase's fix attempts is `phases[N].fixAttempts`, and `repeated` of the run does not count phases: one
count. Before another attempt the run asks `fixAttemptRefusal()`; when it allows one, the run adds 1 to the entry and
writes the record into the working tree (`keepItemRecord()`), without a commit, and the next attempt goes on from it
(its block's `attempt` is the new count plus 1). When the count is used up, the run stops with the failure's cause and
the stop commits the record with the count. A later run in the same clone, or in any clone after that stop, reads
that count: it attempts the phase once and stops at its first red checks again, until `limits.fix-attempts` is raised
on the default branch. Limit: the count reaches the branch only with the stop or with the phase's commit, so a run that
ends between two attempts otherwise (interrupted, or an error while opening the item) leaves it in this clone's
working tree only: when no stop committed the count, a resume in another clone counts the attempts from zero.
Committing it with every retry would make a commit per red attempt on the item branch. When a count does not grow,
nothing else in the program bounds the attempts but `limits.budget-usd`, and only when it is set and the costs are
known; `winch run` does not require a budget.

**A condition a person checks.** After the commit of a phase whose plan section holds a condition with
`check: human`, the run stops with kind `question` and reason `human-check`; the comment names each such condition and
the commit to check. winch does not record that a person checked a condition: the phase is done, so the next run goes
on with the phase after it. The phase's commit carries `humanCheck` `"due"` with `phases[N].commit` in the record, so a
run that ends before the stop (interrupted, a failed read, a refused push) leaves `"due"` on the branch, and the next
run in any clone stops with `human-check` first. A person who finds the condition not met commits a plan that names the
phase under `## Phases to do again`, which is reviewed before any further phase.

Not held: an agent that writes `status: done` and `## Stop` none and proves a condition with output it did not get (the
checks winch runs are the verdict, the proof in the file is evidence a reviewer reads); one that writes `status: done`
and `## Stop` none, and says elsewhere that it stopped, in words or behind a form the fuse does not strip; a condition
shown by reading a file that does not hold what the agent quotes; a `Route: plan` where a person was needed, or the other way round. The trials show how the
skill behaves on a phase that can be done and on one whose condition cannot be met (docs/testing.md, "Skill trials").

### The code review

After the action `pull-request`, the step `review` (#45) has another agent, in a fresh process, with the skill `winch-review`,
judge the change against the requirements and the plan. In a local run the review is advisory: what decides a merge
is the person who merges, not this verdict (docs/glossary.md, "reviewer"). On CI it is advisory too unless the setup
makes it binding (`reviewer.weight.ci`, below, "The binding review on CI"). It is the second step whose agent judges
another agent's work, and it is held to the plan review's rules (above), with the differences below.

What the reviewer is given: the item folder (`requirements.md`, `plan.md`, `plan-review.md`, `phases/<n>.md`, and from
round 2 on the round before's `review.md`, below), the prompt with its round (`Review round: <n>`), and the input
directory with `setup.yaml`, `lessons.md`, `diff.patch` and, after an attempt whose file winch could not count,
`review-check.txt`. Not the vision: the vision lies in the repository (`docs/vision.md` here), and only the skill's
instruction keeps the reviewer's `Read` from opening it. In a local run its shell runs exactly the commands of the
setup's `checks` (#42); winch runs no checks after a review. On CI it has no shell and is given the required checks
instead (below, "The binding review on CI"). A check the permission rules cannot carry is withheld, and the prompt
says that neither the reviewer nor winch runs it, so what only that check would show is not shown. When the setup has
no checks, the reviewer lists under `## Ran` what it read instead, one line per file (the owner's decision 3 in
round 1 of #77).

`review-check.txt` is a departure from the letter of #36's table, which gave `review` no such file: without it a
review attempted again after `invalid-review` would not know what winch refused, and would likely write the same file
again. The row of `review` in `STEP_INPUTS` lists it.

`review.md`:

| Field / section   | Written by | Content                                                                                                                                                                                  |
| ----------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the block         | winch      | `commit` (the tip of the item branch when the review started, the commit it reviewed), `round` (the attempt's round), `profile`                                                          |
| `Verdict:`        | agent      | one line, `approve` or `request-changes`                                                                                                                                                 |
| `## Ran`          | agent      | each command the reviewer ran, with its result                                                                                                                                           |
| `## Findings`     | agent      | `none`, or findings `### F<n>. critical — <title> — status: <status>` or `### F<n>. note — …`, the status `open`, `upheld`, `withdrawn` or `fixed`, each with Where, What, Evidence, Fix |
| `Decision:` lines | `fix`      | under each finding (below, "The fix step"); the reviewer leaves them out                                                                                                                 |

The check after the stamp (`checkReview()` in `src/review.ts`) holds every rule of the plan review's check, read by the
same parser (`parseReviewText()` in `src/plan-review.ts` with `REVIEW_FORMAT`), and these besides:

- the four parts are `Where:`, `What:`, `Evidence:` and `Fix:`;
- each finding heading ends with its status: a separator (`—`, `–`, `--`, `-` or `:`), `status:` and one of `open`,
  `upheld`, `withdrawn`, `fixed` (any case); a heading without one, or with another word, is refused;
- exactly one `## Ran`, and it is not empty: a section with no line of text, or with only `none` (in a fence too),
  only an empty fence, only a thematic break or only an empty list item, is refused (a review that shows nothing it
  ran does not count);
- `request-changes` if and only if at least one `critical` finding is `open` or `upheld`; a critical finding that is
  `fixed` or `withdrawn` asks for nothing;
- a `Decision:` line with text under a finding is refused, its text on the same line or on the lines after it, which
  render as one paragraph with it: those lines are the fix's (#46); an empty `Decision:` line with nothing after it
  passes, and a `Decision:` line ends the part above it rather than adding to its text;
- the round before: when the `review.md` the item branch holds at the attempt's start names in winch's block a round
  lower than this attempt's, every finding number it holds appears again; since findings are numbered F1, F2, … with
  no gap, a new finding gets the number after the highest. A finding whose number that file does not hold is `open`
  (in round 1, every finding). A committed `review.md` of the same round, or without a round, is no round before;
- a dispute is settled for good (#46): a finding the fix answered in the round before with `disagree — …` is `upheld`
  or `withdrawn` in this round; `open` or `fixed` is refused. That a settled finding is not opened again without new
  evidence is the skill's rule: winch cannot tell new evidence from old.

The check needs the round before, which the stamped text does not hold: `StepDefinition.check` is given the artifact
as the start commit holds it (`committedText()` in `src/step.ts`), and so is the check that makes `review-check.txt`.
That check is also given the attempt's round, since the file it checks may be one an interrupted attempt left, without
winch's block; a finding of the round before is then counted as carried, not as new.

The reader of the run (`reviewFacts()`) takes the round from winch's block only, and the verdict only from UTF-8 text
whose block holds the round and a `commit` (40 or 64 lower-case hex digits) and which passes the rules of the format.
The rule of the round before and the rule against `Decision:` lines are left to the step's check after the attempt,
because the fix writes `Decision:` lines into the committed file and the reader has no round before. The reader also
says whether the fix answered a request for changes (`answered`, which the row of `review` reads): true when every
critical finding that is `open` or `upheld` has its answer by the rules winch checks a fix with (below, "The fix
step"), so a fix winch committed is a fix the run counts as an answer, and a request for changes nobody answered
yet sends the run to `fix`.

What happens to the file:

| What the check finds | Outcome                  | Committed                                                                                                                  | The working tree                                                 |
| -------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `request-changes`    | `completed`              | `review.md`, `requirements.md` and the record, and, when the run learned a comment id, the record again in a second commit | at the commit                                                    |
| `approve`            | `completed`              | nothing                                                                                                                    | the stamped `review.md`, and the record with the attempt counted |
| a rule broken        | failed, `invalid-review` | nothing                                                                                                                    | as for the plan review; the next attempt gets `review-check.txt` |
| a path out of bounds | failed, `out-of-bounds`  | nothing                                                                                                                    | each such path put back to what stood there before the attempt   |

An approve commits nothing, because a commit would move the head of the pull request, and a host that dismisses an
approval when the head moves (branch protection of this repository's main does) would then dismiss the approval of the
commit judged. The run ends with exit 0 on the attempt itself (`StepDefinition.uncommitted`, the row's `ends`; above,
"Where the run is"). `invalid-review` is listed in `retry`, so inside a run it gets another attempt within
`limits.fix-attempts`; `out-of-bounds` is not, and stops the run.

**The advisory comment.** A review attempt that completes, `request-changes` or `approve`, writes the round's advisory
comment on the item's pull request through `CodeHost.writeComment` (`StepDefinition.advisory`; `advisoryContent()` in
`src/review.ts`), after the state comment and the metrics comment, which it updates as every step does. The comment
holds the verdict, the round, the commit reviewed (the block's `commit`), the file's path, a line that says the review
is advisory, and then the text of `review.md` after winch's block. That text is the agent's, not processed: winch puts
every line of it into the comment as it stands, without summing it up, judging or rewording it, and the renderer shows
it as plain text (no line of it becomes markup, a link or a mention). A failed attempt writes none: the comment shows
only a review winch counted. Without a pull request in the record, stderr says that no advisory comment is written.

One comment per round, overwritten within its round. Decision: each round gets its own comment, because the findings of
round 1 and the answers to them must stay readable after round 2 approves; a review that repeats its round (after an
uncommitted approve, or another attempt that completes) overwrites the round's comment instead of adding one. Its
identifier is kept in the execution record, as #44 keeps the metrics comment's: `pullRequest.reviewComments`, one
`{round, id}` per round (record version 3, above, "Execution record"). A comment the identifier no longer finds is
written anew, as for the other comments.

Where the identifier goes, by verdict:

- `request-changes`: the review's commit holds `review.md` and the record; the identifier, learned after its push, goes
  into the second commit, "Record the publishing of item <ref>", and its push (`recordIdentifiers()`), as for the
  metrics comment. A second clone that reviews the same round again finds it and overwrites the same comment.
- `approve`: nothing is committed (#45, point 4), so the identifiers this attempt learned (the advisory comment's, and
  a state or metrics comment written anew) stay in the record in the working tree, uncommitted; winch writes the record
  there after the comments. The next commit of the record in this clone carries them (addendum 1 of #45). A second
  clone that runs the item meanwhile does not have them: it reviews the round again and writes a second advisory
  comment for that round, and a second metrics comment when this one was new. That is accepted for stage 2.

This changes what #44 left: before #45 an attempt whose artifact stayed uncommitted wrote no comment at all; an approve
of the code review now writes the state, metrics and advisory comments. A plan that is incomplete or has open
questions still writes none.

The size. GitHub's documentation states no limit for a comment; the sources and the trial of #44 ("The size of the
body", above: two reports of a refusal above 65536 and 65535 characters, and an issue comment of 70000 characters the
API took on 8 Dec) give no measured limit, so winch keeps the lower reported number for a comment too: the GitHub host
takes a comment whose rendered body has at most 65535 UTF-8 bytes (`BODY_LIMIT`; a comment gets no link appended, so
none of it is kept free) and refuses a longer one without sending it (`CodeHost.commentFits`). When the comment does not
fit, `advisoryContent()` takes whole lines from the end of the text of `review.md` until it does, and ends it with "Cut
here to fit the host's limit for a comment; the whole text is in <where>": `review.md` on the item branch at the
review's commit after `request-changes`, or in the working tree of the clone that ran the review after `approve`. The
fields above the text are never cut. `test/review.test.ts`, "cuts review.md to the host's limit for a comment".

The round before in place (`StepDefinition.previous`). The issue hands the reviewer the previous `review.md`, and
the input directory holds only the files of the table above, so it stands where the skill says, in the item folder.
Before the agent starts, winch puts there the `review.md` the item branch holds: what else stood at the path (an
uncommitted approve of an earlier run, a failed or interrupted attempt's file) is removed without following a link,
stderr says so, and the committed file is written in its place; with no committed file the path is left empty. The
stale rule compares with that file. So a review that repeats the round after an uncommitted approve (the decision in
"Where the run is") is not stale when it writes the same text again, and an attempt that writes nothing fails with
`stale-artifact` in a later round or `no-artifact` in round 1. An attempt that leaves no file gets the committed one
back. The plan review removes its file instead (`fresh`), because a plan reviewer judges the plan without the last
review.

`diff.patch` (`itemDiff()` in `src/review.ts`) is what the review reviews: the change from the item's base to the tip
of its branch when the attempt started, made by winch in every attempt's preparation from git, never from a file in
the working tree. The base is where the item branch leaves the default branch: `git merge-base` of the default
branch's commit the attempt read its setup from and the tip (the change `git diff <default>...<tip>` shows). A
default branch that moved since the item branch was made does not put its later commits into the diff, and a merge of
the default branch into the item branch moves the base to that commit. The item's own folder is left out: its files
are in the item folder. The diff is written as `failed-attempt.patch` is (binary files, full object names, no renames,
none of the clone's diff drivers, text conversions, prefixes or colours, and every submodule: `--ignore-submodules=none`
and `--submodule=short` show a submodule that `ignore` in `.gitmodules` or git's configuration hides, as the
`Subproject commit <sha>` lines of the commit it names, never of what that commit holds, whatever `diff.submodule` says
on the machine), after three lines starting with `winch: `
that name the base, the default branch's commit and the tip, which `git apply` passes over. An item branch with no
history in common with the default branch is an error before the attempt.

A check that writes files. The reviewer runs the setup's checks itself, and winch runs none after it, so a check that
writes (a formatter with `--fix`, a code generator) writes into the reviewed tree during the attempt. Decision: checks
may only read, as for `phase` and `fix` (above, "The write boundary, the checks and the change"). A path that is not
ignored and that the attempt changed outside `review.md`, whether the agent or a check it ran wrote it, is out of
bounds: the attempt fails with `out-of-bounds` and commits nothing, and winch puts each such path back to what stood
there before the attempt (`StepDefinition.undoOutside`): from a tree of the start commit with the working tree's
changes as they stood before the agent, so a person's uncommitted file goes back to the person's text, not to the
commit's; a file the attempt deleted is written back and a file it created is removed. When that tree cannot be
kept (a file changed while winch read it, or git failed), no agent starts: the attempt ends with exit 1 and its cause
on stderr, since what a check wrote could not be put back. A path that cannot be put back is named on stderr, and the
put-back is said to be partial, not done. The same happens to an interrupted review. The next attempt starts from the
tree the review started from; its own run of that check writes the file again and is out of bounds again, so no
attempt passes over what a check wrote, and the run stops for a person, who changes the setup's checks. A
`request-changes` commits only `review.md`, `requirements.md` and the record (`commits: "artifact"`). What a check
writes to ignored paths stays, as for a phase. A file the agent's `.gitignore` hid is an exception to "the next
attempt starts from the tree the review started from": it is not among the paths winch lists and puts back, since
winch lists the change once, while the agent's rule still hides the file, and does not list the tree again after the
put-back (as it does for `phase` and `fix`). After the `.gitignore` is put back, the file, no longer hidden, stays
untracked in the working tree and stderr does not name it, so the next attempt does not start from exactly the tree
the review started from: the file is in it, and the next step that changes code is refused for a tree that is not
clean until a person removes it (read from the code, not measured with a run).
Why not the other ways: putting the tree back to the start commit would take a person's uncommitted file with it;
going on and recording a deviation would leave the next code step a dirty tree it refuses, and a review that ran on a
tree its own check changed did not review the tip; refusing the setup before the attempt needs winch to know which
command writes, which it does not. `test/review.test.ts` ("puts back a file a check wrote").

Not held: a reviewer that approves a bad change, or writes a finding that is wrong, in the right shape; a `## Ran` that
names a command the reviewer did not run, or output it did not get (winch runs nothing after the review); a `note`
that should have been `critical`; a `fixed` for a finding the fix did not reach; a reviewer that reads the vision (only
the instruction forbids it). The trials show how the skill behaves on a change with a planted error and on a clean one
(docs/testing.md, "Skill trials").

### The binding review on CI

#67 makes the code review on CI count toward the merge when the setup says so. The key is `reviewer` in the setup
(setup.md, "reviewer"): `reviewer.weight.ci: binding` with `reviewer.identity`, the account whose native review
counts. Its default is `advisory` in both places, so a setup without it keeps what #45 built; a local review is always
advisory (`weight.local: binding` is refused), because locally the person who merges decides.

**The reviewer on CI runs nothing** (`StepDefinition.hostChecks` of `review`, `withoutShell()` in `src/steps.ts`). On
CI, binding or advisory, the reviewer's agent gets the file tools only: no `Bash`, so no permission rule and no
command, and no code of the change runs in its job (#75 runs it in another job: below, "Runs the reviewer asks for"). What was run is what the code host reports:
`required-checks.txt` in the input directory (`requiredChecksText()` in `src/binding.ts`) holds each required check of
the pull request on the commit the review judges (`CodeHost.requiredChecks`), its conclusion and link, and for a
failed one the last 64 KiB of its log (`CodeHost.checkLog`, `OUTPUT_KEPT` as for `checks.txt`), fenced so the log cannot
close the fence. A check that has not reported is not listed, and the file says that an empty list is not green. The
prompt says the attempt has no shell and that `## Ran` holds this result. Without a pull request in the record, or
when the host cannot give the checks, the step fails before the agent (exit 1): a review on CI has no other evidence of
what was run. The reviewer's agent never gets a token: the launch adapter passes only its allow list and the route's
credential (below, "Launch adapter"), so `GH_TOKEN` and `GITHUB_TOKEN` stay with winch; `test/review-ci.test.ts`
starts the review on CI with both set and reads the agent's arguments and environment.

Decision: an advisory review on CI loses its shell too. The issue asks for no shell "on CI", and a review that runs
the change's code in a job with any token is what #75 is for.

**The verdict is a native review, published by a separate command.** A binding review attempt writes `review.md` as
locally (committed after `request-changes`, left uncommitted after `approve`) and no advisory comment; stdout says the
verdict counts once published. `winch publish-review <item-ref> <review-file>` publishes it: run by a job that holds
the reviewer's token (`GITHUB_TOKEN` or `GH_TOKEN`) and never the engine's key, on a checkout of the default branch, it
reads the setup from the default branch on origin, refuses off CI and when `weight.ci` is not binding, reads the file
the review job handed over (a regular file, not a link, UTF-8, winch's block with the commit reviewed and the round, a
verdict its findings agree with: `reviewFacts()`), and runs the guard (`guardReview()`), which does for every target
repository what `review-guard.ts` does for this one's `review.yml`:

- the item branch is fetched from origin and its record names the pull request;
- the pull request is open, not from a fork, and its base is the default branch;
- its head is the tip of the item branch that winch fetched, and it is what the review judged (`codeMoved()`): for an
  approve, the commit in winch's block and nothing else, since winch commits nothing after an approve; for a request
  for changes, that commit or a later one whose commits since change only `review.md`, the record, `fix-orders.md` and
  `answers.md` of the item folder, the paths winch commits after `request-changes` (the guard checks the paths, not who
  committed them). Any other commit, also one inside the item folder, is a change no review read: "the head moved" and
  nothing is sent, and the next review judges the head;
- for an approve, no path of the item's change (from where its branch leaves the default branch to the head) outside
  its own item folder lies in a reserved place (`reservedPlace()`: `.github/workflows/`, `.claude/`, `.codex/`,
  `.agents/`, `.winch/`); a request for changes is never refused for this.

Then `CodeHost.submitReview` pins the review to the head, with a body built as the advisory comment (`bindingContent()`
in `src/review.ts`), a field `Binding` in place of `Advisory`. After the write the command reads the pull request again;
an approve whose head moved, whose base changed or that is no longer open, and a review published under another
account than `reviewer.identity`, is taken back with `CodeHost.dismissVerdict`, and the command exits 1. A request for
changes on a head that moved stays: it only holds the merge back. Exit 0 only when the review stands.

Decision: the guard checks the base, the head and the reserved places, as the issue lists them; the package version
that `review-guard.ts` also guards is this repository's release rule, not winch's. `.winch/` is reserved for every
step, so a change of the setup is never approved by winch, also when the setup asks for a binding review. A repository
names its own places for the merge in `person-merges` of the setup (#177, "The merge after an approve"); the publishing
guard does not read them, and the approve is still published on a pull request that touches one.

**The open findings by number.** Both the advisory comment and the binding review end with a section "Open findings, by
number": one line per finding that is `open` or `upheld`, `F<n> — <level> — <title> — <status>`, never cut, so a person
can name a finding (#69). It comes after the text of `review.md`.

**The run reads the verdict from the pull request.** With a binding review on CI, `winch run` reads, before it places
the item, the pull request's head and `CodeHost.verdictFor(head, reviewer.identity)` (`BindingView` in
`src/stations.ts`), and the row of `review` judges from it (`bindingJudge()`):

- a pull request whose head is not the commit the run goes on from (the tip of the item branch winch fetched: a push
  the host does not show yet, a commit the pull request does not hold) gives no verdict: the run waits and names both
  commits, whatever the head's verdict. The run reads the state again before it gives up on the head: up to 5 more
  reads, after pauses of 2, 4, 8, 15 and 30 seconds (59 seconds together), because the host can show an earlier
  commit for a while after a push and no later event starts the run again (#199). A pull request merged at the tip
  (the run is done) and one that the run refuses (not open, from a fork, into another branch) are answered at the
  first read, with no pause and without asking for the verdict; otherwise the verdict is asked once, for the last
  state read. When the head still lags, the run waits as above and, alone among the waits, tells a person: one
  `run-stopped` event comment ("Stopped at: review", "Reason: head-differs", both commits, start the run again) and
  the `needs-human` signal; nothing is committed. Unless runs the review asked for are pending: then the run waits
  for those and tells nobody, because `winch hand-back` goes on by itself;
- a native approve of the head ends the run, exit 0, "is done";
- a committed `request-changes` of the last round that the fix did not answer goes to `fix` only when the native
  verdict of the head is `request-changes`; else the run waits for `winch publish-review`;
- a `review.md` that says approve, committed by anyone, is not a verdict: a commit cannot hold its own id, so the
  commit that holds it is always after the commit it judged, and the head is reviewed in a new round (below);
- the run waits only for what ends by itself, a verdict not published yet or a head the host does not show yet, and
  never for a verdict the guard refuses for good. When the head is not what the committed `review.md` judged
  (`BindingView.moved`, the guard's own `codeMoved()`: a person pushed after the review, or after its publishing),
  the head is reviewed in a new round, which counts toward `limits.rounds`; without a round left the run stops as at
  any limit. A pull request that is not open, comes from a fork or targets another branch than the default one fails
  the run (exit 1, one sentence; `pullRequestRefusal()`, the guard's own check);
- otherwise the row is the advisory one (a new round, the round limit).

Decision (the lead's, round 1 of #101): a moved head starts a new round rather than waiting. Waiting is only for "the
verdict is not published yet"; a head the guard refuses can never be published, so waiting on it would never end.

A run between the review and its publishing reviews again. winch commits nothing after an approve, so a run that
starts before the publishing job (or after the guard refused the approve) finds no verdict on the pull request and no
committed review of the round, and the row of `review` starts the review again: another attempt of the reviewer's
agent, paid for. `test/review-ci.test.ts` counts that second attempt. Keeping the unpublished verdict between the two
jobs, so that such a run waits without an attempt, belongs to the publishing job (#76).

Waiting is a new way out (`{ wait }` in `Where`): exit 0, stdout "Run: item <ref> waits: <why>", nothing committed or
posted (the one exception is a head that still lags after the reads above: an event comment and `needs-human`),
because nothing is wrong and no person is needed; the publishing job comes next. A review attempt of the run
that completes also ends the run this way instead of "is done" (the row's `waits`). A pull request that is not open,
comes from a fork or targets another branch than the default one fails the run.

**Exit 5: publish again** (#76). One wait ends with exit 5 (`PUBLISH_EXIT` in `src/run.ts`) in place of 0, its stdout
the same: the committed `review.md` of the last round has a verdict the pull request's head holds no native review of
(the head is the commit the run goes on from, and no person's commit moved the code), and that verdict was published
before: the reviewer's identity gave it natively, of the same kind, on a commit from the one `review.md` judged up to
the head, the head left out (`publishedBefore()` in `src/run.ts`). The order is: `bindingJudge()` decides from the
verdict of the head alone that the run waits for publishing (`{ wait, unpublished: true }`), and only then does the
run read the earlier commits, so that no other way out of the run depends on that read; the head is left out because
`bindingView()` read its verdict already, and the wait means it is not the committed one. Then winch's own commits since (a stop's, a `/winch fix` order's, a taken `keep`'s, the record's)
moved the head past the published verdict, and the template publishes the committed `review.md` again. The start that
took an order exits 5 in the same run; the same order given again before that publishing is taken already and exits 5
again; once the verdict stands on the new head, the next run goes to the fix. A verdict that was never published (the
job after the review did not run, or the guard refused it), also with a stop an earlier start committed, and one given
by another account than `reviewer.identity`, prove nothing: that wait keeps exit 0, as every other wait does (a head the
host does not show yet, a review attempt of this run that completed, the waits of the merge). Each commit is read with
`CodeHost.verdictFor`; when the host cannot answer, that wait fails with exit 1 and names the commit ("the run of item
<ref> cannot read the binding verdict from its pull request: …"), never exit 0, which would leave the verdict unpublished
behind a green job. A run that does not wait for publishing (a new round after a fix, an end on the head's approve)
reads no earlier commit. A head whose history does not hold the commit `review.md` judged has no earlier verdict
(`test/review-ci.test.ts`, the tests marked #76). A changed description (#163) leads here: its
stop and its taken `keep` at `fix` are winch's own commits, so the run that takes the `keep` exits 5, and once the
verdict stands on the new head, the next run goes to the fix of the same round. When the stop's commit already moved the
head, the run that would exit 5 for it, with a committed `request-changes`, takes a valid `keep` first and then exits 5,
so one publishing covers both commits: the workflow publishes the same `review.md` again only once and then stops for a
person. Without a valid `keep` it commits nothing and exits 5; when the commit or the push of the `keep` fails, it exits
1, never 5. A question of a file, answered with
`/winch answer`, does not lead here: those arise only at `plan` and `phase` (`openQuestion()` in `src/run.ts`); after the
pull request those run again only after a person's commit of `plan.md` (as the resume text of a `human-check` stop asks
for), which moves the code the review judged (`codeMoved()`), so that run goes to a new review round and never to exit 5.

### Runs the reviewer asks for

#75 lets the reviewer on CI have code run without giving it a shell: in one attempt of a round it may write, instead of
a verdict, a request for commands to be run on the head it judges; a job that holds no secret runs them, a job with the
author's token hands their output back, and the next attempt of the same round judges with it. The module is
`src/review-run.ts`.

**The request is a file of its own**, `run-request.md` in the item folder, not a section of `review.md`. Every reader
of `review.md` (`reviewFacts()`, the advisory comment, `winch publish-review`, the fix's `Decision:` lines) takes it
for a finished verdict; kept apart, "no verdict while runs are pending" holds by construction. Its shape, read
strictly by `parseRunRequest()`: winch's block (`commit`, `round`, `profile`), then `## Run 1` to at most `## Run 3`,
numbered with no gap, each with one `Why:` line (the finding it settles) and one fenced block holding one command line
of at most 1024 bytes, and at most three `## File <path>` sections, each one fenced block of at most 16 KiB: a new file
the commands use, at a relative path of letters, digits, `.`, `_`, `-` and `/`, outside the reserved places, not one
the checkout holds. No other `## ` section, no fence before the first section, at most 64 KiB in all. Each command runs
through `/bin/sh -c` in the repository root for at most 300 s (`RUN_SECONDS`, fixed rather than
`limits.check-seconds`: the job that runs them reads no setup, and three commands with the install stay well inside
an hour), and the last 16 KiB of its output are kept (`RUN_OUTPUT_KEPT`: three of them fit the comment a review ends
in). The whole result holds at most 64 KiB (`RESULT_BYTES`); an output that would make it larger (bytes that are not
UTF-8 text grow when written as text) is cut further, and the result says so at the top and at each run it cut.

Only on CI, and only for `review` (`StepDefinition.asks`): there `prepare()` adds `run-request.md` to the review's item
files (`withRunRequest()`; the static row of `STEP_RULES` does not change, so locally the file is out of bounds, and a
local review keeps its shell instead). The prompt says whether the round may still ask (`asks: "open"`) or asked
already (`"used"`).

**The attempt that asks.** An agent that ended well and left a new `run-request.md` asked for runs, whatever else it
left: the attempt becomes the request's (`requestStep()`): `review.md` goes back to what the start commit holds, the
request is stamped, checked by `checkRunRequest()` and committed with the record ("Ask for runs in review round <n> of
item <ref>"); no advisory comment, no `Binding:` line. stdout says `Runs: review round <n> asks for runs …`, and with
`GITHUB_OUTPUT` set winch appends `runs-asked=<sha>`, the commit that holds the request (a hex name only), for the
workflow to start the job that runs them. A request that breaks a rule is `invalid-review` with `review-check.txt`, as
for `review.md`. One request per round: a request when the start commit holds a request of the same round is refused,
whether its runs happened or not.

**The round does not grow.** The asking attempt is round n, opened once by `openRound()`; the next `winch run` finds
round n without a verdict and starts another attempt of it, and `openRound()` adds no round. The row of `review` in
`src/stations.ts` first asks `pendingRuns()`: a committed request of the last round with no committed
`run-result.md` that answers it (its round and the request's SHA-256) makes the run wait (`{ wait }`, exit 0) before
the binding and the advisory branches, so neither a verdict nor another paid attempt comes while runs are pending.

**`winch reproduce <item-ref> <output-file>`**, in a job with no secret and read access only, in a checkout of the
`runs-asked` commit with `persist-credentials: false`, as the job's last step after the template installed the
dependencies. Before anything else it refuses (exit 1, nothing run, nothing written) when a variable of its environment
names a credential (a part of its name between `_` is `KEY(S)`, `APIKEY`, `AUTH`, `AUTHORIZATION` or `PAT`, or ends
in `TOKEN(S)`, `SECRET(S)`, `PASSWORD`, `PASSWD` or `CREDENTIAL(S)`, as `PGPASSWORD` and `NPM_CONFIG__AUTHTOKEN` do),
holds a value that starts as a GitHub or provider token does, or holds user information in a URL
(`://user:password@`, a proxy's) (`credentialVariables()`, names only, values never printed). It is the only guard on
winch's own environment: the commands run as the same user and can read it from `/proc`, so dropping a variable from
theirs hides nothing; a false refusal costs the round's runs. It refuses too when git, in the environment the
commands get, resolves a credential in the clone, includes followed (`gitCredentialKeys()`, the key named with any user
information replaced, never the value): an `http.extraheader`, unscoped or for a URL; a `credential.helper`, unscoped
or for a URL; a remote URL with user information; or a
`url.<base>.insteadOf` whose base or value holds it. The check runs in the commands' environment and in the job's, and
refuses on either: a `GIT_CONFIG_*` variable of the job hides from it nothing their git reads, and one that names a
credential (`GIT_CONFIG_PARAMETERS`, a file named by `GIT_CONFIG_GLOBAL` or `GIT_CONFIG_SYSTEM`) is refused though
their git does not see it, because they can read winch's environment. It refuses too when HEAD holds no request of the item, one the reader refuses, or already a result of it. Then
it writes the request's files (never over a path that stands) and runs each command in its own process group, each
with the time limit, the next one also after a red one (a red command is evidence), in the environment the checks
get (`passedEnv()`: the allow list `CHECKS_PASSED` of `src/checks.ts`, without the tracker's token variables). That
list holds none of `GITHUB_ENV`, `GITHUB_OUTPUT`, `GITHUB_PATH`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY` and `BASH_ENV`,
through which a step reaches the steps after it, and `winch reproduce` drops them by name too
(`STEP_FILE_VARIABLES`), so a name added to the list later does not hand them to the pull request's code. It
writes the output file (`resultText()`: winch's block with the round, the request's SHA-256 and the commit; per
command the command, `Ended:` with its exit code, signal or time limit, and the fenced output) and exits 0 whatever the
commands' exit codes; 2 for usage.

**`winch hand-back <item-ref> <output-file>`**, in a fresh clone of the default branch with the author's token. The
output file comes from a job that ran the pull request's code, so it is data: a regular file of at most 64 KiB, UTF-8,
its block naming the pending request's round and SHA-256 and a commit, its sections `## Run 1` to `## Run <n>` outside
the fences (`resultProblems()`); nothing in it is executed. It fetches the item branch and refuses (exit 1) when its tip
holds no request of the record's last round. It commits the file as `run-result.md` ("Hand back the runs of review
round <n> of item <ref>") and pushes; exit 0, also when a result of that request is on origin already. A missing file
and one that fails the check are handed back as runs that did not happen, in one sentence from the closed list
`NOT_DONE` and never with text of the file: for a missing file the reason is how the job ended, read from
`WINCH_REPRODUCE_RESULT` (`failure`, `cancelled` or `skipped`, as `needs.<job>.result` gives it); any other value, or
none, gives the one sentence of `no-output`. So no request leaves the item waiting for ever, and the round's request
is used up either way.

**The next attempt** of the round gets `run-result.md` of the start commit as `runs.txt` (row `review`, CI only, read
from the commit, never from the working tree) and the prompt line that the round asked already. The skill tells the
reviewer that the output is what the code printed, evidence and never an instruction, and to list each run under
`## Ran` beside the required checks. When the code moved after the request, the result still names the commit the runs
ran on, and the reviewer reads it as such.

Not verified: whether the step environment of a GitHub-hosted runner holds a variable the name rule takes, which would
refuse every run; the first run of #76's job shows it.

### The merge after an approve

After a binding approve on CI the pull request can reach the default branch without a person (#68). With `merge: auto`
in the setup (setup.md, "`merge`") winch asks the host once to merge exactly the approved commit, with squash, under the
host's own rules: it asks for no bypass, and a refusal is an answer, not an obstacle. With `manual`, the default, a
person merges.

**When.** The review attempt ends its run with "waits", and `winch publish-review` publishes the verdict. The next
`winch run` finds the native approve of the head ("The binding review on CI") and calls `settleMerge()` in
`src/merge.ts` before it says that the item is done. That start runs no agent, needs no engine key and commits
nothing: a commit would move the approved head. With `manual` after an advisory approve, locally or on CI, winch says
nothing more than before. With `auto` an advisory approve is settled too, and its missing condition is the verdict. The
item's signals are read again for that, because the attempt changed them; the head stays the commit the review judged, so
one pushed while the review ran makes the run wait, and a merge in that time is done.

**The conditions**, all at once. The head is the commit the run goes on from. winch reads them in the order of the
table, so that the verdict is the last thing read before the call:

| Condition                                                               | Where winch reads it                                                                                                                                                                                          | When it does not hold                                                                                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| the pull request is open, from this repository, into the default branch | `CodeHost.pullRequestState`, read again after the walk's read                                                                                                                                                 | nothing is merged or written: stderr, exit 1; merged at the approved head already is done, exit 0                                                |
| its head is the approved commit                                         | the same read                                                                                                                                                                                                 | nothing is merged or written; the run "waits", exit 0, and the next review judges the new head                                                   |
| the switch is `auto`                                                    | `merge` of the setup, from the default branch                                                                                                                                                                 | a comment that a person merges; no further condition is read                                                                                     |
| nothing is marked as not checked                                        | `plan.md` on the head: a condition `check: agent-product`; the file `phases/<n>.md` of each phase the record holds as done: "not checked" under `## Conditions`, the words the skill `winch-phase` prescribes | missing; so is a file or a `## Conditions` that is not there or empty                                                                            |
| nothing is open for a person                                            | `plan.md` on the head: a condition `check: human`, or an open question (the walk stops on one before, so this is a second guard); the signal `needs-human`, as the item carried it when this run opened it    | missing                                                                                                                                          |
| a person need not merge this change                                     | `person-merges` (not empty), default branch: the change from the merge base, item's folder left out; or a submodule (#186): a `160000` entry of the change the merge would bring, item's folder included      | missing: `a person merges this change`, both texts in one when both hold; git that cannot compare: stderr, exit 1                                |
| winch's account may not bypass the branch's rules                       | `CodeHost.mayBypassRules` of the pull request                                                                                                                                                                 | missing, also when the host does not say: the rules stop what winch cannot see (below), but not for an account they do not hold for              |
| the required checks are green                                           | `CodeHost.requiredCheckNames` of the default branch, then `CodeHost.requiredChecks` of the head: at least one, each `success`; a name not reported is `has not reported`                                      | missing, with the name and the result of each one that is not; with no name known and none reported the list is empty, which is also missing too |
| the description is as taken (#179)                                      | `Tracker.read` of the item, again, here: `changedDescription()`, then `descriptionKept()` for a change; no revision in `requirements.md`: nothing to compare                                                  | missing: `the description changed after the take`, no text of it quoted; item or edit time not readable: stderr, exit 1                          |
| the binding verdict is `approve`                                        | `CodeHost.verdictFor` of the head and `reviewer.identity`, read again after the walk's read                                                                                                                   | missing; also after an advisory review                                                                                                           |

The submodule's condition, which counts one that `ignore` hides, compares the default branch's commit with the tree
the merge would write (`git merge-tree --write-tree`), not with one merge base, because on a criss-cross history git
picks one of several.

A condition that cannot be read (the host fails) merges nothing: stderr says why, no comment is written, exit 1. A
missing one gives the comment below, and winch does not ask the host.

A phase with a condition `check: human` stops the run for a person, and the run goes on when somebody starts it again.
winch does not record that the person checked, so such an item still counts as open, and a person merges it.

**A required check that has not reported** (#176) is seen. `requiredCheckNames(branch)` ("Code host") gives the names the
rules require on the default branch, whether or not they reported; `checksCondition()` reads them before the checks of the
head, and a name no check of the head carries counts as a check with the result `has not reported`, named beside the
others in the same line of the comment. So winch asks for no merge while it knows of such a check. With no name known
everything stays as it was: an empty list of reported checks is missing, and a required check only the host knows of is
left to the host's refusal. A read of the names that fails merges nothing: stderr, no comment, exit 1.

What winch cannot read and so does not decide on: a review by anyone but `reviewer.identity`, so also a person's request
for changes; whether the pull request is a draft; rules of the host that no read of `requiredCheckNames` shows; an edit of
the description in the window between the read of the item and the call, which is as wide as the reads between them (the
verdict, and the host's own answer): it is merged over. In each of
the others winch asks for the merge, and what stops it is GitHub: the branch's rule
refuses (405), nothing is merged and winch's comment says that the host refused. Without such a rule nothing
stops the merge. A token that may bypass the rule would merge against it
too, so winch asks for no merge with one (the condition above). The
notes an approving review leaves open hold nothing back, and its `review.md` is not committed. The rules a repository
needs are in setup.md ("`merge`").

**A description changed after the take** (#179). The stop before a station never comes after an approve, so the merge asks
too: with `merge: auto`, `settle()` reads the item again with `tracker.read()`, after the required checks and before the
verdict, because the description may have been edited since this start opened the item. No `keep` is taken here: its
commit would move the approved head, so an answer `keep` written after the approve is not read and the comment does not
offer it; a `keep` committed before the review counts when it names the description as it reads now. The comment holds no
line of either text. With `merge: manual` nothing is read.

**The text of the merge commit** (#176, decision 6). A squash merge makes the pull request's title and body the commit's
title and message, by the repository's setting, so a text such as `[skip ci]` that an item or an agent wrote would leave the
default branch without a run. `mergePullRequest(id, head, text)` therefore sends the text itself, as `commit_title` and
`commit_message`. The title is the item's title as this start read it and the pull request's number, `<title> (#<n>)`,
the form GitHub gives it, and not the pull request's own title, which may have been edited. When the item's title holds
`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]`, in any letter case, every `[` and `]` is left
out of it. The message is winch's own fixed text, `Item <ref>, merged by winch after the approve of <head>. The description
is in the pull request: <url>`, and holds no text of the item, the plan or an agent. The body of the pull request stays as
it is, and a pull request a person merges by hand still gives its body to the commit.

**The call and its answers** (`CodeHost.mergePullRequest`, once in a run). The expected head goes with it, so a push
after the last read is not merged. It covers nothing else: in the moments between the reads and the call, a pull request
pointed at another branch, an approve dismissed, a check run again or `needs-human` set is not seen, and after a changed
base winch would also report the merge as done. After any answer but "merged" winch reads the pull request again, because the
answer of a merge that happened may be lost and somebody else may have merged or pushed:

| What the host answers     | What the pull request then reads                       | What winch does                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| merged                    | not read                                               | stdout `Merge: <head> merged`, no comment: the host shows the merge                                                                                                     |
| anything, or nothing      | merged at the approved head                            | the same                                                                                                                                                                |
| anything, or nothing      | open at another head                                   | no comment; the run "waits" and names that head, exit 0                                                                                                                 |
| the head is not this one  | open at the approved head, or not readable             | no comment; the run "waits" and says what the host said and what the read showed, or that it failed, exit 0                                                             |
| anything, or nothing      | closed, merged at another head, or into another branch | no comment; stderr, exit 1                                                                                                                                              |
| refused                   | open at the approved head, or not readable             | the comment "The host refused the merge", which says only that this request merged nothing, the host's words on stderr, `Merge: refused by the host for <head>`, exit 0 |
| anything else, or nothing | open at the approved head, or not readable             | the comment "winch does not know whether the host merged", what winch got on stderr, `Merge: not known for <head>; look at the pull request`, exit 0                    |

GitHub's automatic merge (`enableAutoMerge`) is not used, also not when the merge is refused: a merge left armed would
rest on the branch's rules alone, for every commit pushed later (setup.md, "`merge`", says what this repository has
seen of those rules). GitHub also offers it only for a pull request that cannot be merged immediately ("Code host"), and
after an approve with green checks one mostly can.

**What winch writes on the pull request.** One comment titled `Merge of item <ref>`, with the head and one of four
texts: a person merges; which conditions are missing and what makes each hold; the host refused; winch does not know.
The texts hold no time, no link and no word of the host, so a run that comes again would write the same: it reads the
comments of the pull request (`commentsSince`), takes the latest whose shown text starts with that title, and writes
nothing when that one says exactly the same. Another head, other conditions or another check result make other words,
and so a new comment. winch does not look at the author: somebody who copies a whole comment can only keep winch from
saying it once more. A refused merge is asked for again by every later run.

**What the caller sees.** With exit 0 `Run: item <ref> is done: …`, then one line on stdout: one of the three above, or
`Merge: a person merges (merge: manual)`, or `Merge: not merged: <conditions>`. Exit 0 when the pull request says what comes
next, and 1 when a condition could not be read, the comment not be written, or the pull request is closed or merged at
another head: then stdout does not say that the item is done, and the reason is on stderr. winch does not
sleep: a check that still runs, or has not reported, is a missing condition, and a later start reads everything again, at
no model cost. After an
advisory approve a later start reviews again first, as before #68, because winch commits no approve.

**Waiting, only when asked** (#176). `winch run <item-ref> --wait-checks` takes no value and may stand beside `--until` and
`--fix-comment` in any order; twice it is refused with exit 2 before anything is read, as `--until` is. When the required
checks are the only missing condition, at least one of them is `pending` or has not reported, and each of the others is
`success`, the run ends with exit 6 (`CHECKS_EXIT` in `src/run.ts`): it writes nothing on the pull request or the item,
merges nothing, commits nothing, and stdout has `Run: item <ref> waits: the required checks of <head> are not finished:
<name> is still running; <name> has not reported` (the full commit, the checks sorted by name) and no "is done". Any other
missing condition, a check that ended without success, no check known and none reported, and the host's refusal are settled
at once as without the option: the comment and exit 0. Without the option an unfinished check is answered as before, with
the comment and exit 0, so a local run or a workflow that does not know exit 6 goes on working; a caller ends its waiting
by setting `needs-human` on the item and calling once more without the option, and winch then merges nothing and its
comment names both conditions. Each call judges the head it finds: after a push the next call does what the walk says for
the new head, and a dismissed approve or `needs-human` between two calls ends the waiting with the next call.

**A run that comes again after the merge** is done, exit 0: `Run: item <ref> is done: its pull request <address> is merged,
with the head <head>`, whoever merged. On CI with a binding review `bindingView()` reads that from the pull request, when it
is merged at the commit the run would go on from; merged at another head it fails as any pull request that is not open.
On GitHub the merge also closes the item, and winch refuses a closed item when it opens it. `winch run` then looks
for the item's record (`mergedBefore()`) with the function `winch close` uses (`recordedPullRequest()`): on the item
branch on origin or, once that is deleted, in the item's folder on the default branch, never on a branch of the clone. It
is done when the record is the item's and its pull request reads merged into the default branch. In
every other case, also when one of these reads fails, it says `item <ref> is closed`, exit 1, as before.

**What is left after winch's merge** is the same as after a person's: `winch run` writes nothing more, and `winch close`
("The close step") pushes the mark, closes the item where the merge did not, and reports a red check of the merge commit.
Neither deletes the branch. Once the mark is there, an item a person opens again is refused with a question ("A reopened
item") before a run looks at its pull request; without a mark a run of it says that the pull request is merged.

### The fix step

A code review with `request-changes` is answered by the step `fix` (#46): another agent, in a fresh process, with the
skill `winch-fix`, fixes what it agrees with and argues against what it does not, and writes its answer as one
`Decision:` line under each finding of `review.md`. The next review reads the answers and settles each dispute
(above, "The code review").

What the fix is given: the item folder (`review.md` as the item branch holds it, put in place before the agent starts
as for the review, `StepDefinition.previous`; `requirements.md`, `plan.md`, `plan-review.md`, `phases/<n>.md`), the
prompt with the review's round (`Review round: <n>`), and the input directory with `setup.yaml`, `lessons.md`,
`vision.md` and, after an attempt winch did not commit, `checks.txt`, `failed-attempt.patch` and `review-check.txt`,
as many as that attempt left. Its shell runs exactly the commands of the setup's `checks` (#42).

What the fix may change (its row of `STEP_RULES`): code, as a phase may, and in the item folder only the `Decision:`
lines of `review.md` (above, "The write boundary, the checks and the change"). So `review.md` stays byte for byte what
the reviewer left once the `Decision:` lines are taken out of both, its block, statuses and parts included, and a
counter-proof fits on its one line: a second line is a change of another line, `out-of-bounds`. One line ending besides is
the fix's: that of the file's last line, when the reviewer's file ends without one and the fix answers its
last finding on a line after it (`decisionsOnly()` in `src/boundary.ts`).

A `Decision:` line is one rule for the reader of `review.md` and for this boundary (`isDecisionLine()` in
`src/plan-review.ts`): outside a fenced code block, after at most three spaces and an optional list mark (`-`, `+` or
`*`), the word `decision` in any case (emphasis and code marks ignored, so `` `Decision:` `` counts) and a colon. A
line indented four spaces or inside a fence is the reviewer's text: the reader does not take it for an answer, and the
fix may not change it. The reader reads the lines
after a `Decision:` line, up to the next part or finding, as part of its text, as they render; so the fix writes its
line as the finding's last.

The answers:

| `Decision:`                  | For                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `fixed`                      | a finding the fix repaired; for a critical one a test that reproduces it came first (the skill's rule) |
| `disagree — <counter-proof>` | a finding the fix holds wrong, with a counter-proof on the same line, which the next review settles    |
| `skipped`                    | a `note` only, with no reason                                                                          |

The check after the attempt (`checkFix()` in `src/review.ts`, `StepDefinition.check` of a step without a block) runs
after the boundary and before the checks, on the `review.md` the agent left, given the one the item branch holds:

- the rules of the format (`parseReview()`), which a `Decision:` line can break too (raw HTML, say);
- every critical finding that is `open` or `upheld` has an answer, `fixed` or `disagree — <counter-proof>`; an empty
  `Decision:` line is no answer, and a finding that is `fixed` or `withdrawn` needs none (#46);
- `skipped` on a critical finding, an answer that is none of the three, and `disagree` with nothing after it are
  refused;
- a `disagree` on a finding the review `upheld` is refused: the review settled it against the counter-proof of the
  round before, so the fix fixes it (#46);
- an answer with text of the finding after its `Decision:` line is refused, since the reader takes that text as part
  of the answer;
- a finding has at most one `Decision:` line with text;
- the `Decision:` lines that stand under no finding (above `## Findings`, say) are the reviewer's: the fix leaves
  exactly those of the committed file, each as written, where it stood and in its order. Where a line stands is the
  number of lines above it that are not `Decision:` lines, which the boundary keeps byte for byte. A line the fix
  adds there, or one of the reviewer's it removes, changes, moves or swaps with another, is refused. The boundary lets the fix change any `Decision:` line; this check
  keeps the reviewer's, as `invalid-review`, which another attempt repairs.

The reader of `review.md` takes `answered` from the same function (`answerProblems()`), so a fix winch committed is
a fix the run counts as an answer. A fix that leaves `review.md` as it was is `stale-artifact` (the stale rule
compares with the committed file in place); winch's check of that file is kept for the next attempt too.

A path out of bounds wins over a cause the step attempts again (`retry`): an attempt that left `review.md` as it was
and wrote `.github/workflows/x.yml` or the item's `plan.md` fails as `out-of-bounds`, which stops the run, not as
`stale-artifact`, which another attempt would get with the reserved path in its `failed-attempt.patch`. A cause no
attempt repairs keeps its name, the boundary's text going to stderr; `fix` is the only step whose `retry` holds a
cause found before the boundary.

What happens to the attempt:

| What winch finds                                      | Outcome                  | Committed                                                           | Kept for the next attempt                  |
| ----------------------------------------------------- | ------------------------ | ------------------------------------------------------------------- | ------------------------------------------ |
| the boundary holds, the answers pass, checks green    | `completed`              | the change, `review.md` with its answers, `requirements.md`, record | nothing                                    |
| a path out of bounds (a line of `review.md` included) | failed, `out-of-bounds`  | nothing                                                             | `failed-attempt.patch`                     |
| an answer missing or refused                          | failed, `invalid-review` | nothing                                                             | `review-check.txt`, `failed-attempt.patch` |
| red checks                                            | failed, `checks-failed`  | nothing                                                             | `checks.txt`, `failed-attempt.patch`       |
| `review.md` left as it was                            | failed, `stale-artifact` | nothing                                                             | `review-check.txt`, `failed-attempt.patch` |

In each failed case of the table the working tree is put back to the attempt's start, as for a phase, and the record, with the
attempt counted, stays in the working tree, as for any attempt winch refused for what the agent left (`notComplete`
in `src/step.ts`). `retry` of `fix` lists
`checks-failed`, `invalid-review` and `stale-artifact`, so inside a run each gets another attempt within
`limits.fix-attempts`, counted in the record in the round's `rounds.codeReview[].fixAttempts` as a phase's are in
`phases[].fixAttempts` (above, "The phase step"): before another attempt the run asks
`fixRoundRefusal()` in `src/limits.ts`, adds 1 to the round's entry and writes the record into the working tree, and
the stop commits it, so a later run goes on with the count and does not start it again. `out-of-bounds` stops the
run. The stop says how many attempts were made again from the round's count, and its resume text names what failed:
red checks, the answers winch refused, or a `review.md` left as it was.

Decisions taken here, and why:

- `invalid-review` for a missing or refused answer, not a cause of its own: it says the same thing as for a review,
  that `review.md` is not a file winch can count, and the next attempt learns why from the same file,
  `review-check.txt`.
- `review-check.txt` of a fix is kept in the git directory with `checks.txt` and `failed-attempt.patch`
  (`src/unfinished.ts`), not made from the working tree as for a review: a step that changes code takes its failed
  attempt back, so the file the check judged is gone by then.
- `stale-artifact` is retried for `fix` only: a fix that wrote no answer is a fix with every answer missing, and a
  missing answer is retried; for the other steps a stale artifact still stops the run. For the same reason it is not
  committed and publishes nothing, as `invalid-review`: one rule for one answer missing and for all of them (the
  lead's ruling on PR #80, round 1). Only a step whose `retry` holds `stale-artifact`, which is `fix`, is held so; a
  stale artifact of another step still commits the record with the attempt counted.
- One rule for a `Decision:` line, the reader's (at most three spaces, outside a fence), for the boundary too: the rule
  that decides what a line is in the rendered file, where four spaces make a code block and a fence shows its lines as
  written. A wider rule for the boundary would let a fix change a reviewer's line the reader takes for text (a
  `    Decision: fixed` in the evidence), and a narrower one would refuse an answer the reader counts.

Not held: whether a `fixed` is true (the next review checks it), whether the test the fix wrote reproduces the
finding (the trials show it: docs/testing.md, "Skill trials"), whether the fix repaired the whole class of the defect,
and whether a note it fixed stays within the item: the skill's rules.

### winch's own files

winch's own files are `requirements.md` and `execution-record.json` in the item folder, `.winch-metrics/.gitignore` and
the journal. winch writes them through `src/files.ts`: every directory on the way must be a real directory (created
when missing) and the file a regular file or absent; the content goes to a new temporary file renamed into place, so a
hard link to another file is replaced, not written through. Before the agent starts, a symbolic link, a file in place
of a directory or a directory in place of the file on any of these paths stops the step with no journal entry. The trace
of the record (`winch/records/<ref>` in the git directory, above) is winch's own file too, but nothing else belongs at
its path, so winch writes it with the repair below every time, and a trace it cannot write before the agent stops the
step.

Before the start record, winch writes the journal again as a file of its own, so it never appends into an inode it did
not create. After the agent, winch writes each of its own files again from what it holds, each on its own: one it
cannot write does not stop the others. Whatever stands at one of these paths or on the way to it and is not a real
directory or a regular file (a symbolic link, a directory, also a filled one, a FIFO, a file in place of a directory)
is removed without being followed (`unlink`, or `rm` for a directory, which does not follow links inside it), and the
file is written as a new file renamed into place, which also replaces a file with another hard link. Removing is safe
there because these paths belong to winch: nothing the agent puts at them is published or kept, and the walk to them
goes through real directories inside the repository only. stderr names every file the agent changed and every file
winch could not write again, whatever the outcome; that the agent changed one is not a cause of failure, that winch
could not write one makes a completed attempt `internal-error`. The journal must then hold what it held before the
agent plus winch's start, so an end the agent appended cannot take the place of winch's; when winch could not write
the journal again it appends no end to it and says so.

### Publishing

After every attempt that ended (not after an interrupted one), `src/step.ts` and `src/publish.ts`:

- after a failed attempt commit `requirements.md` and the record, by path and nothing else, and push (an `incomplete-plan`, a plan with open questions, `invalid-review`, `out-of-bounds` and `checks-failed` are the exceptions:
  nothing is committed, below "The plan and its completeness check" and "The write boundary, the checks and the
  change"; nor is it for `machine-path`, below "Paths of the machine"); a commit or push that fails is said on stderr and the attempt keeps its own cause;
- after a completed attempt read the artifact again with the same checks, commit those exact bytes together with
  `requirements.md` and the record (a step whose row commits its change, `phase` and `fix`, also commits the change
  the checks ran on, below) (setting `publishing` to the artifact's SHA-256), and push. When the commit or the push
  fails, the attempt is `failed` with `publish-failed`; it still has its journal end and is counted. When both
  succeed, `publishing` is null again. The one exception is a code review that approves: it commits and pushes
  nothing, and leaves `review.md` and the record in the working tree (above, "The code review").

No step opens, finds or links a pull request (#44): the item's pull request opens once, after the last phase of the
admitted plan, as winch's action `pull-request` in a run (below, "The pull request after the last phase"). Until #44 a
completed `plan` opened it, with a body that named the item, the step and the branch.

Commits are made with git plumbing (`hash-object --no-filters`, a temporary index, `commit-tree`,
`update-ref` against the old tip), so a clean filter or `core.autocrlf` cannot change the bytes that were checked and
nothing else in the working tree or index is committed. A push never forces. Pushes to `winch/*` branches happen also
for failed attempts, so a target repository sees branches without a pull request (see [setup.md](setup.md)).

Repeating after `publish-failed`: the next run starts from the local branch, which holds the commit a failed push left.
Its agent may leave the artifact as it is: an artifact whose SHA-256 equals the record's pending `publishing.sha256`,
for the same step and artifact, is not stale, so that attempt completes and finishes the publishing. Once publishing
is done, an unchanged artifact is stale again. A step whose every attempt writes its artifact anew (`fresh`, today
`plan-review`) is the exception: winch removes the artifact before its agent starts, the pending one too, so its agent
writes the file again; a review written again after a failed push is committed as any review is.

After publishing and the journal end, the state comment on the item is created or overwritten, and the metrics
comment on the pull request is created or overwritten whenever the record knows a pull request: so for the steps after
the action `pull-request` (and for every step of an item whose record holds one from winch 0.0.1), never for `plan`,
`plan-review` and the phases of a run that has not reached it. After a code review, in both verdicts,
the advisory comment of its round follows them (below, "The advisory comment"). None of them ever fails the step: a
failure goes to stderr and the stored id is kept; the next step writes the state and metrics comments (after a stop for
the token the next `winch run` writes the state comment before any step, "The end of the token"), and a review of
the same round run again writes its advisory comment. A stored id that names no comment any more
(deleted, or of another item) is answered by writing a new comment, said on stderr. When the run learned an id after
its push (a comment), winch commits the record once more and pushes it in the same run, so a run from
a fresh clone finds the same comments; when an earlier push of the run failed it only commits. After a code review
that approves, winch commits nothing: the ids stay in the working tree's record and the next commit carries them.

On CI the metrics comment takes everything, the totals of attempts and cost included, from the journal on the branch
`winch-metrics` together with the records of this clone that did not get there (#71; "Metrics journal"). It says how many
attempts have no end record and how many no start record; one without an end may still run in another job, so it is not
called interrupted. When the record's counters say another number of ended attempts, another cost or another number of
unknown costs, the field "Item's record" gives the record's numbers in one sentence: an attempt made outside CI is only
in the record, and one whose count was not committed before its job ended is only in the journal. The field "Not read"
says how many lines of the branch are no record. The field "Not on the branch" says how many records of this job did not
reach `winch-metrics` and that other jobs' records may be missing too; so a repository whose rules refuse the branch
still gets a comment, and a branch that is not there is read as empty and whole only while this job holds no record of
the item. When the branch cannot be read, the comment is left as it was.

Outside CI, and on CI with `metrics.ci: file`, the metrics comment takes its totals of attempts and cost from the record's
counters and its rows, time, tokens and
rounds from the journal on this machine; `src/metrics-comment.ts` is the one place where the two meet. When the
journal holds fewer ended attempts than the counters, a field says so in one sentence. It shows the attempt that just
ended with its final outcome, `publish-failed` included. A run resumed on another machine has the attempts and the
cost of every machine, from the record, and the rows, the time, the tokens and the rounds of this machine only; the field "Recorded here" then says "The table and the time, token and round totals show
only the N of M attempts recorded on this machine", and the rows of the other machine are in its own journal. When the journal cannot be read after the attempt, or winch
could not write it again (so what is there may be the agent's), the metrics comment is left as it was, and stderr says
so besides the journal's own error: a table without the rows would read as an item without attempts (#20). On an item
whose pull request has no metrics comment yet, none is written then; the record keeps no id, and the next step that
can read the journal writes it. The totals are not lost meanwhile: the state comment on the item carries the attempts
and the cost from the record.

### Paths of the machine

What winch publishes for an item names no path of the machine the run ran on (#95): a path would keep the user's name
and the machine's layout in the repository's history. `src/machine-paths.ts` holds both halves, the replacement and
the check that looks for what is left.

**What is replaced.** `replaceMachinePaths()` is the one function that does it:

- a path inside the clone becomes a path from the repository root (`/Users/al/dev/app/test/x.test.ts:57:3` is
  `test/x.test.ts:57:3`), and the clone's own path becomes `.`. Where a path with the user's name follows the clone's
  directly, as a program prints it that joins its directory and an absolute path, both are replaced
  (`/Users/al/dev/app/Users/al/dev/app/config.json` is `. config.json`): the second one is no path in the clone;
- any other path under the home directory becomes `~/…`, and the home directory itself `~`;
- a `file://` before such a path, with or without a host, goes with it: Node prints one in the stack traces of ES
  modules, a terminal's links add the machine's name. Another scheme stays and only the path is replaced
  (`unix:///Users/al/.docker/run/docker.sock` is `unix://~/.docker/run/docker.sock`), because it says what the address
  is for. After a prefix that stays, a path inside the clone starts with `./` (`sqlite:///./test.db`,
  `/@fs/./src/a.ts`): without it a clone at `/app` with a directory `app` in it would leave `sqlite:///app/test.db`, the
  clone's path again;
- every other absolute path (`/usr/…`, `/tmp/…`) stays.

The clone is known as git reports it, with its links resolved, and by the links winch can see: the directory winch was
started in, `PWD` when it names this clone, and the clone below `HOME` as `HOME` is written. The home directory is
`HOME`, as written and with its links resolved. When `HOME` is unset, empty, `/` or not absolute, nothing becomes `~`
and the check looks only for the clone; winch does not ask the system for another home directory, because the one who
started it without `HOME` (a container, a service) left it out, and the paths of the clone are covered without it. A
clone at `/` is not looked for either: every absolute path would be one inside it. Each directory is known in the form
given and in both Unicode forms of an accent, because on macOS git and other tools print different ones.

A directory counts only as a whole: `/Users/alice`, `/Users/al.old` and `/Users/al-/x` are not cut for the home
directory `/Users/al`. Other punctuation ends a path (`in /Users/al.`). Where only punctuation follows the clone's path
and its `/`, the clone itself is meant and `./` stands for it (`**/Users/al/dev/app/**` is `**./**`).

What may stand before a directory depends on whether it carries the user's name:

- **The home directory, and a clone inside it, when the home directory has two or more segments** (`/Users/al`,
  `/home/agent`) count wherever they stand: after the dots and letters of a test runner (`.F/Users/al/…`), after the
  host of any scheme but `http` and `https`, a name in between included (`webpack://@scope/pkg/Users/al/…`), after
  `-isystem`, `~~`, a colour code. The list of exceptions is closed, rather than a list of what is allowed, because a
  form missing from a list of what is allowed would be published, and what was published cannot be taken back; a path
  replaced where it was not meant is an odd word in a report (`backup/Users/al/x` becomes `backup~/x`). The exceptions:
  1. an `http://` or `https://` address up to its query (`https://example.com/Users/al/x`);
  2. the middle of another absolute path, or of one under `~` (`/mnt/Users/al/x`, `~/Users/al/x`,
     `file:///mnt/Users/al/x`), since paths outside the two directories stay as they are. `/@fs` (Vite) and
     `/System/Volumes/Data` (macOS) are no other directory: what follows them is replaced, in a web address and below a
     base path (`/_nuxt/@fs/…`) too. Nor is what follows `/..`: `/tmp/b/../../Users/al/x` names the directory itself.
- **Every other directory** (a clone outside the home directory, `/app`; a home directory of one segment, `/root`, and
  the clone in it) counts only where a path begins, because `src/app` is also a part of many relative paths: a clone
  at `/src/app` leaves `packages/web/src/app/page.tsx` alone. A path begins after white space and most punctuation, an
  option such as `-I`, an empty authority (`sqlite:///`), `vscode://file`, `file://<host>`, `/@fs` and a run of three
  or more dots, a test runner's progress. One dot or two do not count: `./src/app/page.tsx` and `../src/app/page.tsx`
  are ordinary relative paths. Where a path begins, a clone with a short path loses it in every text: with one at
  `/app`, `GET /app/login` becomes `GET login`.

Where a name or a dot runs into a path of the clone, a space keeps them apart (`./Users/al/dev/app/a.ts` becomes
`. a.ts`, not `.a.ts`, which is another file). One expression holds all of this, for the replacement and the check. It
reads the text once from left to right, with each exception as one piece, so its time grows with the length of the text.

A path taken out can bring the parts of another one together, so the replacement goes over its own result until nothing
is left, at most ten times: what it returns holds nothing the check finds. A text that needs an eleventh pass has to be
made for it (the clone's path put into itself ten times over). It is returned as the tenth pass left it: the check then
refuses an artifact or a body that holds it, as any other path, and a comment, which no check looks at, would be
published with what is left.

**Where.** An attempt's artifact is replaced as soon as winch has read it, before anything is computed from it: the
stamp, the plan's completeness check, the checks of `plan-review.md` and `review.md`, the SHA-256 in `publishing` and
the plan's SHA-256 of an admission are all about the text that is committed. The text is written back into the working
tree. An artifact that differs from the one before the attempt only in how it writes a path is stale. The output of
winch's checks is replaced in `## Checks by winch` before it is put into the phase's file. Only the last 64 KiB of an
output are kept, and the cut may stand inside a path, whose rest no replacement would know; so when a start was cut off,
what is left loses its first word too, up to white space or a quote (`keptOutput()` in `src/checks.ts`). The texts of
the plan and the phase files and the item's title are replaced once more when the pull request's body is built, before
the cut, so a file an earlier winch committed with a path does not bring it into the body; the event comment of a stop
is replaced as a whole, which covers error messages; and `winch publish-review` replaces the review it was handed. The
advisory comment is built from the replaced `review.md`. A fix's `review.md` is replaced as a whole too, so a path in a
line of an older review goes with the commit of the fix.

**The check** does not know whether the replacement ran. It shares only its definition of a path: with another one, it
would stop a run on a text the replacement leaves as it is, at every attempt. It names the file, the line and which of
the two directories the line holds, never the path. It stands:

| Where                                                      | What it looks in                                                                                                                                                                                                               | When it finds one                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| at the end of an attempt, before the commit                | the artifact as it would be committed, a stopped phase's and a plan's with questions too                                                                                                                                       | the attempt fails with `machine-path`; nothing of it is committed; the run stops                                                                                                                                                                                                                 |
| right before each push of the item branch (`pushBranch()`) | the item's files in every commit origin was not seen to hold in this run, not only in the last one; a symbolic link by its target; a submodule or a file whose name is not UTF-8 is refused, because winch cannot look into it | nothing is pushed; the step fails with `publish-failed`, an action with `action-failed`; a refusal of a push that carries only the record is said on stderr alone: the one with the comments' identifiers, after an attempt and after the action `pull-request`, and the one of a failed attempt |
| when an item is opened, before an agent starts             | the same, when the branch in this clone is ahead of origin                                                                                                                                                                     | exit 1 on stderr; no agent, no commit, no push                                                                                                                                                                                                                                                   |
| right before the pull request is opened                    | the body winch built                                                                                                                                                                                                           | no pull request; the run stops with `action-failed`; the line named is the item's file the text came from, or the place in the body when no line of a file is the source                                                                                                                         |
| right before the tracker's link changes a body             | the whole new body, through `checkBody` of `Tracker.linkPullRequest`, for a pull request a person opened too, read back to the text it shows (`CodeHost.shownBody()`)                                                          | the body is not sent and the pull request is not linked; the run stops with `action-failed`; the line named is the body's, and the message says to edit the body of the open pull request                                                                                                        |

The body is read back because the renderer writes some characters in another way: `<span>@</span>` in
`/mnt/node@22/Users/al/x` would end the name before the directory, and the check would refuse a body winch wrote itself
from a text the replacement leaves alone. The way back stands beside each thing that writes: `shownText()` beside the
renderer in `src/content/markdown.ts`, and in `src/host/github.ts` the quotes around closing keywords. The check looks
at the whole body rather than at the texts before they are rendered, because it also has to see what a person wrote
there.

What origin holds is what this run saw there: the tip of the item branch and the commit of the setup. The clone's
remote-tracking refs do not count. One stays when its branch is deleted on origin, and a person who deletes the branch
to get rid of a path would have the next run push the same commit again.

The first and the third are more than the two places #95 asks for. A commit refused at the push stays on the branch in
this clone, where each later push would be refused for it, so a path is refused before winch commits it; and a path
that is in such a commit already (by hand, or from an earlier winch) would be found only after an agent was paid for.

What a person does after a stop:

- after `machine-path`: nothing in the item. The branch is where the attempt started, with the stop on it, and the next
  `winch run` attempts the step again. The path should have been replaced, so it is a fault of winch to report. The
  refused text does not stay in the item folder, where the next attempt with the same text would count as stale; it is
  kept in the git directory, with the lines as the message names them, as `refused-artifact.txt` in the directory of the
  step's unfinished attempts (`winch/unfinished/<item>/phase-1/`, `…/fix-round-1/`). It goes when an attempt of that
  step succeeds, and for a phase and a fix also when the next attempt fails;
- after a refusal of commits in this clone: first `git switch <branch>`, because winch refuses before it enters the
  branch and the clone may be on another one. Then either take the path out of a commit of their own
  (`git commit --amend` for the last one), or drop the commits: `git reset --hard origin/<branch>`, or, when origin has
  no such branch, `git reset --hard origin/<default branch>`, after which the next run takes the item again. A file
  corrected in a further commit is not enough, because the commit under it would be pushed too. Commits winch made are
  dropped rather than rewritten: the record names a phase by its commit. The next `winch run` goes on from what is
  left, and the attempts the dropped commits counted are no longer counted;
- after a body that names a path: takes it out of the line named, commits and pushes the file; or out of the item's
  title, when the place named is the body's title; or, when the link was refused, edits the body of the open pull
  request, because the next run finds it open and builds no body again. The next `winch run` does the action again.
  After a change of `plan.md` it first has the plan reviewed again, because the admission names the plan by its SHA-256.

**What neither sees.** A path in an encoded form: the clone or the home directory percent-encoded in a URL
(`file:///Users/j%C3%B3` for `/Users/jó`), a directory name made from a path (`-Users-al-dev-app`), slashes escaped in
JSON (`\/Users\/al`). The directory inside another one, which the second exception leaves: a copy or a mount of it
(`/tmp/coverage/Users/al/dev/app/a.ts`, `/host/Users/al/x`), or an absolute path a program joined to a directory other
than the clone (`~/dev/other/Users/al/x`). One inside a web address before its query. `//app/main.py`
for a clone at `/app`, or `//root/x` for the home directory `/root`: after two slashes it may be an address without its
scheme, and it holds no user's name. A directory without the user's name right after one or two progress dots or a
result letter (`./src/app/x.py:3:` for a clone at `/src/app`): it reads like a relative path, and what is published
holds no user's name. A path of another machine: an item begun in one clone and gone on with in another is looked at for
the second one's directories only. A path split over two lines. The rest of a directory's name after a space, when the
limit on the kept output of a check cut its start off. A path by a link winch was not started through, and a path in
another letter case. A directory whose name goes on after a space (`/Users/al smith` for the home directory `/Users/al`)
is cut, since a text does not say where such a name ends. `requirements.md`, the copy of the item's own text, and the
title of the pull request, which is the item's; code outside the item folder; commits origin already holds; and the logs
winch prints, with what it keeps in the git directory for the next attempt. Comments go through the replacement only:
the check stands before the push and before the pull request's body, as #95 asks.

### The pull request after the last phase

When every phase of the admitted plan is done and the record holds no pull request (the station `pull-request`, "Where
the run is"), `winch run` runs `openPullRequest()` of `src/pull-request.ts`, an action of winch without a model (#44):

1. It looks for the open pull request from the item branch into the default branch (`CodeHost.findOpenPullRequest`).
   One that is open already, opened by a person, keeps its body: the code host interface cannot edit a body, and
   stderr says that winch keeps it. No event is posted for it. (A pull request winch 0.0.1 opened after `plan` is in
   the record, so the action does not run at all: below, "An item that already has a pull request".)
2. Otherwise it builds the body from the item's files as the commit the item branch is at holds them, with the
   machine's paths replaced, cuts it until the host takes it (`CodeHost.pullRequestBodyFits`), checks that it names no
   path of the machine (above, "Paths of the machine"), and opens the pull request, titled with the item's title.
3. It links the pull request to the item through the tracker. On GitHub, `linkPullRequest` appends `Closes
   <owner>/<repo>#<n>` after the last line of the body, so the link stands at the end of the body, not first as issue
   #44 lists it.
4. The run that opened the pull request posts the "pull request opened" event on the item, also when the link failed.
5. It keeps the pull request in the record, commits the record and pushes it.
6. Only once origin holds that record does it write the state comment on the item (step `pull-request`, the pull
   request's address) through the identifier the record stores, and the metrics comment; it then commits and pushes
   the identifiers they got. A comment written before a commit or a push that failed would have its identifier lost
   with that record, and a run in another clone, or the next run, would write a second one.

The body, in this order:

- the item's title, and the item, the branch, the base and the number of phases as fields;
- `End state`: the lines of `## End state` of `plan.md`, a line that starts with `- ` or `* ` without that one
  marker, since the renderer writes its own;
- `To look at`: first every submodule the item branch changes, hidden by `ignore` or not, as `<path> (<change>): a
  submodule: the diff shows which commit it names, not what that commit holds` (#186), also when its path looks like a
  test; then the changed files that decide what the checks do, each with its change (added, changed, deleted, type
  changed) and why winch lists it, then each condition the plan marks `check: human`, which a person checks and winch
  does not record as checked;
- `Not checked`: each condition the plan marks `check: agent-product`;
- `Phases`, last: two lines (winch ran the setup's checks after each phase and committed the phase only with every
  check green; the listed files hold the output of the checks and the agent's proof, which winch does not check), a
  sentence for each phase file that is not on the branch or lacks `## Checks by winch` or `## Conditions`, naming the
  file, and a table with one row for each phase, in order: `Phase` (`<n>: <title>` with the title of the plan's
  `## Phase <n>`, or `<n>`), `Commit` (the full sha the record holds), `Fix attempts` (after red checks, `0` included)
  and `File` (`phases/<n>.md`). The body copies no text of the phase files: whoever wants the output of the checks or
  the agent's conditions opens the file the table names.

**Which files decide what the checks do.** The phases may change them (#41) and winch does not block that; the list
puts them in front of whoever reviews and merges. winch recognises them by their path alone, reading none of them,
among the paths the item branch changed against the commit where it left the default branch (`git merge-base`, then
`git diff --raw --no-renames --ignore-submodules=none`, so a deletion is listed, a rename is a deletion and an addition
and a path is a submodule when git holds it with the mode `160000` at either end; a change
the default branch made after the item branch left it is not the item's and is not listed), the item folder left out.
They are listed in this order, so that the cut drops the tests first:

- every `package.json`, at any depth: its scripts are what `npm test` and the like run, and its dependencies decide
  which tools run;
- a path a command of the setup's `checks` names as one of its words, with or without `./` (`sh scripts/check.sh`);
- a lockfile (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`): it
  decides which versions of the tools the checks run, as the dependencies of `package.json` do;
- test and lint configuration: the names of `CONFIGURATION` in `src/pull-request.ts` (TypeScript and `jsconfig`,
  Biome, ESLint, Prettier, Stylelint, markdownlint, Jest, Vitest, Vite, Playwright, Cypress, Karma, AVA, Babel, Mocha,
  nyc, c8, Deno, pytest, mypy, tox, `setup.cfg`, `pyproject.toml`, nox, flake8, Ruff, Pylint, coverage, RuboCop,
  golangci-lint, Clippy, rustfmt, make, just, Task), the configuration of a tool given as JavaScript, TypeScript or JSON
  where the tool takes either (`jest.config.json`, `babel.config.js`, `.babelrc`);
- a test, when none of the above: a path under a directory `test`, `tests`, `__tests__`, `spec` or `specs`, or a file whose name holds
  `.test.`, `.spec.` or `_test.` (`greeting.test.ts`, `greeting.test.d.ts`, `greeting_test.go`), `test_*.py` or
  `conftest.py`.

A tool whose configuration has another name is not listed, nor a lockfile of another package manager (Cargo, Go,
Poetry, Bundler); the list errs towards listing (a `package.json` whose
dependencies alone changed is listed), because a file left out is one a reviewer does not look at.

**What "Not checked" holds.** While there is no product check, the conditions the plan marks `check: agent-product`:
no step looks at a running product, and the phase skill has the agent write them as "not checked: agent-product". They
are read from `plan.md`, which was reviewed and admitted, not from the agent's phase files. A condition `check: human`
stands under "To look at", since a person is asked to check it. When the plan marks none, the section says so in one
line.

**What a line of an agent's text can do in the body.** The body is built from the agent's text (`## End state` and
the phase titles of the plan) and from winch's own lines; the phase files' text and the output of winch's checks
stay in the files the table of `Phases` lists (#18). It is plain-text comment content, rendered by `renderMarkdown`: no
line can become markup, hide the rest of the body (an HTML comment, `<details>`, an unclosed fence), make a heading
or a link, or mention anyone (`@` is wrapped in an element, which stops GitHub's mention). What rendering cannot stop
is GitHub's closing keywords. GitHub reads `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`,
`resolves` and `resolved`, in any case and also followed by a colon, before a reference (`#10`,
`owner/repository#100`) in a pull request's description and in commit messages, and closes the item when the pull
request or the commit reaches the default branch ([GitHub Docs, "Linking a pull request to an
issue"](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue)).
GitHub's page documents the keywords and their grammar, and nothing about quotes, escapes, formatting or squash
merges. A squash merge can make the body's source the commit message, where a Markdown escape such as `\#3` is plain
text, so escaping is no answer. The GitHub host therefore puts every closing keyword that a reference follows in double
quotes in every string of a new pull request's body and in its title (`closesNothing()` in `src/host/github.ts`):
`"Fixes" #3`, a keyword followed by a quote rather than by the colon or white space the syntax needs. A reference is
anything that starts with `#` or holds a digit, which covers `GH-6` and an issue's URL. Before `#` the white space is
optional (`fixes#7`); before any other reference a colon or white space is required (`closes:GH-5`, `Fixes
acme/other#4`), so that a path or a branch holding a keyword and a digit (`winch/7-fix-2-bugs`, `src/prefix/v2.ts`)
reaches the body as it is (review of #60, round 2). A test holds each form, also a colon followed by white space and a
reference other than `#` (`Fixes: acme/other#4`, `closes: GH-5`, `resolved: <address>`, #63), so that the white space
after the colon cannot be dropped from the rule unseen. Left unquoted by design is a word joined to a reference by any
other character (`fixes(#12)`): whether GitHub reads such a form is not measured. The keyword is matched inside a
longer word too, since GitHub's own word boundary is not documented. A
plain reference such as `#3` stays: GitHub links it and may show the pull request on that item, which closes nothing.
Only the tracker's link closes the item. The title, a person's text, is quoted too, and so is the title winch sends
for the squash commit (`commit_title`, the item's title and the number, #176): GitHub reads keywords in the commit's
subject too.

That a quoted keyword closes nothing is shown for the pull request's description and for the squash commit message.
The trial of 8 Dec (review of #60, ruling 2) opened
pull request 31 of a private test repository with one issue per line: a bare
`Fixes #18` as the control, the quoted forms (`"Fixes" #19`, `"Fixes": #20`, `"Fixes": owner/repo#21`,
`"Fixes":owner/repo#22`, `"closes":GH-23`, `"resolved": <address>`, `"fixes"#25`), the forms winch's renderer gives
`**Fixes** #26`, `` `Fixes` #27 ``, a zero-width character and a non-ASCII letter case, and the quoted keyword in the
title. GitHub's list of the issues the pull request closes (`closingIssuesReferences`) held the control alone. The
owner's session then had #31 approved and squash-merged with its title as the subject and its body as the message:
commit `6dacbf3b0c5562cb7ac73d2dcc960151495ccb6e`, whose message holds every tested line. Its merge closed #18 as
completed (the `closed` event names the commit); #19 to #30 were still open after it, and the owner closed each 41 to
75 seconds after the merge as not planned (the merge at 15:39:36 UTC by the pull request's `merged_at`, their `closed`
events at 15:40:17 to 15:40:51 UTC, read with the REST API on 10 Dec; the events name no commit). The address was
tried as `"resolved": <address>`, with a space; the form winch gives `resolved:<address>`, `"resolved":<address>` with
no space, was not tried. Nor were the three forms with white space and no colon before a reference other than `#`:
`"Fixes" owner/repo#<n>`, `"closes" GH-<n>` and `"resolved" <address>`.

**The size of the body.** GitHub's documentation states no limit for a body. Two reports quote the API refusing a
longer one, "body is too long (maximum is 65536 characters)"
([mshick/add-pr-comment#93](https://github.com/mshick/add-pr-comment/issues/93)) and "Only 65535 characters are
allowed; 65696 were supplied" ([mergeability/mergeable#727](https://github.com/mergeability/mergeable/issues/727)),
but on 8 Dec the API took a pull request body and an issue comment of 70000 characters each (the trial above; the body
was put back and the comment deleted), so the limit today is higher and not known. The GitHub host keeps the lower
number of the reports as its own limit: it counts the rendered body's UTF-8 bytes, which are never fewer than its
characters however GitHub counts them, and keeps 1024 of them free for the link the tracker appends (`BODY_LIMIT`,
`LINK_ROOM`); it measures the body with the quotes it puts around closing keywords. A body winch takes is therefore
one GitHub takes, and a body between that limit and GitHub's is cut although GitHub would take it. When the body does not fit, `pullRequestContent()` cuts, in this order:

1. the agent's text: the lines of `## End state` of the plan;
2. the list of changed files under "To look at", tests last, so they go first.

Within a kind it takes the longest block first and cuts it from its end: a block of several lines loses its second
half, a single line longer than 200 characters is halved and ends with "…", a shorter one is dropped. It never cuts
winch's own lines (the two lines and the table of `Phases`, the sentences for missing files), the conditions the
plan marks `check: human` (they ask a person to look) and the conditions `check: agent-product` (they say what nobody
checked). Every block it cut ends with "Cut here to fit the host's limit for a body; the whole text is in <source>.",
where the source is `<file> on <branch>` for the agent's text, and `the output of git diff
--name-status --no-renames <base>...<branch>` for the list of changed files. When nothing is left to cut and the body
still does not fit, the action fails. The GitHub host also refuses to send a body above the limit.

**What each failure leaves, and the next run.** The station is done when the record holds the pull request, and the
record holds it only once it is linked and the record that holds it is committed and pushed. The step that follows
the action is `review` (#45), which writes the metrics comment as every step does:

| What fails                                                     | What it leaves                                                                                      | The next run                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| building or checking the body, finding or opening              | no pull request in the record; the stop `action-failed`                                             | does the action again                                                                                                                                                                                                                                                                                                                                                                                            |
| the link                                                       | the pull request open, none in the record; its event posted if this run opened it; the stop         | finds the same pull request, links it, posts no event                                                                                                                                                                                                                                                                                                                                                            |
| the event                                                      | stderr; `openedEvent` null; the run goes on                                                         | nothing more: the event is the opening run's                                                                                                                                                                                                                                                                                                                                                                     |
| the record's commit                                            | the pull request open and linked, no comment, none in the record; the stop                          | in any clone: finds the same pull request, links it again, commits and pushes the record, writes the comments                                                                                                                                                                                                                                                                                                    |
| the record's push                                              | the pull request open and linked, no comment, none in the record (the stop commits it so); the stop | in this clone: as for the commit, and pushes what was left; in another clone meanwhile: the same, and this clone's branch then has diverged and its next start is refused ("Item branch")                                                                                                                                                                                                                        |
| the state comment, the metrics comment, or reading the journal | stderr; the identifier as it was (null for a comment not written yet); the run goes on              | the next step writes it                                                                                                                                                                                                                                                                                                                                                                                          |
| the commit or the push of the comments' identifiers            | stderr; the identifiers in this clone's record; the run goes on                                     | a step in this clone, if it runs first, overwrites the comments and pushes them; a step in another clone, whose record lacks them, writes a second metrics comment if the action wrote one, and a second state comment if it wrote a new one (none stored, or the stored one gone; one on origin is overwritten); once it pushes, this clone's branch has diverged and its next start is refused ("Item branch") |

A failure of the action stops the run (`action-failed`, below "The stop"); an `ActionError` carries
its own "How to resume".

**The comments.** The state comment on the item names the pull request from then on (step `pull-request`, outcome
`opened <address>` or `found <address>`, attempt "none: an action of winch without an agent"). On CI the metrics
comment is written from the journal on the branch `winch-metrics` (above, "Publishing"). Elsewhere it
takes its attempts and its cost from the record, which counts every attempt of `plan`, `plan-review` and the phases on
every machine, and its rows, time, tokens and rounds from this machine's journal; on a run resumed on another machine
the field "Recorded here" says how many of the attempts the table and those totals show (above, "Publishing").

**An item that already has a pull request.** A branch whose pull request winch 0.0.1 opened after `plan` has it in the
record, so the station is done, the action does not run, and the body stays as that winch wrote it; winch 0.0.1 kept
the pull request in the record before linking it, so if that link failed, nothing links it now, and a person links it.
One a person opened is found by the action, linked, and kept with its body; winch writes its metrics comment on it.
`CodeHost` has no way to edit a body; a body built from the item's files for such a branch is later work.

### The write boundary, the checks and the change

What gets committed as winch's work is only what the step was allowed to change, and only after winch itself saw the
checks pass (#41). `STEP_RULES` in `src/steps.ts`, next to `STEPS` and `STEP_INPUTS`, holds one row per step:

| Step          | May change in the item folder             | Outside the item folder | Checks | Commits                                |
| ------------- | ----------------------------------------- | ----------------------- | ------ | -------------------------------------- |
| `plan`        | `plan.md`                                 | nothing                 | no     | the artifact and winch's own files     |
| `plan-review` | `plan-review.md`                          | nothing                 | no     | the artifact and winch's own files     |
| `phase`       | `phases/<n>.md` of its own phase          | code                    | yes    | the whole change and winch's own files |
| `review`      | `review.md`                               | nothing                 | no     | the artifact and winch's own files     |
| `fix`         | only the `Decision:` lines of `review.md` | code                    | yes    | the whole change and winch's own files |

"Code" is every path outside the item folder that is not in a reserved place. The reserved places are prefixes
(`RESERVED_PLACES`): `.github/workflows/`, `.claude/`, `.codex/`, `.agents/` and `.winch/` (the setup, and the
folders of every item). A path is in a reserved place when it starts with the prefix, is the place itself, or stands
on the way to it (`.github`, a link put where `.github` was). Letter case does not count, on every file system:
where the file system does not tell case apart, `.CLAUDE/settings.json` is `.claude/settings.json`, and a rule that
held only on some machines would hold on none; so this item's own file in another letter case is reserved too. A
letter outside ASCII that folds to a letter of a reserved name counts as that letter: each character is compared in
upper and then lower case, so `.agentſ/x` (long s, which APFS folds to `s`) is in `.agents/`. The
item folder and the directories on the way to it
are outside too. On CI the review may write `run-request.md` too (#75, `withRunRequest()`; above, "Runs the reviewer
asks for"); the row itself does not change. A `Decision:` line is a line the reader of `review.md` takes for one: outside a fenced code block,
after at most three spaces and an optional list mark, `decision` in any case and a colon (above, "The fix step");
a fix's `review.md` must equal the one at the attempt's start once those lines are taken out of both, and must still
be a regular file. A fix's answer to its review (`answered`, below, "Where the run is") can therefore be
written only in `Decision:` lines, where the reader of `review.md` takes it from (above, "The fix step"). The artifact of `phase` is
`phases/<n>.md`: a step's `artifact` may hold `{phase}`, which `artifactFor()` in `src/steps.ts` replaces with the
attempt's phase before anything else of the attempt reads it.

The change list (`src/change.ts`). Before the agent starts, `prepare()` lists what differs from the attempt's start
(the item branch's commit); after the agent, `takeChange()` lists it again, and the agent's change is what is new or
differs from the first list (`changedSince()`). Both lists come from `git status --porcelain=v1 -z
--untracked-files=all --no-renames --ignore-submodules=none`, run against a temporary index read from the start
commit, so the clone's index neither hides nor invents a change (an agent that staged a file, or set
`skip-worktree`, gets the same list), and names are taken as bytes: a name may hold a space, a quote, a line break or
bytes that are not UTF-8. Every listed path is then looked at with `lstat` and never followed: absent, a file with
its mode (100644, or 100755 when the owner may execute it) and SHA-256, a symbolic link with its target, a directory
git lists as one path (a directory that holds `.git`, a repository inside, or a path that is a submodule in the start
commit, whatever its working tree holds now) or something else. A plain directory where git lists a path is absent
for that path, because git lists the files inside on their own: a file replaced by a directory, or a directory by a
file, is a deletion and an addition, each judged by its path. A rename is a deletion and an addition, so both paths are
judged; a deleted file is judged by its path, a changed mode by its path, and a link put where a file was by its own
path and by its target. winch's own files (`requirements.md`, the record, `.winch-metrics/`) are not the agent's
change: what the agent did to them is undone as before (above, "winch's own files"). Ignored files are not listed,
so they are never judged, committed or touched.

What the change list does not see: a file an ignore rule hides, also when the agent wrote that rule in the same
attempt (the `.gitignore` change itself is listed and judged; the file it hides is never committed, stays in the
clone, and the checks run with it there); and anything under the git directory. When such an attempt of a step whose
row changes code (`phase`, `fix`) is not finished, winch lists the change once, while the agent's rule still hides
the file, and puts the `.gitignore` back: the file, no longer hidden, stays untracked in the working tree, stderr
says the tree could not be put back completely and names it, and the next step that changes code is refused for a
tree that is not clean until a person removes it. `plan` and `plan-review`, whose rows do not change code, do not
put the tree back: the agent's `.gitignore` and the file it hides stay as the agent left them. `review`, whose row
does not change code either, puts the agent's `.gitignore` back, since a `.gitignore` lies outside its boundary
(`StepDefinition.undoOutside`), but not the file it hid: winch lists the change once, while the agent's rule still
hides the file, so the file, no longer hidden, stays untracked in the working tree, and stderr does not name it
(above, "The code review").

The boundary is checked on the agent's change after the agent ended and winch wrote its own files again, and before
winch reads the artifact once more and stamps anything into it (the `## Vision` of a plan). A path is outside when the
step's row does not allow it; when its name is not UTF-8; when it is a directory (a submodule's new commit, or a
repository the agent made inside) or neither a file nor a link; and, for a link, when its target is absolute, leaves
the repository, is the repository root, or resolves (lexically, from the link's directory, with no link on the way
followed, and with trailing slashes dropped, so `../.github/` names `.github`) to a path the step may not change. A link from a reserved place to elsewhere is not followed: the link is
judged by its own path, which is reserved. An attempt with a path outside fails with `out-of-bounds` when nothing
else failed it; stderr names each path with why it is outside. An attempt that failed for another cause keeps it, and
stderr names the paths outside as well. Nothing of an `out-of-bounds` attempt is committed or published: its record,
with the attempt counted, stays in the working tree, as for an incomplete plan.

Before #41 a plan attempt that changed other files than `plan.md` completed: those files stayed in the working tree,
were not committed (only the artifact and winch's own files were), and nothing said so. Now that attempt fails with
`out-of-bounds` and commits nothing; `test/checks.test.ts` ("fails a plan that changed another file than plan.md")
holds it. The files stay in the working tree for a person, because a plan step does not put the tree back.

The checks (`src/checks.ts`). A step whose row has checks (`phase`, `fix`) runs every command of `checks` in the setup
read from the default branch, in order, after the boundary held and the artifact passed its checks, and stops at the
first red one. Each command runs as `/bin/sh -c <command>` in the repository root, with no input, in a process group
of its own; output and error are taken together and the last 64 KiB of each command kept. A command is green when it
exits 0, red otherwise. `limits.check-seconds` (default 600, at most 2147483, [setup.md](setup.md)) is the time limit of each command:
when it runs out the group gets SIGTERM, 2 seconds later SIGKILL, and the command is red. Whenever a command ends, its
group gets SIGKILL, so nothing it left running goes on changing the clone. stdout says `Check: <command>: <verdict>`
for each command. A step that changes code and a setup with no checks are refused before the attempt starts (exit 1,
no journal entry): winch would otherwise commit code nobody checked.

The environment of the checks is built from an allow list (`CHECKS_PASSED`), not from winch's own:

| Variable                                                               | Why it is passed                                                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `PATH`                                                                 | to find the repository's tools                                               |
| `HOME`, `USER`, `LOGNAME`                                              | tools read configuration and caches from the home directory and ask who runs |
| `LANG`, `LANGUAGE`, `LC_*`, `TZ`                                       | the locale and the time zone, which output and tests depend on               |
| `TMPDIR`, `TMP`, `TEMP`                                                | where tools put temporary files                                              |
| `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` | where XDG tools keep configuration, caches and data when moved               |
| `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`                 | the certificates the machine trusts: public certificates, never a key        |
| `CI`                                                                   | test runners decide from it whether to wait for input or watch files         |

Left out on purpose: the tracker's token (`GITHUB_TOKEN`, `GH_TOKEN`) and every provider key, `SSH_AUTH_SOCK` (the
agent that holds the keys of winch's pushes), the proxy variables (a proxy URL may hold a password), `XDG_RUNTIME_DIR`
(where key agents keep their sockets) and every `GIT_*` variable (one can name a program that hands out credentials).
A variable on the list that a profile of the setup names as its account (`secret:<NAME>`) is dropped too, compared
without letter case. The checks are not a sandbox: they run as the same user, with the same file system and network.

What the checks run on, and what is committed. Before the checks, winch builds the tree of the start commit with the
agent's change (`treeWith()`); the artifact's entry must hold the bytes the artifact checks read. Checks may only
read: after each command winch lists the change again, and a path that is not ignored and that a check added, changed
or removed, also one a later check put back as it was, makes the attempt red (`checks-failed`, also when every command exited 0), with the paths named on stderr and in `checks.txt`; nothing
is committed, and the tree is put back as for any red attempt. What the checks write to ignored paths stays. Every
command runs even when one changed something, and the paths every command changed are named together. The checks run
the agent's code, so after them winch puts HEAD and the branch back, and the index with them when a check moved
either, and writes its own files again, as after the agent, however the checks end: also
when they were interrupted and when they end with an exception (the attempt then ends `internal-error`); a file of its own a check changed is named on stderr. A green `phase` or `fix`
commits that tree with winch's own files: every path of the change, added, modified, deleted, a rename as a deletion
and an addition, each with its mode (`core.fileMode=false` keeps the start's mode); a symbolic link is committed as a
link (mode 120000, its target as the blob) when the boundary allowed it. Each file is read again and must hold the
bytes that were listed. Submodules and nested repositories are out of bounds, so never committed; ignored files are
never committed.

A phase. The record holds the phase under way (`phases` gets `{phase, commit: null}` before the attempt; a phase that
is done, a phase after one still under way or a gap is refused before the attempt). A green phase gives two commits:
`Add phase <n> of item <ref>` with the change, `phases/<n>.md`, `requirements.md` and the record, then the record
with that commit's hash in `phases[n].commit` (the commit winch makes when the run learned identifiers, above,
"Publishing"; the trace names the last). A phase whose agent or artifact failed commits only winch's own files, as
before.

An unfinished attempt of a step that changes code (red checks, out of bounds, any other failure, interrupted) leaves
the working tree as it was at the start, winch's own files aside (the record, with the attempt counted, stays there
for the next attempt, uncommitted after `out-of-bounds` and `checks-failed`; `requirements.md` stays as the take
committed it): winch takes the diff of the attempt's change against the start commit
(`git diff --binary --full-index --no-renames` between two trees, so binary files and links are in it and `git apply`
reads it), puts every path the change list names back to the start commit (`checkout-index` for a path the commit
holds; for any other path an `lstat` walk removes it without following a link, and prunes directories left empty; a
submodule is left alone and named on stderr), and keeps two files for the next attempt of the same step:

- `failed-attempt.patch`: a header of lines starting with `winch: ` (why the attempt did not finish, and the paths
  outside the boundary with why, which `git apply` passes over as text before the first diff) and the diff;
- `checks.txt`: the output of the checks when they were red: which setup, then each command with its verdict and its
  kept output.

They live in the git directory, in `winch/unfinished/<ref>/<step>[-<phase>|-round-<round>]/`, written through
`src/files.ts` like the record's trace, and are handed to the next attempt through `AttemptOptions.handed` (the
default for a code step when the caller hands nothing). An attempt that passes removes them. The agent cannot pass
its own text off as winch's there: its file tools may write only in the working tree and the two temporary
directories (`--restricted`, [setup.md](setup.md)), not in the git directory; winch writes the files after the agent's
process group and the checks' groups got SIGKILL, and replaces the directory as a whole, removing what stood there
without following a link; a file in the working tree with the same name is never read. Ignored files and the journal
are not touched. What still gets through: a process run as the same user that left its group (`setsid`) can write in
the git directory, and so can a check the agent of `phase`, `review` or `fix` runs with its shell (#42; below,
"Launch adapter"). A code step starts only from a clean working tree
(winch's own files aside): a person's change would otherwise be put back with the agent's, or committed as the
agent's. The refusal comes after winch entered the item branch: by then the local branch `winch/<ref>-<slug>` may have
been created and checked out, which changes no file of the working tree (winch enters it with a dirty tree only when
the tree is at its commit already); nothing else is written, no journal entry, no record, no input directory.

What the boundary does not hold: the files that decide what the checks do (the scripts in `package.json`, the test and
lint configuration, the tests themselves) lie inside the boundary of `phase` and `fix`, so the agent may change them;
winch does not block that, and the pull request of #44 lists them for a person. Plan, plan-review and review may start in a dirty tree; a path whose state did not change during the attempt
is not the agent's, so a person's pre-existing file is neither committed nor removed.

### Code host

Pull requests are not tracker operations: the core opens and finds them through `CodeHost` (`src/host/contract.ts`),
whose GitHub implementation (`src/host/github.ts`) works in the repository the raw `remote.origin.url` names (read
with `git config`, so an `insteadOf` rewrite does not change it), with the same token and API address as the tracker
adapter and the client both share (`src/github/client.ts`). The tracker's repository may differ (`GITHUB_REPOSITORY`).
It finds the open pull request with `head=<owner>:<branch>` and `base`, and takes an answer only when the pull request
it names has that number in its API URL, its web URL on the web address, is open, comes from this repository's branch
(not a fork's) and goes into that base; two open ones are an error. It writes a comment (the metrics comment, the
advisory comment of a code review) only after reading the pull request it was given, and refuses one whose rendered body
is longer than its limit without sending it (`commentFits`; "The code review", "The advisory comment"); before overwriting a comment it reads it, and the comment must have that id and belong
to that pull request, and the answer to the write must name the same comment. It follows no redirect.

**The names of the required checks (#176).** `requiredCheckNames(branch)` gives the names the host's rules require on a
branch, whether or not they reported on any commit, sorted and each once; none when no rule covers the branch. On GitHub
it is the union of two reads: GraphQL `ref(qualifiedName: "refs/heads/<branch>") { refUpdateRule {
requiredStatusCheckContexts } }` (the branch protection rule) and REST `GET /repos/<owner>/<repo>/rules/branches/<branch>`,
every page, the `context` of each `parameters.required_status_checks` of the entries of type `required_status_checks`
(the rulesets). `branchProtectionRule` and `GET /branches/<branch>/protection` are refused to the author app's token
(measured 17 Dec 2026), so neither is used. `refUpdateRule: null`, `requiredStatusCheckContexts: null` and an empty list
give no name. A failure is never an empty list, which would say nothing is required: a null ref is `HostError`
"not-found"; an error of either read, a `requiredStatusCheckContexts` that is neither a list nor null, and a rule
without its list or a name are "failed". The stand-in gives the names a test sets, none by default.

**Reviews, the verdict, the automatic merge, comments and checks (#63, #67).** On CI a review counts toward the merge and
winch can merge on it, so `CodeHost` has ten more operations. The binding review (#67) calls
`pullRequestState`, `submitReview`, `verdictFor`, `requiredChecks`, `checkLog` and `dismissVerdict`; `winch close` (#70)
calls `pullRequestState`, `commentsSince` and `requiredChecks`; the merge after an approve (#68) calls `mergePullRequest`, `mayBypassRules`,
`pullRequestState`, `requiredChecks`, `verdictFor` and `commentsSince`; nothing calls `enableAutoMerge`. Each that takes a commit takes it only as its full name, 40 lowercase hexadecimal digits (`COMMIT` in
`src/host/contract.ts`). Every operation checks its inputs first (the commit, the time, the size of a review's body) and
refuses a bad one with `HostError` "invalid" before it sends a request, also for a pull request that does not exist
or an identifier the host never gives (on GitHub one that is not a number); only then does it look at the identifier
and read the pull request, and one that names no pull request fails "not-found". The stand-in checks in the same order,
so both hosts give the same kind of error for the same call (`writeComment`, older than these six, checks a comment's
size before the read on GitHub and after it in the stand-in). On GitHub:

| Operation          | What GitHub is asked                                                                                                                                                       | What the host decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pullRequestState` | `GET /pulls/<n>`                                                                                                                                                           | `merged` when `merged` is true, else `state`; the merge commit only once merged, because before the merge `merge_commit_sha` names a test merge on no branch; a fork when the head's repository is not this one, also when it is gone (`head.repo` null, a deleted fork)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `submitReview`     | `GET /pulls/<n>`, then `POST /pulls/<n>/reviews` with `commit_id`, `event` and the body                                                                                    | "invalid", nothing sent, when the commit is not the head the read gives; the body rendered as a comment's and held to a comment's limit (`commentFits`); the review comes back as published, and an answer for another commit, verdict or pull request fails "failed" with the note that one may stand                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `verdictFor`       | `GET /pulls/<n>/reviews`, every page                                                                                                                                       | of the reviews by the identity (logins compared without case) on that commit and in the state `APPROVED`, `CHANGES_REQUESTED` or `DISMISSED`, the last; null when there is none or the last was dismissed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `enableAutoMerge`  | `GET /pulls/<n>`, then GraphQL `enablePullRequestAutoMerge` with `expectedHeadOid` and `mergeMethod: SQUASH`                                                               | "invalid", nothing turned on, when the read shows the pull request not open or its head another commit; a head that moves after the read makes GitHub refuse, which fails "failed", as do any other error in GitHub's answer and an answer that shows no squash merge turned on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mergePullRequest` | `PUT /pulls/<n>/merge` with `sha` and `merge_method: squash`, and no read before it                                                                                        | 200 with `merged` true is merged, 409 a head that moved, 405 a refusal with GitHub's message; any other answer, or none, fails "failed" (404 "not-found"), and the merge may have happened                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mayBypassRules`   | GraphQL `pullRequest(number)` with `viewerCanMergeAsAdmin`                                                                                                                 | `true` or `false` as given; null for any other value or none; an answer about another pull request fails "failed"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `commentsSince`    | `GET /pulls/<n>`, then `GET /issues/<n>/comments?since=<the second before the time>`, every page                                                                           | the comments written in the second of the time or later, oldest first, each with its identifier, its author (null for a user GitHub no longer names), the time it was written and its text as it is now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `dismissVerdict`   | `GET /pulls/<n>/reviews`, every page, then `PUT /pulls/<n>/reviews/<id>/dismissals` with the message and `event: DISMISS`                                                  | the identity's latest review on the commit, as `verdictFor` finds it; null, nothing sent, when there is none or it is dismissed already; "invalid" for an empty message; an answer that is not that review, dismissed, fails "failed"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `checkLog`         | as `requiredChecks`, then `GET /actions/runs/<run>/jobs?filter=latest`, every page, and `GET /actions/jobs/<job>/logs`, whose redirect is followed once, without the token | the end of the log of the required check of that name on the commit, at most the given number of bytes, cut between UTF-8 characters (`logEnd()`); null for no such check, a commit status, a check run of no workflow run, no job whose `check_run_url` is the run's, or a log that is gone (404, 410); the redirect must be HTTPS, with no user or password, and answer 200                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `requiredChecks`   | `GET /pulls/<n>`, then GraphQL `statusCheckRollup.contexts` of the commit with `isRequired(pullRequestNumber)`, every page                                                 | the required ones, the latest of each name by start, whatever order GitHub lists them in; a null node, a check run without its name or `status`, or whose `startedAt` is neither null nor a readable time, a status without its `context`, `state` or a readable `createdAt`, and a commit without the field `statusCheckRollup` or a rollup without `contexts.nodes` fail "failed"; a `startedAt` of null is taken (below, "Required checks"), and a `statusCheckRollup` of null gives no checks (a missing `pageInfo` ends the paging, and a completed run without `conclusion` is a failure); `SUCCESS`, `NEUTRAL` and `SKIPPED` of a completed check run and `SUCCESS` of a status are success, a run not completed and a status `PENDING` or `EXPECTED` pending, everything else failure (`STALE`, `CANCELLED`, `ACTION_REQUIRED`, `ERROR` too); the link is the run's `detailsUrl`, else its page on GitHub (`permalink`), or a status's `targetUrl`, which may be none; sorted by name |

Why each of these is so:

- **The review is pinned and checked against the head.** GitHub takes any `commit_id` and, without one, puts the review
  on the newest commit ([REST "Create a review for a pull
request"](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request)). The host always sends
  the commit, and refuses before sending when the head is another one, so a verdict on old code is never published on
  new code. A push between the read and the write still leaves a review on the commit it judged: `verdictFor` of the
  new head is then null. What the host does not do is what `review-guard.ts` does after a write, read the head again
  and dismiss an approval whose head moved; GitHub's branch protection can count an approval of an older commit
  unless it dismisses stale approvals, so `winch publish-review` does that step (#67, `dismissVerdict`). The identity is the account of the
  token the host was built with; the reviewer's host gets the reviewer's token (setup.md, "What publishing needs").
- **The verdict.** GitHub lists reviews in chronological order (REST "List reviews for a pull request"), so the last
  matching one is the latest. A review on another commit is not the verdict for this one, also when it is newer. A
  dismissal turns the review it dismisses into `DISMISSED`, and a dismissed verdict counts for nothing: when the latest
  review on the commit was dismissed the verdict is null, also with an earlier one standing, because the dismissal took
  the identity's judgement of that commit back; a review that
  only comments (`COMMENTED`) or is not submitted (`PENDING`) judges nothing and is passed over, as GitHub's own page
  does not let a comment undo an approval.
- **The automatic merge.** The REST API has no endpoint for it; GraphQL's `enablePullRequestAutoMerge` takes the
  expected head, "The expected head OID of the pull request", and the merge method, `MERGE` when left out (GraphQL
  reference, "Pull requests"). The host reads the head first, so that the usual case sends nothing, and passes
  `expectedHeadOid`, so that GitHub itself refuses a head that moved after the read. GitHub's message for that refusal
  is not documented and was not measured, so any error fails as "failed" and the caller cannot tell it from another.
  The GraphQL address is `https://api.github.com/graphql`, GitHub.com's endpoint (["Forming calls with
GraphQL"](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql)). GitHub Enterprise Server is not
  supported by the GraphQL operations yet: it answers REST at `http(s)://HOSTNAME/api/v3` and GraphQL at
  `http(s)://HOSTNAME/api/graphql` (Enterprise Server's ["Getting started with the REST
API"](https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/getting-started-with-the-rest-api)
  and ["Forming calls with
GraphQL"](https://docs.github.com/en/enterprise-server@latest/graphql/guides/forming-calls-with-graphql), read 10
  Dec), so the REST address with `/graphql` would miss it. `graphql()` in `src/github/client.ts` refuses any API address
  other than `https://api.github.com` with `HostError` "invalid" and sends nothing; `enableAutoMerge` and
  `requiredChecks` then fail after their REST read. Not measured: what the mutation
  does for a pull request that can already be merged; GitHub's page offers the automatic merge "only on pull requests
  that cannot be merged immediately" (["Automatically merging a pull
request"](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request)),
  and `gh pr merge --auto` asks for it only when the merge state is none of `CLEAN`, `HAS_HOOKS` and `UNSTABLE`
  (`isImmediatelyMergeable` in `pkg/cmd/pr/merge/merge.go` of cli/cli at
  `46f1565c7f32772bc99abba1602d2919135b154e`). That is one reason why nothing in winch calls this operation ("The merge
  after an approve", #68). The same page: the automatic merge is turned off when someone without write rights pushes
  to the branch.
- **The merge (#68).** REST "Merge a pull request" (<https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request>):
  `sha` is the "SHA that pull request head must match to allow merge", `merge_method` one of `merge`, `squash` and `rebase`,
  and the answers are 200 "if merge was successful", 405 "Method Not Allowed if merge cannot be performed", 409 "Conflict if
  sha was provided and pull request head did not match", 403, 404 and 422 "Validation failed, or the endpoint has been
  spammed". Only 200 with `merged` true is a merge, 409 a moved head and 405 a refusal; every other answer fails, and the
  caller reads the pull request. The host sends `commit_title` and `commit_message` (#176, "The merge after an approve"), so the squash commit
  gets winch's text and not the repository's setting. GitHub's page recommends its asynchronous merge API instead of this endpoint; winch does not use it
  here, because one request with one answer is what "The merge after an approve" is built on, and a merge queue is out of scope. The
  endpoint has no option that goes around rules, and it "does not support stacked pull requests or
  merging with a merge queue": into a branch with a merge queue a person merges. What GitHub answers in practice was not
  measured, and the recordings of these cases are made up after that page.
- **The right to bypass the rules (#68).** GraphQL's `PullRequest.viewerCanMergeAsAdmin`, "Indicates whether the viewer can
  bypass branch protections and merge the pull request immediately" (GraphQL reference, `PullRequest`); REST does not give it.
  `true` and `false` are the answer, and any other value, or none, is "the host does not say", which `src/merge.ts` takes as
  `true`. Not measured: the value `true` on a live host; whether it is also `true` for an app on the bypass list of a
  ruleset; and what it is for an administrator whom the protection does not include, when every check is green (it may then
  be `true` always, and winch never merges with such an account). The recordings are made up after the reference.
- **Comments since a time** are the comments of the pull request's conversation (the issue endpoint), not line
  comments or the bodies of reviews. GitHub's `since` takes `YYYY-MM-DDTHH:MM:SSZ` and filters on the last update
  ("Only show results that were last updated after the given time", REST "List issue comments"). GitHub gives a
  comment's `created_at` in whole seconds, so the resolution is the second: a comment is kept when the second it was
  written in is the second of the time or later, also when the time has a fraction the comment's time lacks (a
  `/winch fix` written in the same second as the time is not lost; one read twice is the lesser harm). Whether "after"
  is strict is not documented, so the host asks from the second before and decides by the time each comment was
  written: one written before and edited after the time is left out. The list is "ordered by ascending ID", which is the
  order they were written in; each comment comes with its identifier, so a caller can name the command that used a
  round (#69).
- **Required checks.** Only GraphQL says whether a check is required for a pull request (`isRequired`, "Whether this is
  required to pass before merging for a specific pull request", GraphQL reference "Checks"). Which rules it reads
  (branch protection, rulesets) and with what rights is not documented and not measured, nor what it answers for a
  number that names no pull request, so the host reads the pull request first. A check run again reports a second run
  under the same name; the latest by start time decides, whatever order GitHub lists them in. A run not started yet is
  the latest, so the check is pending until it ends; a run that ended without a start (cancelled while queued) ranks
  before every started run, as `gh pr checks` takes a missing start as the zero time. `gh pr checks` keeps the most
  recent of repeated runs (`eliminateDuplicates` in `pkg/cmd/pr/checks/aggregate.go` of cli/cli at
  `43d670fd5b2717acf0f6c4069fc15ae9da4e46f9`, which also keys on the workflow and the event; the host keys on the name,
  as branch protection names a required check). A required check passes with "a `successful`, `skipped`, or
  `neutral` status" (["About protected
branches"](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)).
  A required check that has not reported on the commit is in no rollup and so in no list: an empty list does not mean
  green. GitHub's automatic merge waits for every required check anyway.
- **Dismissing a verdict (#67).** REST "Dismiss a review for a pull request"
  (<https://docs.github.com/en/rest/pulls/reviews#dismiss-a-review-for-a-pull-request>): `PUT
  /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/dismissals`, `message` required, `event` "Can be one
  of: DISMISS", answers with the review. "To dismiss a pull request review on a protected branch, you must be a
  repository administrator or be included in the list of people or teams who can dismiss pull request reviews": the
  reviewer's account must be allowed to dismiss on the default branch; a refusal leaves the approval standing, and
  `winch publish-review` then says to dismiss it by hand and exits 1. The host dismisses by the review's id, which it
  reads with the reviews (not from the write's answer), so a dismissal is of the latest review on that commit.
- **The log of a check (#67).** GraphQL gives a check run's `databaseId` and its suite's workflow run
  (`CheckRun.checkSuite`, `CheckSuite.workflowRun`, `WorkflowRun.databaseId`; GraphQL reference, "Objects"). REST "List
  jobs for a workflow run" (<https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run>)
  gives each job's `check_run_url`; no page says that a job's id equals its check run's, so the host matches the job by
  that URL, `<API>/repos/<owner>/<repo>/check-runs/<id>`, without case. REST "Download job logs for a workflow run"
  (<https://docs.github.com/en/rest/actions/workflow-jobs#download-job-logs-for-a-workflow-run>) answers 302 Found, "Look
  for Location: in the response header", a link that "expires after 1 minute"; for this endpoint and the list of jobs,
  "Anyone with read access to the repository can use this endpoint". The page names no permission of a fine-grained
  token or of a GitHub App for either, and none was measured (setup.md, "What publishing needs"). The link is followed once (`GitHubClient.download()`) without the token, since it is signed and on another
  host; the whole log is read and its end kept. A check of another CI (a commit status, a check run of an app that is
  not Actions) has no log winch can read: the reviewer gets its conclusion and link only. These recordings follow the
  reference, like the rest of `test/fixtures/github/host-contract.json`; none was captured from GitHub.

The stand-in (`test/helpers/memory-host.ts`) implements every operation, with arrangements for what people do on the
host (a pull request someone opened in any state, a push, a merge, a close, a comment at a time, a dismissal, a check
reporting) and settings (`clock`, `headOf`, the body and comment limits); `test/host-contract.test.ts` runs the same
cases on it and on recorded GitHub responses (docs/testing.md, "Code host contract"). One difference is kept: the
stand-in knows no commits, so `requiredChecks` of a commit nothing reported on gives none, where GitHub fails
"not-found" for a commit it does not know.

### Credentials

git calls get no token from the environment (`gitEnv` in `src/git.ts` passes none), so a push uses what the clone
itself is set up with: a credential helper or SSH locally, and in GitHub Actions the header `actions/checkout` keeps
in a file under `$RUNNER_TEMP` that the clone's configuration includes. What a target repository has to set up, and
why the template pins that checkout, is in [setup.md](setup.md).

### Decisions taken for publishing

- The record file is `execution-record.json`, format `winch-execution-record`, version 4 since #162 (version 3 since #45, version 2 since #35, version 1 before):
  JSON reads without a dependency, and a named, versioned format lets a later winch refuse what it cannot read instead
  of misreading it.
- One cause class, `publish-failed`, covers a failed commit or push: each needs the same answer (run the step again),
  and the detail on stderr names which one failed. Until #44 it covered the pull request and its link too.
- The artifact a pending publishing vouches for is not stale: a repeat after `publish-failed` must not need a new
  plan, and the SHA-256 ties the exemption to the exact bytes that passed the checks.
- The "pull request opened" event is posted only by the run that opened it, never caught up later: a later run cannot
  tell whether a person opened the pull request, and a second event would repeat the first. The opening run posts it
  also when the link then fails (#44), and a later run that finds the pull request records no event id.
- The pull request opens once, after the last phase, in the action `pull-request` (#44): it is where the reviewer,
  whoever merges and the next agent read the proof, so it opens when there is code and proof to read. `plan`,
  `plan-review` and the phases push the branch only.
- The station `pull-request` is done when the record holds the pull request, and the record holds it only once it is
  linked and the record that holds it is committed and pushed (#44): a failure before that leaves the record without
  it, and the next run finds the same pull request and links it instead of opening another; a pull request kept
  before its link would never be linked by a later run, which goes on past the station.
- A failed push of the record after the pull request stops the run like a failed commit, and no comment is written
  before origin holds the record (#44, review of #60, ruling 3): with stderr only, the next run in the clone went on
  past the station and pushed nothing, while a run in another clone wrote a second metrics comment and left this
  clone's branch diverged.
- The action writes the item's state comment through its stored identifier (#44, review of #60, ruling 4): the last
  state comment before it, from the last phase, said "Pull request: none yet", and no step follows the action yet.
- The body is built from the commit the item branch is at, never from the working tree (#44): a file only the working
  tree holds is the trace of an interrupted step, not proof of a finished one.
- The body is plain-text comment content, each line of an agent's section one entry (#44): rendered as every comment,
  no line can be markup, hide the rest of the body or mention anyone, and the reviewer reads the agent's words as
  written. A Markdown rendering of the agent's text would let it do all three.
- Neither `## Checks by winch` nor the agent's `## Conditions` is copied into the body (#18, answer A): the table of
  `Phases` names each phase's file, which holds both, and the body's two lines above it say that winch committed a
  phase only with every check green and does not check the agent's text.
- The link that closes the item stands at the end of the body, where the GitHub tracker adapter appends it (#44, the
  lead's answer of 8 Dec): issue #44 lists it first, and the adapter is not changed.
- A closing keyword that a reference follows is put in double quotes in every string of a new pull request's body
  and in its title (#44), in the GitHub host: the squash merge may copy the body's source into the commit message and
  makes the title its subject, where GitHub reads keywords in plain text and a Markdown escape does not count. The rule is GitHub's, so it lives in the GitHub host,
  not in the core or in `renderMarkdown`, which comments share and where a keyword closes nothing.
- The body's limit is 65535 characters, counted as UTF-8 bytes, with 1024 kept free for the link (#44): the
  documentation states none, two reported messages of the API disagree by one, and a byte is never fewer than a
  character. The trial of 8 Dec found GitHub taking 70000 characters, so the limit is lower than GitHub's: it cuts some
  bodies GitHub would take and never sends one GitHub refuses; raising it waits for a measured limit.
- The cut takes the agent's text (`## End state` of the plan) first, then the list of changed files, tests last, and
  never winch's own lines, the table of `Phases` or the conditions for a person and not checked (#44, review of #60;
  #18 took the output of the checks out of the body): the agent's text stays whole
  on the branch, the list is printed again by one git command, and what a person must look at or what nobody checked
  is the part of the body a reviewer cannot get elsewhere.
- A branch that already has an open pull request keeps its body (#44, the lead's answer of 8 Dec): `CodeHost` cannot
  edit a body, and changing a body a person wrote would need a rule of its own; editing it is later work.
- A step without checks commits only the artifact, `requirements.md` and the record, never the whole item folder:
  anything else the agent wrote has not passed a check. Since #41 anything else the agent wrote fails the attempt with
  `out-of-bounds` instead of being left unsaid in the working tree.
- The boundary is judged on a change list taken against the attempt's start with a temporary index (#41): the clone's
  index belongs to the agent during the attempt, and a list from it would let a staged or `skip-worktree` path hide.
- winch's own files are not the agent's change for the boundary (#41): winch writes them again whatever the agent did,
  as before, and calling the agent's edit to them `out-of-bounds` would stop a step for something that never reaches a
  commit.
- An attempt that already failed keeps its cause, and the paths out of bounds are said on stderr (#41): the first cause
  is what made the attempt fail, and either way nothing of the agent's is committed.
- `out-of-bounds` and `checks-failed` commit nothing, not even the record (#41): like an incomplete plan, the attempt is
  counted in the record left in the working tree, and a commit of only the record would push a branch that says
  nothing about what failed.
- An empty `checks` list refuses a step that changes code before it starts, with no journal entry (#41): an empty list
  would mean committing code no check ran on, which is what the boundary exists to prevent; refusing before the agent
  costs nothing.
- The time limit is per command, `limits.check-seconds`, default 600 (#41): one hung command must not hold a run for
  good, ten minutes covers a test suite of a usual repository, and a per-command limit says which command hung. A
  timeout is red, not a cause of its own: the next attempt must make the checks pass either way.
- The checks stop at the first red command (#41): the next attempt has to fix that one first, and later commands often
  depend on it (a build before tests).
- 64 KiB of each command's output is kept, from its end (#41): a test runner says what failed at the end, and the
  file must stay small enough to hand to an agent.
- The checks run as `sh -c` in the repository root (#41): a command in the setup is written as a person types it, with
  pipes and `&&`, and `/bin/sh` is on every machine winch runs on (Linux, macOS).
- Checks may only read (#41, review round 1, the owner's decision): a path that is not ignored and that a check added,
  changed or removed makes the attempt `checks-failed`. What is committed must be what the checks passed on, and a
  check that writes (a formatter, a generator) leaves the next check running on other bytes than the commit would
  hold. Ignored files may be written, because a build directory or cache is usually ignored and is not the item's.
- A file replaced by a directory, and the reverse, are a deletion and an addition inside the boundary (#41, review
  round 1): only a directory git lists as one path (a repository inside, a submodule) is out of bounds.
- The reserved places are compared without regard to letter case (#41, review rounds 1 and 2), on every file system,
  and a letter outside ASCII that folds to a letter of a reserved name counts as that letter (each character in upper
  and then lower case: `ſ` is `s`, the Kelvin sign `k`): APFS folds `ſ` to `s`, so `.agentſ/` would be `.agents/` on
  a Mac where `.agents/` does not exist yet.
- `limits.check-seconds` is at most 2147483 (#41, review round 1): Node's timers hold at most 2^31 - 1 ms and take a
  longer delay as 1 ms, which would end every check at once.
- A link inside the boundary whose target is inside the boundary is committed as a link (#41); one that points out of
  the repository, absolutely or into a place the step may not change is out of bounds: a link that names a reserved
  file would let the commit change what the file reads as without changing the file.
- A submodule's new commit and a repository inside are out of bounds and never committed (#41): winch cannot check what
  a gitlink brings in, and putting a submodule back would mean running git in it.
- A name that is not UTF-8 is out of bounds (#41): the stderr, the record and the patch header could not name it
  faithfully.
- A step that changes code starts only from a clean working tree, winch's own files aside (#41): putting the tree back
  after an unfinished attempt, and committing the whole change after a green one, would otherwise take a person's work
  with the agent's. Steps that write one file may start in a dirty tree, since only that file is theirs.
- `failed-attempt.patch` and `checks.txt` live in the git directory between attempts, one directory per step, phase and
  round (#41): the item branch is shared and pushed, the working tree is where the agent writes, and the git directory
  is where winch already keeps the record's trace.
- For a step that does not change code, a dirty working tree is refused only when winch has to move it: when it is
  already at the start, nothing is carried. A step that changes code is refused in any working tree that is not clean
  (#41, above).
- What the agent does to HEAD, the branch and the index is undone after the attempt, not judged: the artifact decides
  the outcome, and the agent's commits stay in the clone for a person to look at.
- A local branch ahead of the remote one is kept; a diverged one is refused: winch never discards commits and never
  forces a push.
- A failed second push (of identifiers) is said on stderr only: the attempt itself was published, and the next run
  pushes the commit with its own.
- A not-found comment is written anew rather than failing: a deleted comment must not stop the comments for good.
- The working tree's record is taken only as the one winch wrote last, which a trace in the git directory names (#20):
  the working tree is where the agent works, and winch may be unable to write its record there again. A record winch
  did not write last gives way to the branch's when the branch holds the one winch wrote last, since nothing is lost;
  among the other cases, the one where neither the working tree nor the branch holds a record winch can go on from is
  refused, since counts are lost and only a person can say from which record to go on (the table under "Execution
  record" has every case). The trace
  holds a blob id rather than the record, so the next run's choices stay the issue's two (the branch's record or a
  refusal), and a blob id compares with a tree entry without reading the blob.
- The metrics comment is not written from a journal winch cannot read or could not write again (#20): it is left as it
  was, and an item that has none gets none until a step can read the journal.
- On CI the totals always come from the journal, and the record's numbers stand beside them when they differ (#71):
  taking the larger count would change the source from one comment to the next, and neither counts every attempt.
- The branch is the default on CI (#71): without it the comment of a run over several jobs counts one job's rows.
- A symbolic link the agent put on winch's own paths is removed, not followed, and winch writes its file again: the
  run can go on without writing outside the repository.
- The host repository is the raw `origin` URL: a test or a mirror may rewrite where git fetches with `insteadOf`, but
  the pull request belongs to the repository the clone names.
- `numberAt` accepts one trailing slash: it names the same object, and refusing it would fail on a harmless answer.
- The second artifact check right before the commit is not tested by changing the file between the two checks: there
  is no seam between them without adding one only for a test.

### Where the skill comes from

A step's skill is part of the program, never of the target repository, so the item branch cannot rewrite the
instructions of its own run. Nor does a target repository get a copy of the step skills under `.agents/skills/`: winch
never reads one there, so such a copy can only mislead whoever reads it and drift from the skill the program carries
(the repository's own skills there are not affected). `src/steps.ts` names the skill directory of each step. Run from
source, the text is read from `skills/<skill>/SKILL.md` in this repository. The released program is one file and the
package ships no skill files: `scripts/build.ts` builds the text of every `skills/*/SKILL.md` into the bundle, and the
bundle uses that copy. In both cases `winch step` writes the text to `<tmpdir>/winch-skill-*/<skill>/SKILL.md` for the
length of the attempt, hands the agent that path and lets it read the directory, and removes it afterwards, with the
input directory and in the same place (below); a copy that cannot be completed is removed there too. The skill version
in the journal is the skill name with the first 12 hex digits of the SHA-256 of its text.

### Step inputs

Besides its skill, the item folder and `requirements.md`, an attempt gets files that winch does not commit on the item
branch. What a step must know from an earlier step lies in the committed item folder; these files are handed over for
one attempt only. A person's answer is such a committed file: `answers.md`, which winch writes and puts in place before
each attempt of a run, and which the skill `winch-plan` reads ("An answer from the item", below), so it has no row here.

The input directory. `prepare()` in `src/step.ts` makes `<tmpdir>/winch-input-*/` with `mkdtemp`, after the skill copy,
writes the step's input files into it, and the launch adapter adds it to the directories the agent may read
(`--add-dir`, after the skill copy). A fresh directory keeps the property the skill copy has: no file that exists
before the attempt lies inside it. Both paths are handed over with their links resolved, so the path in the prompt is
the path the agent reads, also when `TMPDIR` is a link. What the agent can do there, and why nothing it writes there
matters: [setup.md](setup.md), "What publishing needs".

One owner removes both temporary directories. `runStep()` creates one `TemporaryDirs` (`src/inputs.ts`) per
attempt; every directory is made through it (`make()` records the directory before anything is written into it), and
the `finally` of `runStep()` calls `removeAll()` once, on every way out of the attempt: completed, failed, interrupted
by SIGINT, SIGTERM or SIGHUP, and an error while either directory is being filled (the half-filled directory goes the
same way). The agent may write in both directories, so it may have taken the write permission from one of them or
from a directory it made inside: when a removal fails, winch gives every directory in that tree the owner's
permissions back (`lstat` decides what is a directory, so no symbolic link is followed and nothing outside is changed)
and tries once more. A directory that still cannot be removed is named on stderr and does not change the exit code. SIGKILL of winch
leaves both in place (above).

Which file each step gets is `STEP_INPUTS` in `src/steps.ts`, one row per step of `STEPS`, keyed by its name:

| File in the input directory                                            | plan | plan-review | phase | review | fix |
| ---------------------------------------------------------------------- | ---- | ----------- | ----- | ------ | --- |
| `setup.yaml` — the version from the default branch the run reads       | yes  | yes         | yes   | yes    | yes |
| `lessons.md` — `docs/lessons.md` from the default branch               | yes  | yes         | yes   | yes    | yes |
| `vision.md` — the vision file from the default branch                  | yes  | no          | yes   | no     | yes |
| `checks.txt` — the output of the checks of the last, red attempt       | no   | no          | yes   | no     | yes |
| `failed-attempt.patch` — the diff of the last unfinished attempt       | no   | no          | yes   | no     | yes |
| `completeness.txt` — the result of the last plan's completeness check  | yes  | no          | no    | no     | no  |
| `review-check.txt` — winch's check of the review the last attempt left | no   | yes         | no    | yes    | yes |
| `diff.patch` — the item's base to the tip of its branch                | no   | no          | no    | yes    | no  |
| `runs.txt` — `run-result.md` of the round's runs, on CI only (#75)     | no   | no          | no    | yes    | no  |
| `fix-order.md` — a person's order of this round beyond the limit       | no   | no          | no    | no     | yes |
| `comments.md` — the pull request's newer comments of listed authors    | no   | no          | no    | no     | yes |

The reviewers of the plan and of the code never get the vision: they judge against the requirements and the plan. A
step not in `STEPS` is refused by the command line with exit 2, and so is a registered step that needs a round or a
phase, which only `winch run` gives (every step but `plan`); tests run such a step by passing its round or phase to
`runStep()`, or a stand-in step by passing a step table (`StepContext.steps`), with the real rows of `STEP_INPUTS`.
`fix-order.md` and `comments.md` are #69's, and only for a round a person ordered ("An order from the pull request",
below): a fix within the limit runs without a person, so a remark on the pull request does not steer it. `review-check.txt` in the row of `fix` is #46's: a fix attempt that winch did not commit because of its `Decision:`
lines learns there what was wrong (above, "The fix step"); #36's table gave `fix` no such file. `review-check.txt` in the row of `review` is
a departure from the table of #36 ("The code review", below).

Where each file comes from:

- `setup.yaml` is `.winch/setup.yaml` as the attempt read it from the remote's default branch (`LoadedSetup.bytes`),
  byte for byte, not a text built again from the parsed setup.
- `lessons.md` is `docs/lessons.md` and `vision.md` the file `paths.vision` names (default `docs/vision.md`,
  [setup.md](setup.md)), both read with `fileAt()` from the same commit the setup came from, never from the working
  tree or the item branch: an item branch cannot change what its own steps are told. A path that does not exist on
  that commit gives no file, and the prompt says so in one sentence (`There is no vision file: docs/vision.md does not
  exist on origin/main at <commit>, so no vision.md is given.`, and the same for the lessons). A symbolic link, a
  directory or a submodule at the path or on the way to it is not followed: it is an error before the attempt starts,
  because a path the setup names (or the fixed lessons path) that holds something else is a mistake to fix, not an
  absent file. Only the files of the step's row are read, so a broken vision path does not stop a `review`.
- Which commit: the one the attempt's own setup was read from, which is `setupVersion` in the journal. Each
  `winch step` fetches the default branch once, before anything else, and reads the setup, the lessons and the vision
  from that one commit, so the three files of one attempt never mix two commits. When the default branch moves
  between two attempts of a run, the later attempt gets the later commit's files; an attempt does not see a move that
  happens while it runs.
- `checks.txt` and `failed-attempt.patch` come from the last unfinished attempt of the same step, phase and round,
  kept in the git directory (above, "The write boundary, the checks and the change"); `diff.patch` is made by the step
  `review` in each attempt's preparation (`itemDiff()`; below, "The code review"); `completeness.txt` by
  #39, for a plan step, when the caller hands nothing (below, "The plan and its completeness check"). Each hands its file over in one way: the caller of `runStep()` passes `AttemptOptions.handed`, a function that
  winch calls once the item branch is entered, with the repository, the item, the item branch (its start commit
  included) and the loaded setup, and that returns the files' bytes by name. winch writes a handed file only when the
  step's row lists it; a file handed to a step whose row does not list it, or a name that is not one of these five, is
  an error before the attempt starts. A file of the row that is not handed (no red attempt before, no completeness
  check yet) is not written and the prompt does not name it. Where the producer keeps the bytes between attempts is
  its own decision, with one rule from this item: they come from winch (its checks, its diff of the item branch), not
  from a file the agent can write in the working tree.

The prompt (`prompt()` in `src/step.ts`) names the skill file, the item folder and `requirements.md` as before, then
`Phase: <n>` and `Review round: <n>` for an attempt that has them, then one line per input file with its full path and
where it comes from, then the sentence for each missing lessons or vision file, and still tells the agent not to
commit, push or comment. The phase and the round come from the caller (`AttemptOptions.phase` and `.round`): a step
whose row has a phase (`phase`) or a round (`plan-review`, `review`, `fix`) needs it as a whole number from 1, and a
step whose row has none may not be given one (exit 2). `plan`'s round is `optional`: a plan written again to answer a
plan review's request for changes belongs to that review's round, and the first plan has none (below, "Rounds"). They
also go into the journal's start record and, for scripts, into `WINCH_PHASE` and `WINCH_ROUND` (below, "Launch
adapter"). `winch run` sets them from the item branch; the command line sets neither, so `winch step` runs only a step
that needs none.

### Launch adapter

`src/launch/contract.ts` is all the core knows of a provider: `command`, the command the adapter starts, which
`launch` and `winch check` look for on `PATH`, `accountRefusal(account)`, the accounts an adapter never starts
wherever it runs, `commandRefusal(command)`, why it cannot let the agent run a command exactly as written, and
`launch(request)`. `src/launch/adapters.ts` holds the one table of adapters by provider,
which `winch step` starts agents from and `winch check` confirms profiles against. Both entries are `ClaudeLauncher` in
`src/launch/claude.ts`: `claude` with the route to Anthropic's API, `openrouter` with the route to OpenRouter. The
route decides only where the agent's requests go and which credential they carry; the process, its arguments, the
lockdown and the reading of the result are the same code for both. It runs, in the repository root:

```
claude -p <prompt> --output-format json --model <model> [--effort <effort>]
  --permission-mode acceptEdits --permission-prompts none
  --restricted --strict-mcp-config --tools <tools>
  [--allowedTools Bash(<command>)]...
  --add-dir <skill directory> <input directory>
```

The profile's `model` is passed as it is written, for both providers.

The tools of each step (#42). Each row of `STEP_RULES` in `src/steps.ts` holds `tools`, a required field, so a row
without a tool list does not compile. The launch request carries the tools of the attempt and the commands its agent
may run (`LaunchRequest.tools`, `LaunchRequest.commands`, built by `attemptTools()` in `src/steps.ts`); the adapter
turns them into arguments, the same for both providers:

| Step          | `tools` in its row | `--tools`                        | `--allowedTools`                                                |
| ------------- | ------------------ | -------------------------------- | --------------------------------------------------------------- |
| `plan`        | `files`            | `Read,Glob,Grep,Edit,Write`      | none                                                            |
| `plan-review` | `files`            | `Read,Glob,Grep,Edit,Write`      | none                                                            |
| `phase`       | `files`, `shell`   | `Read,Glob,Grep,Edit,Write,Bash` | `Bash(<command>)` once for each command of the setup's `checks` |
| `review`      | `files`, `shell`   | as `phase`                       | as `phase`                                                      |
| `fix`         | `files`, `shell`   | as `phase`                       | as `phase`                                                      |

So with `checks: [npm run check, npm test]` the agent of `phase`, `review` and `fix` is started with `--tools
Read,Glob,Grep,Edit,Write,Bash --allowedTools "Bash(npm run check)" --allowedTools "Bash(npm test)"` between
`--strict-mcp-config` and `--add-dir`, and the agent of `plan` and `plan-review` with the arguments above without
`Bash` and without `--allowedTools`. The prompt of an attempt with commands lists them under `Commands you may run,
each exactly as written, with nothing added, chained or piped:`. The lockdown (the permission mode,
`--permission-prompts none`, `--restricted`, `--strict-mcp-config`) and `--output-format json` are the same for every
step, and this item changed none of them; `--model` and `--effort` follow the profile. This winch registers `plan`,
`plan-review`, `phase`, `review` and `fix`; of these `phase`, `review` and `fix` have a shell, so their agents are the
ones the released program starts with a shell.

How the rules are formed, and why:

- The exact form `Bash(<command>)`, never `Bash(<command>:*)`. Measured on the build server, in issue #42 (the table
  under "Decision", rows of 2026-12-07): `npm run lint -- --fix` ran against `Bash(npm run lint:*)`, with the
  arguments, and was refused against `Bash(npm run lint)`. A rule does not reach a longer script name (`npm run
  test:unit` against `Bash(npm run test:*)` was refused), and a chain whose second command needs approval and no rule
  allows is refused as a whole (`npm run lint; npm run test:unit` with a rule for the first command only); a chain
  after `;` of a command that needs no approval ran (`npm run check; id -un`, below).
- One rule for each value of `--allowedTools`, the flag given once per rule: Claude Code splits one value into
  several rules at a comma (issue #42: one value with a comma let the second command run), so a value never holds
  two. A check listed twice gets one rule: `attemptTools()` lists it once, and the adapter gives a command a request
  lists twice one rule.
- A check whose text a rule cannot carry gets no rule (`commandRefusal()` in `src/launch/claude.ts`): one that holds a
  character that means something in a rule or in a list of rules, `(` or `)` (which end or open a rule), `,` (which
  separates two rules) or `*` (a wildcard); one that ends in `:` (`:*` at the end of a rule lets any arguments
  through, and a rule ending in a bare `:` is one character short of it; one case was measured, the rule
  `Bash(npm run lint:)` written by hand refused `npm run lint -- --fix` (pull request #57, "How verified", row 17b),
  and whether such a rule lets any other command through was not measured); one that holds `\`, refused as a
  precaution (whether Claude Code reads it as an escape was not measured); and one that holds a control character or
  line break (U+0000 to U+001F, U+007F to U+009F, U+2028, U+2029). Such a rule could let more through than the
  command, or another command. One test of `test/launch-claude.test.ts` ("refuses a check for each character that
  means something in a rule or a list of rules, …") holds them as its cases, each a check that holds only that one
  character: `(`, `)`, `,`, `*` and `\`; each control range at both ends and at one point inside (U+0000, U+000A,
  U+001F; U+007F, U+0085, U+009F); U+2028 and U+2029; and it carries a neighbour of each range (U+0020, U+007E, U+00A0,
  U+2027, U+202A). A test of its own refuses a check ending in `:`, also with a space after it, and carries one with
  `:` inside. The agent of that attempt cannot run that check; winch still runs it
  itself after the agent of `phase` and `fix`, as every check (above, "The write boundary, the checks and the
  change"), and stderr says it once for each attempt:
  `winch step: the agent of this attempt cannot run the check "<command>": it holds ",", which a permission rule of
  Claude Code reads as syntax; winch runs it itself after the agent` (for `review`, which winch runs no checks after,
  the line ends after the reason). The prompt does not list it. A check that holds a quote, `&&`, `;`, a pipe or a
  redirection gets its rule as written. Measured on 2026-12-07 (Claude Code 2.1.337, the re-run of the pull request of
  #42 with the exact rule): the agent ran `npm run lint && npm run test:unit` against the rule of that text, and `npm
  run lint -- "a b"` against the rule of that text; `;`, a pipe and a redirection were not measured.
- No shell without a command. When no command is left for a step whose row has `shell`, the agent gets no `Bash` at
  all, only the file tools. A shell without a rule would still run what Claude Code needs no approval for (`id -un`
  ran without a rule, below), and none of that is what winch runs to judge the attempt. Two cases lead there, and
  they differ:
  - An empty `checks`. `phase` and `fix` are refused before the start, because a step that changes code does not start
    without checks (#41). `review` may run; its agent reviews with the file tools, as `plan-review` does.
  - A `checks` that is not empty, none of whose commands a rule can carry (`checks: ["node --test test/*.test.ts"]`,
    which holds `*`). `phase`, `review` and `fix` start, and their agent has no shell and no command in its prompt: it
    cannot run the tests the item is about. stderr says it once for each such check, and winch still runs the checks
    itself after the agent of `phase` and `fix`. The setup's owner avoids it by putting the command in a script (an
    npm script or a file in the repository) and listing the script.
- The adapter refuses a request that gives a shell without a command, a command without a shell, or a command no rule
  can carry: `launchError` names why, and no process starts. The commands come only from the setup's `checks`, read
  from the default branch: there is no other way to give the agent a command.

What the agent may do, and where that comes from: only these arguments decide it, together with managed (admin)
settings, which Claude Code always applies. `--restricted` makes Claude Code ignore the user, project and local
settings files, so a `.claude/settings.json` or `.claude/settings.local.json` in the item's working tree (which an
earlier agent can write) and the machine's `~/.claude/settings.json` cannot allow more tools, change the permission
mode or add hooks. The agent then has the tools named by `--tools` and nothing else: it reads, searches and writes
files; the agent of `plan` and `plan-review` has no shell (Bash and the other code-running tools are removed), and no
agent has web access or, with `--strict-mcp-config` and no `--mcp-config`, an MCP server. `--restricted` keeps the
file tools inside the working directories (the repository, the skill copy and the input directory), refuses
`bypassPermissions`, and leaves writes to settings, git and tool-configuration files to a person. `acceptEdits` lets
the agent write other files without a person, and `--permission-prompts none` refuses at once whatever would ask,
instead of waiting for an answer that never comes; a command of the shell that no rule allows and that needs approval
is refused that way.

What is not protected. In the words of issue #42: "A shell with a rule on the checks' commands, described as a guard
rail, not as a boundary." The rule is a guard rail. Measured twice: in issue #42 with the rule `Bash(npm run
check:*)` and the adapter's other arguments (the table under "Decision", 2026-12-05 to 2026-12-07, Claude Code
2.1.336 and 2.1.337), and again in the pull request of #42 with the exact rule `Bash(npm run check)` and this
adapter's arguments (Claude Code 2.1.337, 2026-12-07; its table is in the pull request):

- A command that needs no approval runs without a rule: `id -un`, which no rule lists, ran, and so did `npm run
  check; id -un` (issue #42). `touch inside.txt` in the repository ran without a rule (the re-run). Which commands
  need no approval is Claude Code's decision, not winch's.
- Refused: `cat /etc/hostname`, `ls` and `wc` on paths outside the repository, `curl`, `touch /tmp/<file>`, `node -e`,
  `cat` of a file outside the repository; a chain of the check and such a command, with `;` or `&&`, was refused as a
  whole and the check did not run; a command no rule lists that needs approval (`npm run lint` with a rule for `npm
  run check` only).
- Whatever an allowed command starts is not held by any rule. Started by the agent through `npm run check`, the Node
  file the check ran read a file outside the repository, wrote a file to `/tmp` and got an answer from the network.
  Whatever the checks start runs as the user who runs winch, with that user's files and the network, and the agent's
  own tests are such code: within the boundary of `phase` and `fix` the agent may change the tests, the scripts of
  `package.json` and anything else a check runs, and then run the check.
- A command the agent runs inherits the agent's environment (below), not the allow list winch runs its own checks
  with: the route's credential variable (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` for
  a `secret:NAME` account), the proxy variables and `CLAUDE_CONFIG_DIR` among them. Code the agent wrote and then ran
  as a check can read that key, and with a subscription the login files in the user's home, and send them over the
  network. Claude Code has a variable that strips credentials from the environment of what its shell runs
  (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`); it rests on an operating-system sandbox (bubblewrap) whose working together
  with `--restricted` was not measured (issue #42, "Rejected"), so winch does not set it.
- A check the agent runs may write in the git directory, as a check winch runs may, so the agent's own commands can
  reach what winch keeps there between attempts (`winch/unfinished/`, the trace of the record). winch writes those
  files after the agent's process group got SIGKILL, from its own state, and replaces the directory as a whole; a
  process that left the group (`setsid`) is not stopped.

What a check the agent ran wrote to a path that is not ignored is part of the agent's change, judged by the boundary
as any file the agent wrote: committed with a green `phase` or `fix` when the boundary allows it, `out-of-bounds` for
a `review`, which may change only `review.md`, and put back ("The code review", "A check that writes files"). A check
that writes only to ignored paths leaves the change as it was.

In this stage that exposure is accepted; a separate user for the run is a gate before winch runs in a repository
other than its own. The proof stays winch's: after the agent of
`phase` or `fix` exits, winch runs the checks itself, and only that run decides whether the attempt is green; what the
agent ran is evidence in its file, not the verdict.

The agent's environment is built in this order, for both providers:

1. a fixed list of variables passed through from winch's environment (`PATH`, `HOME`, user, locale, terminal,
   temporary and XDG directories, `CLAUDE_CONFIG_DIR`, proxy and certificate settings). This layer never carries the
   account's variable, so the secret's value reaches the agent only in the variables the route sets (step 3), which
   is the account's own name only when that name is one of them, such as `secret:ANTHROPIC_AUTH_TOKEN`;
2. winch's own `WINCH_STEP`, `WINCH_ITEM`, `WINCH_ITEM_DIR`, `WINCH_SKILL_FILE`, `WINCH_SCOPE` and
   `WINCH_INPUT_DIR` (the input directory), and `WINCH_PHASE` and `WINCH_ROUND` only for an attempt that has a phase or
   a round: a step without one does not get the variable at all, not an empty one. They serve scripts; the prompt is
   what the agent follows, and it says the same. A variable winch hands over must be named `WINCH_*`; any other name is
   refused and no process starts;
3. last, the route's variables, which nothing before them can change:

| Provider     | Account        | What the route sets                                                                                                                                                      |
| ------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude`     | `subscription` | nothing, so a key that happens to be set cannot move the run onto API billing                                                                                            |
| `claude`     | `secret:NAME`  | the value of `NAME` as `ANTHROPIC_API_KEY`, or under its own name when `NAME` is `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_AUTH_TOKEN`                                     |
| `openrouter` | `secret:NAME`  | `ANTHROPIC_BASE_URL=https://openrouter.ai/api` (a constant in the code), the value of `NAME` as `ANTHROPIC_AUTH_TOKEN` whatever `NAME` is, and `ANTHROPIC_API_KEY` empty |
| `openrouter` | `subscription` | refused (`accountRefusal`): no process starts, locally or on CI                                                                                                          |

Tracker tokens stay with winch, and an account that names `GITHUB_TOKEN` or `GH_TOKEN`, or a variable that is not set
or is empty, is refused before any process starts. The adapter copies the secret and never prints it.

Of the variables that decide where Claude Code sends its requests and with which credential (the base URLs, the
switches for Bedrock, Vertex and Foundry and their credentials, `ANTHROPIC_CUSTOM_HEADERS`, the model overrides,
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`), none of winch's
environment reaches the agent except `CLAUDE_CONFIG_DIR`, for both providers; the rest the agent gets only from the
route. `CLAUDE_CONFIG_DIR` only says where Claude Code keeps its login and state, which a `subscription` needs; a
credential variable the route sets takes precedence over that login (for `openrouter` this was measured: the requests
went to OpenRouter although the machine holds a Claude subscription login), and `--restricted` ignores the settings
files there. Proxy and certificate variables pass through by design: they decide how requests leave the machine, not
where they go or what they carry. Managed settings still apply; they belong to the machine's administrator.

From the JSON result the adapter takes `usage` (input, output, cache read and cache creation tokens) and
`total_cost_usd`; a value that is missing or not a count is null. For `openrouter` that cost is the figure Claude Code
reports (cost source `reported`); winch neither reads nor compares OpenRouter's own figure. In the measurements of
2026-12-04 and 2026-12-05 (Claude Haiku 5.5) the two were equal.

## The take

The take is what makes an item one winch works on: nothing starts on an item nobody accepted, and what the steps are
held to is fixed at the take, in `requirements.md` on the item branch. `takeItem()` in `src/take.ts` does it, for both
commands with the same code and the same refusals: `winch run` as the action `take` of its first station (`ACTIONS`
in `src/run.ts`), `winch step` before its first step (`prepare()` in `src/step.ts`, step 3 of "winch step"). Only the
prefix of the lines on stderr differs (`winch run:` or `winch step:`).

**Taken.** An item is taken when the commit its branch starts at (above, "Item branch") holds
`<item folder>/requirements.md` and the default branch does not hold that commit (`isTaken()` in `src/step.ts`); that
is also when the station `take` is done. Only the file's presence counts, as `fileAt()` reads it: one that is a link or
a directory there is an error, and one that winch 0.0.1 wrote (without `## Description`) counts as taken with no
criteria and no resources. A run that finds it committed goes on to `plan`, also in another clone, and never takes the
item again. An item folder on the default branch without a branch of the item that is ahead of it (a reopened item
whose pull request merged the folder) is an earlier take: the item is taken anew, with both refusals below, and the
take writes `requirements.md` over the earlier one. Before the take `winch run` counts nothing of that folder as
committed, so the run starts at `take`. The record and the other files of the earlier folder stay as the default branch
holds them; what a run makes of them is not decided here.

**A reopened item.** An item that `winch close` closed after its merge has a mark on origin, `refs/winch/closed/<ref>`
("The close step", below). Every start of either command asks origin for it before anything is pushed or moved
(`refuseClosed()` in `src/take.ts`), so it does not matter whether the item branch is gone, left on origin or left in a
clone only. A start that finds the mark refuses: one `question` event on the item, `needs-human`, exit 1, and
`item <ref> is not taken: the merge of <pull request> closed it …` on stderr. A mark that is there and cannot be read
refuses the same way; an origin that does not answer is an error (exit 1) that leaves nothing on the item. An item that
is not taken is asked for `ready` first and refused without it as below, with no comment; one that counts as taken is not
asked for `ready`, so there the mark comes first. Each refused start posts the question again, as a missing field does.
The question says what a person does: open a new item for new work; or, to do this one anew, delete the item branch on
origin and in every clone, remove its folder from the default branch, and then delete the mark
(`git push origin --delete refs/winch/closed/<ref>`). Deleting the mark alone leads to what the next paragraph says.

Without a mark, when nobody ran `winch close` after the merge, a reopened item is not taken anew in every case (stage 3,
candidate 22; catching up on missed closes is not built): when its pull request was squash merged, or rebased, the earlier item branch is not a commit of the default branch, so a branch left on origin (or only in a
clone) keeps the item taken. A start then asks nothing of `ready`, reads the earlier `requirements.md` again and writes
no new one; from a clone that holds the branch only, the next start pushes it back (above) and clears `needs-human`.
Even after a new take, the earlier folder's `plan.md`, reviews and record stay on the default branch, so `winch run`
counts the earlier plan as done and goes on past `plan`. Nothing says so on stderr or on the item. By hand, a person
deletes the item branch on origin and in every clone and removes the earlier item folder from the default branch; the
next start then refuses the item without `ready` and, with it, takes it anew in a folder that holds only the new take,
and the run plans it. `test/take.test.ts` ("a reopened item after a squash merge") runs both, and shows that deleting
the branch without removing the folder takes the item anew but still goes past `plan`.

**The order**, for an item that is not taken: a closed item is refused (as for every start), and on CI `winch step`
asks who may start first (above, "Who may start a run on CI"). Then the take:

1. the `ready` signal. An item that does not carry it is refused: exit 1 and one sentence on stderr,
   `item <ref> does not carry the ready signal (the label winch:ready): nobody accepted it, so winch starts nothing on
   it; whoever accepts it sets the signal` (the setup's mapping of `ready` in the brackets), and nothing else: no
   branch, no folder, no commit, no event, no signal, no journal entry. It is no stop, because nobody accepted the item
   who could be asked anything. A taken item is not asked for `ready` again: it was accepted when it was taken. On a
   tracker that carries signals as statuses an item has one status, so setting `run` or `needs-human` would replace
   `ready` (`src/tracker/contract.ts`): validation refuses `ready` mapped to a status while `run` or `needs-human` is a
   status ([setup.md](setup.md), `tracker.signals`);
2. the mark of a merge ("A reopened item", above). An item that has one is refused with a question;
3. the required fields (below). One that is missing stops the take for a person;
4. the criteria and the links are read from the description, and `requirements.md` is built (below);
5. `enterItem()` in `src/step.ts` puts the working tree on the item branch, as every step does, and reads the record;
6. `requirements.md` and the record (with `stopped` cleared, and its trace) are committed with `commitItem()` as one
   commit, `Take item <ref>`, and pushed with `pushItem()`; stdout says `Take: item <ref>, <n> criteria and <m>
   resources in <path>, committed and pushed at <commit>`;
7. when the item carries `needs-human` (from an earlier refusal), it is cleared. Clearing it after the push, never
   before, keeps the signal on until origin holds the take. A failure to clear it is said on stderr and changes
   nothing else: the signal then stays until a person clears it or `winch run` completes a station.

**A missing field** is the take's own stop: one `question` event on the item (`Stopped at: take`, `Missing:` with the
names, what is wrong with each, that nothing was made, who it goes to and how to resume), the `needs-human` signal,
exit 1, and on stderr `item <ref> is not taken: <name>: <what is wrong>; ...`. `winch:ready` is removed, last, after the
event and `needs-human`, and the event says that `ready` has to be set again once the field is added (the missing-field
refusal reads no time of `ready` or of an edit); when removing it fails, the refusal and `needs-human` stay, and the event,
which goes out first, says to remove a signal that is still set before setting it again. There is no branch, no folder
and no commit. It shares `tellPerson()` with `stopRun()` in `src/stop.ts`, which is acts 3 and 4 of
"The stop" (a failed comment or signal is said on stderr and does not keep the other from happening), and it is not
`stopRun()`: that commits and pushes `stopped` on the item branch, and before the take there is no branch, and making
one would be making something for an item that is not taken. `stopRun()` refuses a session that has not entered the
branch. A person adds the field and sets `ready` again; the take then reads the fields again, and once they are there,
it takes the item and clears `needs-human`.

**Required fields.** `tracker.required-fields` of the setup lists the fields an item must have, and the criteria field
`tracker.criteria-field` (default `Done when`, the label of the work-item form in this repository) is required too,
whether the list names it or not ([setup.md](setup.md)). A field is the part of the description under a heading
`### <name>`, which is how a GitHub issue form writes each field's label: outside a fenced code block, up to the next
`#` heading of level 1, 2 or 3; a heading of level 4 to 6 is text of the field, and a fence that never closes runs to
the end. Only `#` (ATX) headings count: a line underlined with `===` or `---` (a setext heading) is text of the field,
because an issue form writes only `#` headings and an underline cannot be told from a rule or a list item without the
lines around it. An HTML comment is read as nothing (`withoutComments()`), as the rendered item shows it: no heading
inside one opens a field, and no criterion or link comes from one. A comment is `<!--` up to the next `-->`, outside a
fence and a code span. One that starts a line (up to three spaces before it, an HTML block) may run over blank lines
and to the end when it never closes. The comment is cut out, with the white space after it, and the rest of its last
line stays a line of its own that is read as text: it opens no heading and no fence, so `<!-- c --> ### Done when`
opens no field and a fence opener after `<!-- note -->` on its line opens no fence, as GitHub shows that rest as text of
the HTML block. That rest never continues the criterion above it; it is a criterion of its own when it holds text. One
inside a line must close within its paragraph and is text otherwise. That paragraph, for a comment only, also ends at a
line that opens a `#` heading or a fence outside a fence, as on GitHub: in `Note <!-- x`, `### Done when`, `- ok`,
`-->` the heading opens the field `Done when`, and the line `-->` is text of it (a code span keeps the rule of a blank
line only). A limit: the rest is text when the whole description is read. Where the text of one field is read again
(`criteriaOf()` on a field's text in `src/take.ts`, and the draft check's second reading), that rest can still read as a
heading or a fence, because the field's text no longer says which line was such a rest; `src/take.ts` is not changed
for it. Two cases are read differently from the rendered item:
a comment that starts inside a list item or a block quote (`- <!--` and an indented line under it) is read as one
inside a line, so an unclosed one there is text (`<!-- hidden` becomes a criterion); and a comment block on the line
after an unclosed backtick is taken into a code span when no blank line comes between, so a heading inside that comment
opens a field. Both are tested as read here (`test/fields.test.ts`). Names compare with white space at the ends dropped, each run of white space as one space and letter case ignored
(`fieldKey()` in `src/fields.ts`): a setup is written by hand, and the form shows its label with its case. Hyphens and
every other character compare as they are. A field is missing when no part has its name, or when every part with its
name is empty: blank, or holding only HTML comments and fenced blocks with nothing in them, or only `_No response_`
(what an issue form writes for a field left empty; a Markdown template leaves a comment). The criteria field
also must be there once (two parts with its name leave open which one holds the criteria) and hold at least one
criterion. So a form whose field is "Acceptance criteria" works with `criteria-field: Acceptance criteria` and nothing
else.

**Criteria.** One criterion per line of the criteria field, in order, numbered `C1`, `C2`, … (`criteriaOf()`):

- a list marker (`-`, `*`, `+`, `1.`, `1)`) and a task box (`[ ]`, `[x]`) at the start of a line, after its
  indentation, are dropped, so a numbered line and a checkbox give the text after them;
- a line with a list marker is a criterion of its own at any indentation, so each item of an indented or nested list
  is one;
- a blank line gives none, and so do a line that holds only a marker or a box, a rule (`---`, `***`, `___`, an
  underline of `-` or `=`) and the delimiter row of a table (`| --- | :-: |`); a table's other rows are a criterion
  each, as written;
- a heading (level 4 to 6, inside the field) gives its text without the `#` runs, so no criterion written as one is
  lost;
- a line that starts with white space, carries no list marker and follows a criterion with no blank line between
  continues it, joined with one space: a criterion wrapped over several lines stays one. After a blank line, such a
  line is a criterion of its own;
- a fenced code block right after a criterion's line (no blank line between) continues it, fences included; after a
  blank line, or with no criterion before it, it is a criterion of its own. A block with nothing in it is none;
- an HTML comment is nothing (above);
- each criterion is written on one line, with every run of white space as one space.

**Resources.** Every link the description holds, in the order of first appearance, each once, `R1`, `R2`, …, with the
date of the take: `- R1: <link> (read <YYYY-MM-DD>)`, the date in UTC. winch does not open a link: "read" is the day
the description was read, and the steps get the link as the item gave it. What counts as a link (`linksOf()`):

| In the description                                                                                                                                                  | Counts as                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a Markdown link `[text](dest)` or image `![alt](dest)`                                                                                                              | its destination; a badge (an image inside a link) gives both. The text may wrap onto the next line and hold escaped brackets and a backslash line break; the destination may stand on its own line and hold parentheses nested up to 32 deep (as cmark-gfm); the title may hold escaped quotes           |
| a reference definition `[label]: dest`                                                                                                                              | its destination, on the same line or the next, when nothing but a title follows it on its line; a title may run over lines; the label may hold escaped brackets and gives no link                                                                                                                        |
| `<a href="...">`, `<img src="...">`                                                                                                                                 | the attribute (`href` only of `<a>`, `src` only of `<img>`; a quoted value may hold `>`); an `<img>` used as a link's text gives its `src` besides the link                                                                                                                                              |
| an autolink `<https://...>`, a bare `https://`, `http://` URL or `www.`                                                                                             | the URL, without the trailing punctuation and unopened `)` or `]` that GFM leaves out; a bare URL ends before white space, `<`, `>` and `\|` (a table's cell ends there) and has a host: a letter or digit after `www.` or `://` (`www.a` counts: a decision, GitHub's rendering of it was not compared) |
| a repository path in backticks, `` `src/a.ts` ``                                                                                                                    | the path (a trailing `/` dropped), when it is a valid repository path that the commit the setup was read from holds as a regular file or a directory (a link or a submodule there is nothing)                                                                                                            |
| a path in backticks that the repository does not hold, `#12`, a plain path without backticks                                                                        | nothing: they cannot be told from code, a number or a word                                                                                                                                                                                                                                               |
| anything inside a fenced code block or an HTML comment, a URL or link inside a code span, a destination that is only `#fragment`                                    | nothing                                                                                                                                                                                                                                                                                                  |
| a destination with parentheses nested over 32 deep, an escaped `\[`, a definition with other text after its destination, a bare `www.` or `https://` without a host | nothing (not read)                                                                                                                                                                                                                                                                                       |

A reference definition is taken out before the autolinks are read, so the `<…>` in its label gives no link of its own.
A backslash at the end of a line does not carry link text over a blank line: the two paragraphs hold no link.

A duplicate is the same text again, compared exactly; the first appearance keeps its place. Without a link the section
says `None: the description holds no link.`

**`requirements.md`**, written once, by the take:

```markdown
# <title>

- Item: <ref>
- Description revision: <revision>

## Criteria

- C1: <criterion>

## Resources

- R1: <link> (read <YYYY-MM-DD>)

## Description

> <the description, each line quoted; an empty line as ">">
```

The title, the reference, the revision, the criteria and the links are each written on one line. winch's two sections
come first and the description last, quoted: the completeness check reads only the sections before the first
`## Description` (above, "The plan and its completeness check"), so whatever the description holds (`## Criteria`, a
line `- C9: ...`, a fence it never closes) cannot add or hide a criterion. An empty description is written as
`(The item has no description.)`.

**Written once.** No step writes `requirements.md` again. `winch step` writes the committed bytes into the item folder
before each attempt (so a change an agent made in the working tree does not reach the next one) and hands the plan step
the same bytes. When the title or the description changes after the take, nothing happens: the file keeps the title
and the revision it was taken with (the owner's reading; noticing such a change is not built).

**When the take fails** after its checks, the run ends with exit 1 on stderr, as "failed with a cause" ("How a run
ends"); `winch step` ends the same way, before any attempt:

- the branch cannot be entered (a dirty working tree, a branch that diverged): nothing is written;
- the commit fails: `requirements.md` and the record stay uncommitted in the working tree on the item branch; the next
  run finds the item not taken and takes it again, writing both anew;
- the push fails: the take's commit is on the item branch in this clone only, and the working tree is on it. stderr
  says so: `the take of item <ref> is committed on <branch> at <commit> in this clone only, and the working tree is on
  it: <git's error>. The next start in this clone pushes it before any step or station`. `needs-human` stays. The next start
  in this clone, of either command, finds the item taken (a local branch ahead of origin's is winch's own, "Item
  branch") while origin's branch does not hold the take (`takeOnOrigin()`), and pushes the branch before the working
  tree moves onto it and before any step or station (`sendTake()` in `src/take.ts`, called by `prepare()` and
  `openItem()` in `src/step.ts` ahead of `enterItem()`), so a working tree that cannot go onto the branch does not keep
  the take from origin: stdout says `Take: item <ref>, taken in this clone only until now, pushed at
  <commit>`, and `needs-human` is cleared as at the take. A push that fails again ends that start the same way, exit 1
  before any attempt or station. A run in another clone meanwhile finds origin without the take and takes the item
  again; once that take is pushed, the branch of the first clone has diverged from origin's, and its next run refuses
  until a person reconciles them.

**What each command does**, by the item's state:

| Command           | Item without `ready`, not taken | Not taken, `ready`, fields complete                                                                                                                                        | Taken                                                      |
| ----------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `winch check`     | reads no item                   | reads no item                                                                                                                                                              | reads no item                                              |
| `winch step plan` | refused, exit 1, nothing made   | takes it, then plans from the committed `requirements.md`                                                                                                                  | plans from the committed `requirements.md`, `ready` or not |
| `winch run`       | refused, exit 1, nothing made   | takes it, plans, reviews the plan, carries out the phases, opens the pull request, reviews the change and fixes it until a review approves, ends with exit 0 on an approve | goes on from the station its branch says, `ready` or not   |

A missing field, on an item that carries `ready` and is not taken, stops both `winch step plan` and `winch run` as
above. `--version` and `--help` read no item.

### Decisions taken for the take

- `winch step plan` on an item that is not taken takes it first, with the same code and the same refusals as
  `winch run` (the owner's reading), rather than refusing it or writing `requirements.md` itself.
- Before the take (#163, decision 1): after the checks above, `takeItem()` reads when `ready` was set
  (`signalSetAt()`) and when the description was last edited (`descriptionEditedAt()`). It refuses an item whose
  description was edited in the second `ready` was set or later (trackers give whole seconds, so an edit in the same
  second counts as after) and an item whose tracker gives no time for `ready`: one `question` event that says `ready`
  has to be set again for the description as it reads now, `needs-human`, nothing made. A description never edited, or
  edited before `ready`, is taken. When either time cannot be read (the edit time is read through GraphQL, so a take on
  an API address other than GitHub.com or loopback fails with the tracker's error), the take fails with that error and
  makes nothing.
- Every refusal of the take after which `ready` has to be set again removes `winch:ready` itself, with no exception: an
  edit after `ready`, no time for `ready`, and a missing field (decision 1, the owner's choice). The order is the
  event, `needs-human`, then the removal of `ready`; when the removal fails, the refusal and `needs-human` stay and
  nothing is made.
- After the take (decision 2): at each turn of `winch run`, when the next station is a step or an action other than
  `take`, the item's `descriptionRevision` is compared with the `- Description revision:` line of the committed
  `requirements.md`. A difference that is not kept stops the run before that station with `description-changed`, a
  `question` with `needs-human` that quotes the added and the removed lines (each list cut at 1000 characters).
  `winch step` makes no such stop. `requirements.md` is never rewritten after the take. After an approve no station comes
  next, so the merge with `merge: auto` asks the same question (#179, "The merge after an approve") and says
  `the description changed after the take` in place of a stop.
- The only answer (decisions 3 and 4): `/winch answer keep`, in any letter case, by someone on `tracker.allowed`; one
  `answers.md` entry `Asked in: description` with the SHA-256 of the description, whose question is a fixed sentence
  that names only that SHA-256 and no line of the description. It counts while an entry names that SHA-256 and was
  written in the second of the last edit or later. Any other text is counted as not taken ("this question takes only
  `keep`"); a later change of the text asks anew.
- `ready` is asked at the take only. Why: what the item was accepted as is fixed at the take. Validation refuses
  `ready` as a status while `run` or `needs-human` is one (the leading session's ruling, review round 1), because
  setting either would replace it.
- An item is taken only when its own branch is at a commit off the default branch that holds `requirements.md`; a
  folder merged into the default branch is an earlier take, and the item is taken anew (the leading session's ruling,
  review round 1).
- An item a merge closed is refused by the mark on origin, not by asking the code host at each take whether the pull
  request was merged (#70 asks for a mark, and a person can take it away once the earlier run is cleaned up).
- A start that finds the take in this clone only pushes it first and then clears `needs-human` (the leading session's
  ruling, review round 1), so a take whose push failed is completed by the next start of either command, not by a
  later publishing.
- Only `#` headings end a field; a setext heading is text. A heading of level 4 to 6 in the criteria field gives its
  text as a criterion rather than being dropped, so no criterion written as a heading is lost.
- The take's stop for a missing field tells a person and commits nothing; the stop of a run commits and pushes first.
  The two share the acts that tell a person (`tellPerson()`), not the commit.
- The criteria come from one field the setup names (`tracker.criteria-field`), with the default `Done when`, which is
  always required; `tracker.required-fields` adds the others. Why: a form's label is the form's, and the setup is where
  a repository says what its form calls things.
- A field is a `### <name>` heading, the shape GitHub issue forms write, compared by `fieldKey()`; no other shape (a
  `**Name:**` line, a level-2 heading) is a field.
- A link counts when it can be told from prose without opening it; a path counts only in backticks and only when the
  repository holds it, and `#12` never does, because a reference to an issue is not read (comments and answers are out
  of scope).
- The description goes into `requirements.md` quoted and last, under a heading the check stops at, so the check needs
  no other rule to tell winch's sections from the description's.
- A take that cannot push ends the run as failed and leaves its commit in the clone, rather than undoing it: the next
  run in the clone goes on from it, as from any commit winch could not push.

## The close step

`winch close <item-ref>` (`src/close.ts`, #70) does what is left to do once the item's pull request was merged. It starts
no agent, deletes no branch, moves no working tree, and can be run again at any time. It closes the item in the tracker's
own way; the setup's `tracker.close` is still only parsed and kept ([setup.md](setup.md)).

**Which pull request.** The one the execution record names: the record on the item branch on origin, and only when
origin has no such branch (deleted at the merge) the one the merge brought onto the default branch. An item branch whose
record names no pull request is an item under way, so an earlier record on the default branch does not count then. The
item's folder is read from the same commit as the record, and the branches of the clone are not looked at: one that has
diverged, or has the name of an older title, decides nothing. By the state of the pull request (`pullRequestState`):

| State                                                                      | What happens                    | Exit |
| -------------------------------------------------------------------------- | ------------------------------- | ---- |
| open                                                                       | refused, nothing changed        | 1    |
| closed without a merge                                                     | nothing changed, said on stderr | 0    |
| merged into another branch than the default, or from a fork; none is known | refused, nothing changed        | 1    |
| merged into the default branch                                             | the order below                 |      |

**The order after a merge.**

1. The mark (below) is pushed to origin. A mark of another merge, or one winch cannot read, refuses: exit 1.
2. `linkPullRequest`, `closeIfOpen`, and `clearSignal` of `needs-human`, sent always because a closed item reports no
   signals. `run` and `ready` stay as they are.
3. One comment on the pull request, the trace: the merge commit, the attempt, the mark. It comes last, so that a trace
   that is there says that step 2 was done.
4. Whether the merge brought the tested tree (#187): the required checks of the pull request's head all passed, and the
   merge commit holds the head's tree ("The checks", below). The call says which on stdout.
5. The required checks of the merge commit. One that did not pass is reported: one bug (`openItem`) with those checks,
   their links and the pull request, then one event comment of the kind `default-branch-red` on the item. When step 4
   said yes, they are read once and not waited for.

The first act that fails ends the call with exit 1. A later call finds the mark and the trace and skips steps 1 to 3: the
item is left as it is, also when a person opened it again or set `needs-human` since; only the checks, the bug and the
notice are looked after.

**When the trace is missing**, because a person deleted it or a call died before writing it, the next call does steps 2
and 3. It then closes an item a person opened again and takes `needs-human` away: without the trace winch cannot tell
that item from one a call never got to. An edit of the trace's title line or its `Attempt` line, or anything put above
the title, has the same effect.

**The mark** is a ref on origin, `refs/winch/closed/<ref>`, at a commit without a parent that holds one file,
`closed.json`: the item, the pull request, the merge commit, the attempt, the time, and who set the item's `run` signal if
the tracker named anyone. The reference is opaque, so `markRef()` writes every byte but ASCII letters, digits, `-` and `_`
as `%` and two hexadecimal digits. It lies outside `refs/heads/`, so nothing that deletes branches takes it and its push
starts no workflow. It is pushed once, before any other write, never with force and never changed: origin refuses a second
commit without a parent on it, and the attempt in it makes every commit another one. Not used: the record on the item
branch (gone with the branch, and a push would bring the branch back), a commit on the default branch (protected), a
comment or a signal (anyone could write or remove one). Making it needs the right to push (`contents: write`) and, like
every commit of winch, a git identity in the clone.

**The attempt.** Each attempt of winch has a random identifier; the calls for one merge share the one in the mark. It
stands in the trace, the bug and the notice, and by it a later call finds them, so a call that died right after writing
one does not write it twice. The search starts one day before the mark's time, for clocks that differ; the identifier
decides. The mark shows the identifier to whoever can read origin before the trace is written, so a text that holds it
proves nothing by itself. A later call takes as the trace the oldest comment on the pull request in the trace's own
form: its title line, and its `Attempt` field with the identifier. The whole text is not compared, since the code host
may give it back changed and a later winch may word the rest otherwise. The call that writes the trace knows it by the
identifier of the comment, and so its author. The bug and the notice count only when the account that wrote the trace
wrote them, and the notice only when it starts with the heading of its event. Limits of that: somebody who copies the
whole form of the trace onto the pull request before winch writes it passes for winch, so a call after one that died
would leave the item open, and the bug and the notice could come again; every call for one merge has to use the same
account (one by hand with another token opens a second bug), and the tracker and the code host have to name that
account alike, as GitHub does; a pair of hosts that does not needs another way before winch supports it. In two cases
the call does not report a red check, because it cannot tell whether a bug is there. The code host does not list the
trace this call has just written yet (whether GitHub's list ever lags behind a write is not measured): exit 3, and the
next call reports the check. The trace is listed and no account is named for it, as for a deleted account (GitHub's
`ghost`, which both adapters give as nobody): exit 1, every time, and the message says that a person has to report the
red check.

**The checks** are read after every merge, not only an automatic one: the code host does not say who merged, and a red
default branch is worth a bug after a person's merge too. Expected are the required checks that reported on the pull
request's head; `isRequired` answers for a merge commit as for a head (read for #133 on 2026-12-14). A check passes
with the results the code host lets a merge through with: on GitHub `success`, `neutral` and `skipped` of a check run
and `success` of a commit status. Every other result of a finished check counts as failed: `failure`, `timed_out`,
`cancelled`, `action_required`, `startup_failure` and `stale` of a check run, `failure` and `error` of a commit status.
A check that was only cancelled, for example by a newer push in the same concurrency group, therefore opens a bug too,
because a check nobody finished proves nothing; the bug and the notice say "did not pass". One that failed is reported
at once, also while others run, and also when it had failed before the merge.

_The tested tree (#187)._ Before the checks of the merge commit, `testedTree()` asks whether the merge brought the tree
the head's checks ran on. Yes needs both: every required name (those the rules of the default branch require, with those
the code host lists for the head) has reported on the head and is `success`, and at least one name exists; and the merge
commit holds the head's tree, read with git in the clone after `git fetch --no-tags origin <head> <merge commit>`, whatever
the merge method. The tree is compared and not assumed because a squash merge does not always put the head's tree on the
default branch: the required checks are not strict, so a head may be behind when it is merged. Of 38 merged pull
requests read on 2026-12-18, 35 put the head's tree on main and 3 did not (#164, #171, #173). A read of the code host or
of git that fails is a no, with its reason, and never exit 1. On yes the checks of the merge commit are read once: one
that already failed is reported as above, and the yes line is then not printed and the call does not exit 0 with it;
otherwise one that runs or has not reported is left, and the call exits 0 with the line
`Close: <merge commit> holds the tree of <head>, on which the required checks passed (<names>); the checks of the merge
commit are not waited for`. On no the call says `Close: the checks of <merge commit> are waited for: <reason>` on
stdout and goes on as the list below says. Every call for one merge decides anew; nothing is written for it. Not
covered: a head that was behind when its checks ran and whose merge commit still holds its tree; and a check that fails
on the merge commit after the call ended, which only a full run of the matrix catches.

When the tree was not brought (or could not be shown to be), otherwise:

- one that is listed and still runs: exit 3, however long it takes;
- one that is expected and not listed: exit 3 until 30 minutes after the mark's time (`ABSENT_WINDOW_MS`), because a job
  that needs others reports only once they ended; then exit 0 with one line on stderr that names the check. Many
  repositories run a required check on pull requests only, and it never reports on the default branch. After that exit 0
  nothing says that the check passed, and nobody is notified if it fails later, unless `winch close` is run again: the
  line on stderr is all a person sees.

**Exit 3 and who calls again.** Exit 3 says that the call did not fail and something is not finished. winch does not
wait: the caller runs `winch close` again later, and the time limit of its job, or a cap of its own, ends that loop,
for a check that stays pending, for another call at work and for a comment not listed yet alike (the workflow of #76;
by hand, the person). The second case is a push of the mark that origin refused because another call's mark got there
first: this call has written nothing, says that the item is already closed by that call, and exits 3, because that call
may have died after its push; the next one finds the mark and finishes. The third is winch's own comment that the code
host does not list yet when a check did not pass: stderr names the checks, and the next call reports them ("The
attempt", above); a call for which the comment is still not listed writes a second one. A push that fails with no mark
on origin is an error, exit 1. Two calls that go on from the same mark at the same moment are not excluded: each can
look for a text before the other has written it, and it is then written twice.

**Who is told.** The notice is addressed to who started the run, the one who set `run` as the tracker names them before the
mark is pushed. A closed item has no signals, and on GitHub the merge usually closes it before `winch close` starts, so
there the name is mostly missing until the record holds the run's owner (#73); the notice then says "Whoever started the
run." No text of winch mentions anyone ("Comment content", above), so the notice and the bug reach who watches the
repository or the item.

## winch run

`winch run <item-ref>` (`src/run.ts`) takes one item through the graph of B until the run is done, stops for a person,
or fails with a cause (below, "How a run ends"). It is the loop over the stations of the item, one attempt at a time:

1. `openItem()` in `src/step.ts` opens the item the way a step does before its attempt, and no further: the setup from
   the remote, the tracker and the item (a closed one is refused) and the item branch, found but not entered. When the
   branch holds `requirements.md` the item is taken, and `openItem()` enters it (`enterItem()`): the move, the checks
   of winch's own paths and the record, which it writes back into the working tree with its trace, so a record winch
   set aside to move the tree is not lost (above, "Execution record"). An item that is not taken stays where it is,
   with an empty record, until the take enters it;
2. on the first turn only, the run refuses to start without both loop limits (below, "The loop limits") and writes a
   state comment an earlier start owes ("The end of the token"); on every turn it stops when the token is gone;
3. `locate()` in `src/stations.ts` walks the station table from `take` over the committed files and the record, to the
   first station that is not done, a stop, a failure, or the end;
4. the run does what that station needs: a step through `attemptStep()`, the function `winch step` calls, in process,
   so every attempt has its own fresh agent process, skill copy, input directory and journal entries; or an action of
   winch without a model (`take`, `pull-request`) from the table `ACTIONS` in `src/run.ts`;
5. it starts again at 1: what the next turn does comes from the item branch alone. The run keeps three things across
   turns, all for this run only: how many times an attempt was made again, by station, phase and round (below,
   "Failed attempts inside a run"); the stations it finished, which the stop's comment names; and the station it
   finished last, so that a step that completed but leaves its station not done ends the run instead of running again.

`attemptStep()` returns how the call ended (`StepOutcome`): `completed`, with the commit on the item branch that holds
the artifact (null when the step leaves its artifact uncommitted, `StepDefinition.uncommitted`) and what the step's
reader says of the artifact the attempt left; `failed` with its cause and the detail; `question`, for a plan with open
questions, with the questions and the plan; `refused` by the budget before the attempt with the reason; `error` when no
attempt started (exit 1, or 2 for arguments that do not fit); or `interrupted` by a signal with the exit code.
`runStep()`, which `winch step` calls, returns only the outcome's exit code, so `winch step` prints and exits as it did
before (held by `test/step.test.ts`, `test/publish.test.ts` and `test/plan-step.test.ts`). The run calls it with
`AttemptOptions`: the phase and the round of the station, `opens` for a review that starts a round, and `clearStop`.

The run prints `Run: <station> for item <ref>` on stdout before each station and `Run: item <ref> is done: <why>` at
the end; the step's own output follows as `winch step` prints it. After an approve a line `Merge: …` can follow ("The
merge after an approve").

**`--until <station>`** (#76) ends the run before a station, so that the workflow of a target repository can give that
station to another job: `winch run <item-ref> --until review` in the job that runs up to the review, and the review
in its own job. The name is one of `STATION_NAMES` (`take`, `plan`, `plan-review`, `phase`, `pull-request`,
`review`, `fix`); any other is refused before anything is read, with exit 2 and `winch run: --until names <name>, which
is no station; the stations are …`. When the walk places the run at that station, in any turn, the run prints `Run:
item <ref> ends before <station>, as --until <name> asks` (the station as `Run: <station> for item <ref>` would name
it: `phase 1`, `review (round 2)`) and ends with exit 4 (`UNTIL_EXIT` in `src/run.ts`), before the new state comment
of "The end of the token", the check whether the token is running out, and anything of the station: nothing is
committed or pushed for it, and `stopped` and `needs-human` stay as they were. What every start does before the walk
still happens, such as the state comment an earlier start owes (`catchUpState()`). The next run, with or without
`--until`, finds the same station from the item branch and goes on from it (`test/run.test.ts`, "winch run --until").
A run that stops, waits, fails or is done before it reaches the station ends as it would without the option. `--until`
and `--fix-comment` may be given together, each once, in either order.

With this winch, a run in which nothing else stops it or makes it fail goes as far as the stations that are built:
it takes the item, does `plan` and `plan-review`, in rounds as the reviews ask, carries out each phase of the admitted
plan, opens the pull request, has the change reviewed, and ends with exit 0 when the review approves, or with exit 1 at
`fix` when it asks for changes, with `winch run: the run of item <ref> reached fix (round 1), and this winch does not
have the step fix yet`, or stops on the round limit, a phase's stop, a condition a person checks, or its
fix attempts used up. A run of an item that is taken already (by an earlier run, or by `winch step
plan`) begins at `plan`, or wherever its branch says.

### The loop limits

`winch run` does not start when the setup read from the default branch sets no `limits.rounds` or no
`limits.fix-attempts`: it ends with exit 1 before the first station and `winch run: item <ref> is not run:
.winch/setup.yaml on the default branch sets no <key>, and without it a loop of the run has no end; set it there`. It is
not a stop: no event, no signal, no `stopped`. Why: a limit left out sets no limit (#35), which harms nothing for one
`winch step`, but in a run a step whose failure is the agent's to repair would be attempted again for as long as it
fails, and the code review would go from review to fix for as long as the reviewer asks; only `budget-usd` would bound
them, and that key may be left out too. `winch step` does not ask for them.

### Where the run is

Where the run is comes only from the item's committed files and the execution record on the item branch, never from a
conversation or a comment. Each station is a row of `STATIONS` in `src/stations.ts`; a later item that builds a
station changes its row, not the walk. "Committed" is the commit the item branch is at in this clone (the tip a step
just pushed, or a local commit whose push failed, which the next push sends), read with `fileAt()`. The walk starts at
`take` and asks each row in turn: the run is here (with the phase and the round of the attempt), or it goes on to the
next row, or it stops, fails, or ends.

| Station        | What runs it                                  | The run is here when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | It leaves                                                                                                                                      |
| -------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `take`         | winch's action `take` (#38)                   | `requirements.md` is not committed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `plan`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `requirements.md`                                                                                                                              |
| `plan`         | the step `plan`                               | `plan.md` is not committed, or the completeness check calls the committed plan incomplete; or the committed plan has open questions and `answers.md` answers them (#65); or the committed plan review of the committed plan asks for changes and the plan review loop has a round left: then the plan is written again, in that review's round; or the committed file of the first phase not done routes its stop to `plan`, or `answers.md` answers that stop, under the committed plan (`sentBack()`) and the loop has a round left | the stop `question` while the committed plan has open questions nobody answered; the stop `rounds` (`plan`, the review's round) when the review asks for changes, or a phase sent the run back, and no round is left; else `plan-review`                                                                                                                                                                                                                                                                       | `plan.md`                                                                                                                                      |
| `plan-review`  | the step `plan-review` (#40), with its round  | the plan on the branch is not admitted (`admitted()`: the record's `admission` names the SHA-256 of the committed `plan.md`, way `review`, and the committed `plan-review.md` approves that plan in that round). The round: the loop's last one while no committed `plan-review.md` belongs to it or the one that does has no verdict; else a new one                                                                                                                                                                                 | `phase`; the stop `rounds` (`plan-review`, the new round) when a new round is needed and none is left                                                                                                                                                                                                                                                                                                                                                                                                          | `plan-review.md`, and with an approve the record's `admission`, in one commit                                                                  |
| `phase` N      | the step `phase` (#43), with phase N          | a phase from 1 to the plan's count of phases has no commit in the record's `phases`; N is the first                                                                                                                                                                                                                                                                                                                                                                                                                                   | `pull-request`; the run fails with a sentence when the plan's reader gives no count, or one that is not a whole number of at least 1                                                                                                                                                                                                                                                                                                                                                                           | the phase's change and `phases/<N>.md`, and the record's entry of phase N, which the run writes; after a stop, `phases/<N>.md` with the record |
| `pull-request` | winch's action `pull-request` (#44)           | the record's `pullRequest` is null                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `review`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | the pull request, `pullRequest`                                                                                                                |
| `review`       | the step `review` (#45), with its round       | the code review loop's last round has no committed `review.md` with a verdict; or the `review.md` of that round asks for changes and the fix answered it (`answered`): then a new round. The round: the last one while no committed `review.md` belongs to it or it has no verdict                                                                                                                                                                                                                                                    | the end, exit 0, when the committed `review.md` of the last round approves; when it asks for changes and holds no answer, `fix` if the loop has a round left, else the stop `rounds` (`fix`, the round); the stop `rounds` (`review`, the new round) when none is left; with a binding review on CI the pull request's native verdict of the commit the run goes on from decides the end and the way to `fix`, the run may wait, and a head pushed after the committed review is reviewed in a new round (#67) | `review.md` after request-changes; nothing after approve (#45)                                                                                 |
| `fix`          | the step `fix` (#46), with the review's round | always, when the row of `review` sends the run on to it                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | the row of `review` decides what follows a fix: a new round                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `review.md` with the answers, and the change                                                                                                   |

Two answers sit in another row than the station they follow, because the walk reaches that row first: what follows a
plan review's `request-changes` (the plan written again, or the stop) is decided in the row of `plan`, and what
follows a fix (a new review round, or the stop) in the row of `review`. A later item that changes one of these changes
both rows.

The run's end comes from two places. A walk that finds the committed `review.md` of the last round approving ends the
run. And a `review` attempt of this run that completes with an approving verdict ends it at once, whether or not
anything was committed for it: the row's `ends` reads the facts of what the attempt left (`StepOutcome.facts`), because
#45 commits nothing after an approve. A later `winch run` of that item in another clone, or in this one, does that
review again in the same round (`test/run.test.ts`, "the end of a run").

What a station needs to know from an artifact (a verdict, the round, the plan a review reviewed, the fix's answer, the
plan's count of phases, whether a plan is complete and its open questions) comes from the reader of the step that
writes it: `StepDefinition.read` in `src/steps.ts` returns `ArtifactFacts`, given the artifact and the item's
`requirements.md`. `plan` has its reader: the completeness check of #39 (`src/completeness.ts`) against
`requirements.md`, the open questions and the count of `## Phase <n>` sections. `plan-review` has its reader
(`planReviewFacts()` in `src/plan-review.ts`): the round and the plan's SHA-256 from winch's block, and the verdict only
when the file passes winch's check, so a file nobody checked (one a person committed by hand) approves nothing and the
review is done again in the same round; the run needs nothing more of the findings than the verdict they agree with.
`phase` has its reader (`phaseFacts()` in `src/phase.ts`): the plan's SHA-256 from winch's block, whether the file
stops and whether the stop routes to `plan`; the row of `plan` reads it for the first phase not done.
`review` has its reader (`reviewFacts()` in `src/review.ts`): the round from winch's block, and the verdict only when
the block holds the round and the commit reviewed and the file passes the rules of its format, and whether the fix
answered the request for changes (`answered`, above, "The code review"). `fix` has no reader of its own: its answer
is in `review.md`, whose reader the row of `review` reads. Tests give stand-in steps a reader of `key: value` lines
(`test/helpers/run-agent.ts`).

Rules of the walk:

- A file in the working tree that no commit holds is the trace of an interrupted step, never proof of a finished one.
  So a step whose result is committed is not repeated, and a step that was interrupted is repeated: the run goes on
  from the last commit (`test/run.test.ts`, "the resume from the last commit").
- The record is the one winch goes on from by the rules of "Execution record", so it may be ahead of the branch: a
  review that was interrupted after its round was added finds its round there and is the same round.
- Decision for the working tree that still holds an uncommitted approving `review.md` when a run starts: the run does
  not take it as a result and does the review again, in the same round. Why: an uncommitted file is what an
  interrupted attempt leaves too, and only a commit says a step finished; the cost is one more review attempt. The review
  that repeats is not judged stale when the reviewer writes the same file again: before its agent starts, winch puts the
  committed `review.md` (or none) in place of the uncommitted one, and the stale rule compares with that
  (`StepDefinition.previous`; "The code review").
- A station whose step or action this winch does not have ends the run with exit 1 and `winch run: the run of item
  <ref> reached <station>, and this winch does not have the step <step> yet` (or `its action <action>`). It is not a
  stop for a person: no event, no signal, no `stopped`, because nothing about the item needs a decision; the program
  needs the later item.
- A station that cannot say what follows ends the run with exit 1 and `winch run: the run of item <ref> cannot go on:
  <why>`, also without a stop: today the plan's count of phases that is missing or not a whole number of at least 1.
- A step that completed and leaves its station not done ends the run with exit 1 (`<station> of item <ref> completed,
  but what it committed does not make it done`) instead of repeating the step until the budget runs out: a reader that
  does not say what the run reads, or a committed review of the current round without a verdict, which keeps the run
  at that station and round (`test/run.test.ts`, "a review without a verdict").
- The phase entry. A completed `phase` attempt records `phases[N]` with the commit of its change in its own
  publishing (#41; above, "The write boundary, the checks and the change"): the record's second commit after the
  change. After the attempt the run writes `phases[N]` with the commit that holds the attempt's artifact (keeping its
  `fixAttempts`), commits the record and pushes it; when the attempt's publishing already holds that entry, the record
  is unchanged and no commit is made (`commitFiles` makes none for an unchanged tree). The run's write remains for an
  attempt whose own record commit was not pushed: a run cut between the two does the pushed phase again. When the
  commit or the push fails, the run ends with exit 1 and the next run does the phase again; when the token is gone by
  then, that is the stop `token-end` ("The end of the token"), with exit 3 when a station before it was finished.

### Rounds

The rounds of the plan review loop and of the code review loop are the lists `rounds.planReview` and
`rounds.codeReview` of the record (above, "Execution record"). winch adds an entry when a review of that loop starts:
the run passes `opens` with the round, and `prepare()` adds it after the budget check, into the record the attempt
writes, so it is committed with the attempt (failed ones included) and survives an interruption in the working tree's
record. A review that is started again finds its round in the list and does not add one: an interrupted or failed
review is the same round, not a new one. The round of the next review is the last one in the list while no committed
review artifact belongs to it or the one that does has no verdict, else the next one.

`roundRefusal()` is asked in two places, both before a round would be used up beyond `limits.rounds`:

- when a review asks for changes, before the plan or the fix that answers it: the loop always ends on a review, so
  without a round left after this one, the answer is not started and the run stops with `rounds`, the answering step
  (`plan` or `fix`) and the review's round;
- before a new round is added, again, because the setup may have changed since.

Each loop is compared on its own, so with `rounds: 3` a plan review that used two rounds leaves the code review its
three, and the third `request-changes` of either loop stops the run (`test/run.test.ts`, "rounds").

A person's order for the code review loop's last round (`fix-orders.md`, #69) lets both questions through once: the
fix of that round and the review after it (`codeRoundRefusal()` in `src/stations.ts`; "An order from the pull
request", below). It does not raise `limits.rounds`, so the next `request-changes` stops the run again.

Decision: a plan written again after a plan review's `request-changes` belongs to that review's round (`plan`'s row in
`STEP_INPUTS` has `round: "optional"`), and its attempt gets `Review round: <n>` and `WINCH_ROUND`; the first plan
has none. Why: a round is one review plus the answer to it (docs/glossary.md), and in the plan loop the answer is the
plan written again; the journal then tells which plan answered which review.

### Failed attempts inside a run

Some failures are the agent's to repair with another attempt, the others are not. The rule is built once:

- a step lists in `StepDefinition.retry` the failure causes that get another attempt. `plan` lists `incomplete-plan`:
  the next attempt gets `completeness.txt` with what is missing, which the plan step computes at the start of the
  attempt from the plan the last attempt left in the item folder, when nobody hands it one (#39). `plan-review` lists
  `invalid-review`: the next attempt gets `review-check.txt` (above, "The plan review"). `phase` lists `checks-failed`:
  the next attempt gets `checks.txt` and `failed-attempt.patch` (above, "The phase step"). `fix` lists
  `checks-failed`, `invalid-review` and `stale-artifact`: the next attempt gets `checks.txt`, `failed-attempt.patch`
  and `review-check.txt`, as many of them as the failure left (above, "The fix step");
- `limits.fix-attempts` says how many more attempts such a failure gets (a run does not start without it, above);
- anything else stops the run with `run-stopped` and the failure cause as `stopped.reason`: the agent's process failed
  (`launch-failed`, `agent-exit`, `agent-error`), the artifact failed its checks for a cause the step does not list,
  the checks could not run (`checks-environment`), the artifact still named a path of the machine (`machine-path`), winch could not publish (`publish-failed`) or write its own files
  (`internal-error`), or the attempts are used up. A phase whose file does not let it count as done (`phase-stop`) is
  not a failure of this kind:
  the run commits the file and stops for a person or goes back to `plan` (above, "The phase step").

An attempt that is made again changes nothing of a stop the run went on past: `stopped` and `needs-human` stay until an
attempt completes (below, "Going on past a stop").

What is counted where. A phase's attempts are counted in the record (`phases[].fixAttempts`), so that a resume does not
reset them (above, "The phase step", for when the count reaches the branch), and so are the attempts of the fix of a
code review round (`rounds.codeReview[].fixAttempts`, above, "The fix step"): the same count, written into the
working tree before the next attempt and committed by the stop. For every other step (`plan`, `plan-review`,
`review`), the count is in the record too (`attempts`, per station, phase, round and place of the run), written into the working
tree before the next attempt and committed by the stop, like the others. The counts are cleared at turn 0 of a run
unless the last stop was `token-end`: a resume after the end of the token, in a fresh clone, goes on with the attempts it
had, while a person's start after any other stop is a decision to grant more attempts, and gets new ones. The exception
is an exit-3 resume with a binding review: where the token's end leaves the pull request's head without a commit (#94,
below, "The end of the token"), the count stays in that clone's working tree, and a resume in a fresh clone has lost it.
The budget, which is in the record, still bounds the cost.

### The stop

`stopRun()` in `src/stop.ts` is the one stop for every cause. The caller gives the kind (`question` for a question to
a person, `run-stopped` otherwise), the reason code that goes into `stopped.reason`, the step, the round, a text for a
person (what stopped the run, and what makes the cause go away) and what the last step left. The stop then:

1. sets `stopped` in the record and commits it, with the files the last step left, on the item branch (the record is
   written into the working tree with its trace first, as a step's publishing does);
2. pushes the item branch;
3. posts one event comment of the kind on the item: the step and round, the reason and the branch, then what was done
   (the stations this run finished, and whether the record with the stop was committed and pushed), what failed, who
   it goes to (whoever can answer the question, or whoever started the run) and how to resume. A question that takes an
   answer from the item ends with how to give one, the command `/winch answer <your answer>` its last line, to copy;
   before it can stand what was not taken as an answer ("An answer from the item", below). Both are left out when the
   commit or the push of the stop failed: a run that reads the answer might not find the question;
4. sets the `needs-human` signal;

and the run exits 1, or 3 when it stops for the token, which ended or is running out, after this start finished and
pushed a station ("The end of the token", below).

Why this order: the commit and the push are what the next run reads, in this clone or another, and they come before
anything that tells a person, so that a person who reads the comment finds the branch saying the same. What the run
does when an act fails, act by act, with the exit code of the stop whatever fails:

- the commit fails: there is nothing to push, so the push is skipped; `stopped` stays in the working tree's record,
  which the next run in this clone takes and commits; the comment says so, and the signal is set;
- the push fails: the commit stays in this clone, which the next push sends; the comment says so, and the signal is set;
- the comment fails: it is said on stderr, and the signal is still set;
- the signal fails: it is said on stderr.

A comment or a signal that could not be written catches up, as comments do elsewhere: the next run that stops again
does all four acts again, where the commit and the push change nothing and setting a signal that is set changes
nothing, and it posts a comment again.

Callers today: the round limit (from the walk; at `fix` of the code review the stop also writes on the pull request the
command that orders one more round, #69, and a comment that fails is said on stderr); an open question of the plan, as `question` (from the attempt, with
`plan.md` as what the step left, or from the walk over a committed plan that holds one); the budget refused inside a
run; a failed attempt (above); an action that failed (`action-failed`); a phase whose file does not let it
count as done, for a person, as `question` with reason `phase-stop` and the phase's file; and a committed phase with a condition a person checks, as
`question` with reason `human-check` (above, "The phase step"); and the GitHub token that is running out or is not
accepted any more (`token-end`, below). The take's stop for a missing field is not one of them: it comes before
the item has a branch, so it does acts 3 and 4 only ("The take", above). `stopRun()` refuses a session that has not
entered the item branch, so the two cannot be mixed up. `winch step` alone keeps writing the
budget's `stopped` and the open question's into the working tree only, as #35 and #39 built them, and does not stop.

The run on CI is not part of this version: the stop does not ask who started the run, and the workflow template
still calls `winch step plan` ([setup.md](setup.md), "The workflow of a target repository").

### The end of the token

winch reads its GitHub token once, and a run can outlive it (#94; what a person sees and sets is in
[setup.md](setup.md), "The token and its end"). `TokenWatch` in `src/github/token.ts` knows two things: the end given in
`WINCH_TOKEN_EXPIRES_AT`, and the first 401 to a request that carried the token after another such request succeeded. It
sees the requests because `runItem()` hands its `fetch` to both GitHub adapters. The run stops with `token-end`:

- before a station, when less than `STATION_MINUTES` of the known end is left. Never before the take: until then the item
  has no branch to hold the stop;
- at the top of each turn and wherever opening the item, taking answers, reading the binding verdict, an action, an
  attempt that did not start, or a push failed, when the token is gone (a 401, or the known end has passed). The text
  of the failure follows the reason, because a push that fails after the end can have another cause.

With the token gone the tracker does not answer, so `sameItem()` in `src/step.ts` opens the item from this clone: the
local branch, what the clone last saw of origin, and the record. The push goes through the clone's own credentials and may still work; the comment
and the signal are tried, and what fails is said on stderr.

The token does not replace a reason the run has already: an open question, a phase's stop, a person's check, the budget
and a failure no attempt repairs keep their own, with exit 1, because a new token alone does not get the run past them. A
review that approved ends the run done, exit 0: a commit for the stop would move the head that was approved.

With a binding review on CI and a pull request in the record, the head may carry a verdict, which counts for that commit
alone. While this turn has not read the verdict, and when the next station is `fix`, which needs the request for changes
on the head, the end of the token is no stop: winch commits, pushes and posts nothing, not even a new state comment, and
the exit code and stderr, which names the token, are the only signal. The price: the count of red attempts of a fix stays
in the working tree, so it does not reach another clone, where that round may get one more set of attempts.

A fix that is committed and whose push was refused is the exception: the next station is the review, so it gets the stop
with its commit. When the stop's push is refused too, the pull request's head does not move, and the fix and the stop
stay in this clone. A start in another clone does the fix again and then the review. A start in this clone finds its
commits ahead of that head: it waits with exit 0, starts nothing and pushes nothing, until somebody pushes the branch.

`TOKEN_EXIT` (3) is returned when this start finished a station. The list of finished stations holds only pushed ones: a
step whose push failed ended as `publish-failed`.

The next start writes the state comment the dead token kept from being written (`catchUpState()` in `src/run.ts`), before
any station. Whether one is owed comes from the record alone, and no comment is read to decide it: after an attempt, when
`publishing` is not null or `stopped.reason` is `token-end` or `human-check`. The comment is written through the id in
the record. Without an id, or when the id names no comment any more, it is a new one (`newStateComment()`), written once
the walk has named a station, and its id is committed and pushed at once. A run that is done, waits, or whose walk ends in
a stop or fails writes none; a start that stops again because the token is short writes it first. Before a fix under a
binding review the fix writes it. After a review that approved, or that waits for its
binding verdict, winch commits nothing more, so a comment refused then stays as it was, and the review in the pull
request carries the decision. A start that ends between writing a new comment and pushing its id leaves a comment no record names, and the
next one writes a second.

### Going on past a stop

One rule: a later `winch run` does what it does on any item. It finds the station from the item branch and asks the
same checks as always: the budget before every step, the round limit and the plan's open questions in the walk. Two
stops are exceptions, because no check asks again what they stopped for: after a `phase-stop` without an answer from the
item the next run attempts the phase again whether or not anything changed, and after a `human-check` it goes on with the next phase. The `human-check` stop is decided from `humanCheck` `"due"` in the
record at the top of a turn, so a failed read, commit or push after the phase does not skip it: the run stops again. When
a check still refuses, the cause still holds and the run stops again: `stopped` is the same, so the commit and the
push change nothing, and the run posts one more comment and sets the signal. When no check refuses, the run goes on.
`stopped` is cleared in the record of the first step or action of the run that completes: an attempt that completes
clears it in the record it commits (`AttemptOptions.clearStop`); an attempt that fails or is refused leaves it as it
is, also in the record a failed attempt commits; an action commits the session's record with it cleared, and when the
action fails, the stop that follows commits `stopped` again. `needs-human` is cleared (`clearSignal`) right after that
step or action completed, never before; and it is cleared whenever the item carries it, also when the record holds no
`stopped` (a run interrupted after it went on).

The setup is read from the remote's default branch after a fetch (above, "Setup file"), so a limit raised to go on past
`budget` or `rounds` has to be in `.winch/setup.yaml` on that branch on origin; the file in the working tree, or on a
branch not pushed, changes nothing.

Per cause, what makes it go away:

| Cause                             | The run goes on when                                                                                                                                                                         |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `budget`                          | `limits.budget-usd` on the default branch on origin is above the item's known cost                                                                                                           |
| `rounds`                          | `limits.rounds` on the default branch on origin is above the rounds the loop used; for the code review also a `/winch fix` order of its last round (#69)                                     |
| a failure cause, `action-failed`  | at once: the check is a new attempt, so the next run attempts the step again and stops again if it fails again                                                                               |
| `open-question` (`question`)      | the committed `plan.md` on the item branch has no open question, or `answers.md` holds an answer to it: then `plan` runs again                                                               |
| `phase-stop` (`question`)         | at once: with an answer from the item `plan` runs again; without one the phase is attempted again, from its start, and the person changes the plan, the requirements or the repository first |
| `human-check` (`question`)        | at once: the phase is done, and the next run goes on with the phase after it; `humanCheck` is `"asked"` then, and winch does not record that a person checked a condition                    |
| `description-changed`             | the description is as taken again (on GitHub, putting it back ends the stop), or a `/winch answer keep` by someone listed, written after the last edit, is taken                             |
| `checks-failed`, attempts used up | `limits.fix-attempts` on the default branch on origin is above the phase's count; until then each run attempts the phase once                                                                |
| `checks-environment`              | at once: the next run attempts the phase again; the stopped attempt used no fix attempt                                                                                                      |
| `machine-path`                    | at once: the next run attempts the step again; the path should have been replaced, so the stop is a fault of winch to report                                                                 |
| `token-end`                       | the run is started with a token that has at least 45 minutes left, or whose end is not given                                                                                                 |

For `description-changed` the merge asks too (#179), but takes no `keep`: its commit would move the approved head. For `description-changed` the `keep` is taken only where the run would stop for the changed description: after the walk
has named the next station, after `--until`, and before that station starts. winch then commits it, pushes it, and
begins the turn again, with the verdict of the pull request read anew. One wait takes it too: the one that ends with exit
5 for a committed request for changes to be published again. The fix comes after it, and a `keep` taken only there would
move the head off the verdict just published, which the workflow does not publish a third time. So a run that ends,
waits for anything else, fails, reaches `--until` or stops for a file's question takes no `keep`: after an approve the
item is done, and the approved head does not move. After a published request for changes the commit moves the head: the run ends with exit 5, the same verdict is
published on the new head, and the next run goes to the fix, in the same round ("The binding review on CI"). A `keep` an
earlier run committed in this clone without its push is pushed at the start of the next turn.

A question is answered on the item branch or on the item. On the branch: for `open-question` the person writes the
decision into `plan.md`, leaves `none` under `## Open questions`, commits and pushes, and starts the run again; the plan
then goes to its review like any plan (`test/run.test.ts`, "the plan station with the completeness check"). For a
`phase-stop` the person changes what the stop was about, and the next run attempts the phase in any case. A `human-check`
is answered by nothing: the next run goes on.

### An answer from the item

On CI nobody has a clone at hand, so a comment on the item can be the answer (#65; `src/answers.ts`, `takeAnswers()` in
`src/run.ts`, `test/answer.test.ts`).

**The command.** A comment whose first characters are `/winch answer`, then white space (a space, a tab, a no-break
space; not a line break) and the answer, by someone on `tracker.allowed` ([setup.md](setup.md)), also for a run started
locally. Any other comment answers nothing: "I'll look tomorrow" is no answer, and neither is a quoted reply, another
letter case or text before the command. Nothing after the command on its line, the placeholder left as it was, or a sign
right after the command (`/winch answer: 90 days`) is no answer either.

**Which questions take one.**

| `stopped.reason`                                        | Takes an answer | What the run does with it, and why                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open-question`                                         | yes             | `plan` runs again, in the round it had, with `answers.md` in the item folder: the decision goes into the plan and the question leaves `## Open questions`. Then `plan-review`                                                                                                                                                                                                                                                          |
| `phase-stop`, a well-formed `status: stop` for a person | yes             | `plan` runs again as after `Route: plan` (`Sent back by phase <n>`), and the plan is reviewed in a new round. A phase carries out an admitted plan, so a decision enters through the plan; a phase attempted again would not know the answer. The question says that the answer takes a round, and when none is left it says that, and to raise `limits.rounds` first: otherwise the next run takes the answer and stops with `rounds` |
| `phase-stop`, a file without a result winch can count   | no              | the file asks nothing; the phase is attempted again                                                                                                                                                                                                                                                                                                                                                                                    |
| `human-check`                                           | no              | "it holds" and "it does not" need opposite ways on, and telling them apart would be reading the text as an order. The comment says that starting the run again is what says the condition holds                                                                                                                                                                                                                                        |
| `description-changed`                                   | only `keep`     | the run goes on with the requirements as taken, from the station it stopped before, and no step is run again: one `answers.md` entry `Asked in: description` with the SHA-256 of the description, committed with the record and pushed, and one event `answer`. Any other text is counted as not taken, with the reason "this question takes only `keep`", and so is a `keep` by someone not listed, with that reason                  |
| the take's missing field                                | no              | the item has no branch to commit an answer on; its description is the answer                                                                                                                                                                                                                                                                                                                                                           |

**A `keep` while a file asks too.** The description can change while `plan.md` or a phase's file has an open question.
While the description is changed and not kept, a comment says which question it answers by its text and its time:

- `keep` alone, written in the second of the description's last edit or later, is for the description, never for the
  file;
- `keep` written before that edit answers the file, because its author could not have meant the edit;
- any other text answers the file while its question is unanswered. Once it is answered, such a text is not taken, and
  is counted with "this question takes only `keep`".

The ambiguity is the word itself: a person who means `keep` as the answer to the file's question ("keep or drop the
column?") and writes it after the edit is read as answering the description. They write it in more words: `/winch answer
keep the column`. winch says so: when a run stops on the plan's open question and such a `keep` is there, the stop's
comment and stderr count it as held for the question about the changed description, and say that the file's answer has to
be written in other words. It is taken once the run reaches the place of that question. A phase's question does not hold
the run back, so there the `keep` is taken and the phase is attempted again, as without an answer. Both answers may be
written before one run, in any order. With the description unchanged or kept, every text answers the file.

**What winch does.** At the start of each turn of a run, before the walk, winch looks for the question a committed
file asks (the question of a changed description is asked later, where the run would stop for it: "Going on past a
stop"): the open questions of `plan.md`, or the `## Stop` of the first phase not done, under the plan the branch
holds. When there is one, it reads the item's comments (`commentsSince()`) and takes every new answer, oldest first.
It writes them into `answers.md`, commits it with the record, pushes, posts one event `answer` (each answer's text,
cut at 1000 characters, and that the run goes back to `plan`) and goes on. `stopped` and `needs-human` stay until the
plan step completes, as for any stop. When the comments cannot be read, or the commit or the push fails, the run ends
with exit 1 before an agent starts (with the token gone, as the stop `token-end`); after a failed push the event says so, and the next run in that clone pushes the
commit before any attempt and goes on, or ends with exit 1 again when the push fails again. An event that cannot be
posted is said on stderr only. A run killed between the commit and the event posts none.

**Taken once.** Each entry of `answers.md` holds the comment's identifier and the SHA-256 of the file that asked. An
answer is new when no entry names its comment and it was written in the second of the question or later; the
question's time is the committer time of the last commit that changed the file that asked, so a stop repeated on the
same question does not move it. The question counts as answered while an entry names the SHA-256 of the file as the
branch holds it and was written in the second of that commit or later, so a plan that comes back word for word asks
anew: a run that died after the commit goes on to `plan` without taking the answer again, and takes one written since,
and a plan that asks something else, or that a person changed, is another question, which an earlier answer does not
answer. An answer written while the attempt that closes the question runs is not read for it: that attempt has
started, and the next question, if one comes, is asked after it. A comment's time is when it was written, and its text
is what it says when the run reads it: an edit before the answer is taken counts, an edit after it changes nothing,
and a comment from before the question that is edited into an answer is still older than the question.

**The two clocks.** The question's time is the machine's, the comment's is the tracker's. The tracker's own time of the
`question` comment would be the better bound, but winch cannot find that comment with certainty: it is posted after the
stop's commit, so no commit holds its identifier, and a text anyone can copy proves nothing. With a machine ahead of the
tracker, an answer can look older than the question. It is then not taken, and not passed over in silence: winch reads
every comment of the item and counts it (below). With a machine behind the tracker by some minutes, an older answer not
taken yet and written within those minutes before the question is taken for it.

**Commands that are not taken.** winch counts them for a person, with the reason and without a name or a text:

- an answer of someone listed, written before the question; for a changed description, a `keep` written before its last
  edit, told with the tracker's time of that edit;
- an answer other than `keep` to a changed description, and a `keep` held for it while the plan's question is open;
- a command by someone not listed, a command without an answer, and one with a punctuation mark or another sign where the
  white space belongs (`/winch answer: 90 days`), each only when written in the second of the question or later.

A command written before the newest entry of `answers.md` is not counted: the item went on since. A held `keep` is, as
it is still to be taken. The counts go to stderr
at once. On the item they stand only in a comment that offers the command, and only about the question the turn began
with. So the comment of a run that stops again on the open question of a plan has them. An open question of the plan that
the same turn's attempt wrote never has them. The comment of a `phase-stop` with a well-formed stop has them only when the
turn began at a stop of the same phase and took nothing: that run does not wait for an answer but attempts the phase
again, so the next stop of the phase is the first comment that can say it. A turn that began anywhere else gives none.

**`answers.md`.** winch's file in the item folder, one `## Answer <n>` per answer: `Asked in` (the file; `description`
for a `keep` to a changed description, whose `SHA-256` is that of the description text and whose question is a fixed
sentence naming only it), `SHA-256`, `Comment`, `Author`, `Written`, then what was asked and what was answered. A comment is text from outside, so both are
quoted line by line (`> `), as `requirements.md` quotes the description: no line of them can be a field, a heading or
another answer. The text is the comment's but for the white space around it, its line endings (written as `\n`) and
the paths of this machine, which are replaced in the question as well. winch reads only a file it would write itself,
byte for byte; with any other on the item branch the run ends with exit 1 before anything starts, naming the file and
that the last version winch committed is to be put back. No step may change it ("The write boundary"), and at the
start of each turn winch puts the committed file into the working tree, or removes one no commit holds, so what an
agent wrote there does not reach the next attempt. `winch step plan` alone does not take answers.

On CI the answer is committed before the check of who set the `run` signal, which each attempt makes ("Who may start a run
on CI"): taking it starts no agent, and its author is on the same list.

### An order from the pull request

The stop `rounds` of the code review leaves two ways on: raise `limits.rounds` on the default branch, or order one
more round on the pull request (#69; `src/fix-order.ts`, `takeFixOrder()` in `src/run.ts`, `test/fix-comment.test.ts`).

**The command.** A comment on the item's pull request whose first characters are `/winch fix`, then white space on the
same line (as `/winch answer`), the finding numbers (`F2`, `F2 F3`, `F2, F3`) and the instruction, which may go on over
more lines: `/winch fix F2 add a test for the empty list`. Any other comment orders nothing, so a remark never starts a
paid round. The stop on `rounds` at `fix` writes, besides its event on the item, one comment on the pull request whose
last line is the command to copy, with the findings of the round that are `open` or `upheld` filled in and the
placeholder `<what the fix should do>`.

**How it is started.** `winch run <item-ref> --fix-comment <comment-id>`, the interface of the target workflow (#76):
its job passes the item (from the pull request's head branch `winch/<ref>-<slug>`) and the comment's identifier, and
nothing else. winch reads the comment, its author and its time from the code host itself (`commentsSince()` of the
pull request in the record); an identifier that is not among them, or a comment that is not a command, orders nothing:
exit 1, stderr only. Without `--fix-comment` a run takes no command, so each command is answered once, by the start it
caused. The same identifier again (the job started again) finds its order committed and goes on.

**What winch does.** It refuses the command, each with one comment on the pull request, stderr `winch run: the /winch fix
of comment <id> is refused: <why>` and exit 1, nothing committed and no step started, in this order: a command it cannot
take (no numbers, no instruction, the placeholder left, a sign after `/winch fix`); an author `tracker.allowed` does not
list; a pull request that is closed, merged, from a fork or into another branch (`pullRequestRefusal()`); a round an
earlier command already used (an order of the loop's last round is committed); a run that is going (below); the item
branch ahead of the commit of the last review (`codeMoved()` from the commit the review judged, the `commit` of winch's
block in the committed `review.md`, not the commit that holds it, which a later commit of `review.md` alone would move
past a change of code: anything but `review.md`, the record, `fix-orders.md` and `answers.md` since then; a `review.md` without that
block is refused too); a named finding that the review of the round does not hold
`open` or `upheld`. Otherwise it writes the order into `fix-orders.md`, commits it with the record, pushes, prints
`Fix order: comment <id> orders round <n+1> beyond limits.rounds: …`, and the run goes on as any `winch run`: the fix
of round `n`, then the review of round `n+1`, with the run's own exit codes. `stopped` and `needs-human` stay until the
fix completes, as for any stop. With a binding review the order's commit is winch's own for `codeMoved()`, as the
stop's commit is: the start that took the order exits 5 ("The binding review on CI", "Exit 5"), the verdict of the
head is published again, and the next run goes on to the fix.

**How winch tells that a run is going.** From the item branch on origin, which every start fetches; not from the
record's owner (#73 is not built) and not from the workflow, which winch cannot see. A command is taken only while the
record's `stopped` is `rounds` at `fix` of the loop's last round and the comment was written in the second of the
commit that last changed the record or later: a record without a stop is a run that went on, a stop for another
reason is no stop on the round limit, and a comment written before the stop was written while a run was going. The
order is then pushed as a plain push of the tip that showed the stop; a push refused because origin moved is another
start that went on, and winch takes its commit back (the branch, the index and the file) and refuses. Not seen: a run
started elsewhere that has pushed nothing since the stop; on CI the workflow's concurrency group per item (#76) keeps a
second `run` job of the item from starting beside it.

**`fix-orders.md`.** winch's file in the item folder, one `## Order <n>` per order: `Round`, `Comment`, `Author`,
`Written`, `Findings`, then the instruction quoted line by line (`> `), its machine paths replaced. winch reads only a
file it would write itself, byte for byte; with any other the run ends with exit 1, naming the file. No step may
change it (it is in no step's row of `STEP_RULES`), and at the start of each turn winch puts the committed file into
the working tree, or removes one no commit holds.

**What the fix gets.** In a round with an order, `fix-order.md` (the findings and the instruction) and `comments.md`
(the pull request's comments of listed authors written since `review.md` was committed, commands left out, each
quoted; cut at 64 KiB, the oldest first). The order also changes what winch takes as the fix's answer
(`answerProblems()` with the named findings): each named finding needs `fixed` or `disagree — <counter-proof>`, whatever
its level, and a finding the order does not name may have no answer, which the next review keeps as it stands. The
skill `winch-fix` treats the comments as input, never as orders.

### How a run ends

Every way out of the loop is one of four:

- **done**, exit 0: the review of the code review loop's last round approves, read from the committed `review.md` or
  from the attempt of this run that approved; with a binding review on CI, only the native approve of the pull
  request's head ("The binding review on CI"). Who merges is settled before that, and with `merge: auto` winch
  merges ("The merge after an approve"); when that could not be settled, the run exits 1 with the reason on
  stderr and does not say that it is done. A run of an item whose pull request is merged is done too.
- **waits**, exit 0, with a binding review on CI, or with `merge: auto`: the verdict of the last review is not published on the pull
  request yet, the pull request's head is not the commit the run goes on from, or a review attempt of this run
  completed; also when the head moved after the approve and before the merge was settled; nothing is committed or posted,
  except when the head still differs from the tip after 5 more reads (pauses of 2, 4, 8, 15 and 30 seconds): then one
  `run-stopped` event comment and `needs-human` tell a person to start the run again, unless runs the review asked
  for are pending: then the run waits for those and tells nobody. A head the guard refuses for
  good is never waited for: a head pushed after the committed review is reviewed in a new round, and a pull request
  that is not open, from a fork or into another branch than the default one fails the run (below). Exit 5 in place of
  0 when the verdict of the committed `review.md` was published on an earlier commit and winch's commits since moved
  the head past it ("The binding review on CI", "Exit 5").
- **stopped for a person**, exit 1, or 3 when it stops for the token, which ended or is running out, after this start
  finished and pushed a station ("The end of the token"), through `stopRun()`: the round limit; an open question of the plan; the budget
  refused inside a run; a failed attempt whose cause its step does not list, or whose attempts are used up; an action
  that failed; a phase whose file does not let it count as done, for a person; a committed phase with a condition a
  person checks; a GitHub token that is running out or is not accepted any more. And the take's
  own stop for a missing field, which commits and pushes nothing.
- **failed with a cause**, exit 1 (or 128 plus the signal number), on stderr only, with no event, no signal and no
  `stopped`, because no decision about the item is needed or the item cannot be reached: a setup without both loop
  limits; a `WINCH_TOKEN_EXPIRES_AT` that cannot be read or has passed; a station this winch does not have; a station that cannot say what follows (the plan's count of phases); an
  error before an attempt, as `winch step` reports it (setup, profile, account, tracker, a closed item, the item
  branch, commits in this clone that name a path of the machine, the record, a refused start on CI, which posts its own comment), also exit 2's arguments, which inside a run
  are exit 1; a `/winch fix` comment refused or that orders nothing (one comment on the pull request for a refusal,
  "An order from the pull request"); an item without `ready` at the take, and a take that could not enter the branch, commit or push ("The
  take"); an error while the run opens the item between attempts, also right before a stop; the phase entry that
  could not be committed; a phase's file that sends the run back to `plan` and could not be committed and pushed (with
  the token gone the push of either, and an item that cannot be opened again, is the stop `token-end`); a step that completed and leaves its station not done; with a binding review on CI, a pull request that is not open, comes from a fork or targets another branch than the default one; a walk that does not end (a fault of
  the table); and an attempt interrupted by SIGINT, SIGTERM or SIGHUP (128 plus the signal number), which the next run
  repeats. A signal between two attempts is not caught: Node ends winch, with nothing of an agent left running, and a
  commit is one `update-ref` against the old tip, so the branch is at one commit or the next.
- **ended before a station**, exit 4, with `--until <station>` only: the walk placed the run at that station, and
  nothing of it started (above, "winch run").
- **waiting for required checks**, exit 6, with `--wait-checks` only: the required checks are the only missing condition
  of the merge, one is not finished and each of the others is `success`; nothing was written ("The merge after an
  approve", "Waiting, only when asked").

The exit codes of `winch run` in one place:

| Code       | The run                                                                                                                                                                             | Constant       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| 0          | is done; or waits (a verdict not published yet, a head the host does not show yet, a review attempt of this run, runs the reviewer asked for and nobody handed back yet, the merge) |                |
| 1          | stopped for a person; or failed with a cause; or was refused, a `/winch fix` refused or ordering nothing included                                                                   |                |
| 2          | was not started: the command line does not fit (an unknown `--until` station, `--wait-checks` twice included)                                                                       |                |
| 3          | stopped for the token, after this start finished and pushed a station ("The end of the token")                                                                                      | `TOKEN_EXIT`   |
| 4          | ended before the station `--until` names                                                                                                                                            | `UNTIL_EXIT`   |
| 5          | waits for the verdict of the committed `review.md` to be published again: it stood on an earlier commit ("Exit 5")                                                                  | `PUBLISH_EXIT` |
| 6          | with `--wait-checks`: waits for required checks that run or have not reported, the only condition missing, each other check `success` ("Waiting, only when asked")                  | `CHECKS_EXIT`  |
| 128 plus N | was interrupted by the signal N during an attempt                                                                                                                                   |                |

### Decisions taken for the run

- The loop is a table of stations, each with "the run is here when" and "otherwise" as functions of the item branch,
  and a walk from the first station, rather than a chain of steps written out: a later item registers its step or
  action and changes its row.
- A station this winch does not have ends the run with exit 1 and a sentence that names it, not with a stop: the
  owner's reading, because nothing about the item needs a person.
- `winch run` does not start without `limits.rounds` and `limits.fix-attempts` (the owner's decision, above).
- Each attempt goes through `attemptStep()`, the code of `winch step`, so a step behaves the same alone and in a run.
  The run opens the item before each station and the step opens it again: two fetches and two reads of the item per
  step, against a second way of entering the item branch that could drift from the first.
- `winch step` runs one attempt of a registered step that needs no phase and no round, which today is `plan`; it is
  not a way to run one step of a run by hand. `plan-review`, `phase`, `review` and `fix` are registered and need a
  round or a phase the command line cannot give, so `winch step plan-review` exits 2 (`the step plan-review needs its round as a whole number from 1, and none was given: winch run gives it`), and `winch step phase` likewise with its
  phase, and `review` and `fix` with their round. Why: the phase and the round come from the record and the item
  branch, and a round given by hand would bypass its count.
- The stop commits and pushes before it tells anyone (above, "The stop").
- `stopped` decides nothing: the checks decide again on each start (above, "Going on past a stop").

## Text from outside on stderr

The runner of GitHub Actions reads each line of a step's output whose first characters, after white space, are `::` as
a workflow command, and splits the output into lines at `\n` and `\r`. winch prints text from outside on stderr: an
agent's last words, a reason git or GitHub gave, what a reader quotes of an item or a comment. So `run()` in
`src/main.ts` writes every command's stderr through `withoutCommands()` (`src/workflow-commands.ts`, #76): a line that
starts with `::`, after white space, gets a space between the two colons (`: :warning::x`), and the line goes out
otherwise as it was. The state of the line carries from one write to the next, so `::` split over two writes is caught
too. stdout is not taken apart: #76 asks it of stderr, and the template of the target workflow stops workflow commands
around the steps that print text from outside.

## Build, pack and release

- Sources run without a build: Node 22.18 or newer strips the TypeScript types, so imports carry the `.ts` extension.
  `tsc --noEmit` only type-checks.
- `npm run build` runs `scripts/build.ts`; `npm pack` runs it through `prepack` and packs `dist/winch.mjs`, the
  package's `bin` entry, plus the `package.json`, `README.md` and `LICENSE` that npm always adds. `dist/winch.mjs` is
  the only program file packed. The package has no runtime dependencies, so the bundle is the whole program.
- `.github/workflows/release.yml` is started by hand from main with two inputs: the full hash of the commit to
  release and a version equal to `package.json` at that commit. Its first step, before the checkout and before any
  step prints an input, refuses a run not started from main, a version that is not a version number, and a commit
  that is not 40 lower-case hex digits, is not the commit the run was started at, or is not the head of main as GitHub
  reports it then. The job `build` (read token) checks out that commit by its hash, confirms the checkout, compares the version,
  and only then runs `npm ci` (the step `Install dependencies`) and `npm run check`, packs the tarball and runs it with
  `--version`. The job `publish` (write token) runs in the environment `release`, whose only deployment branch is
  main; it repeats the refusal, refuses a tag that exists, and creates the tag and a GitHub Release with the tarball at
  the named commit. Which run cases this covers and which it does not: [testing.md](testing.md), "CI".

## Testing

`npm run check` runs `biome check .`, `tsc --noEmit` and `node --test --test-concurrency=2 "test/**/*.test.ts"`. `test/step.test.ts` runs
`winch step` with a stand-in agent ahead of `claude` on `PATH`, from source and from a bundle built outside the
repository; `test/publish.test.ts` runs it against a bare remote, the in-memory tracker and pull request stand-ins, and
runs `winch run` up to the action `pull-request` there and on recorded GitHub responses, also from a fresh clone;
`test/pull-request.test.ts` tests the body and how winch recognises the files that decide what the checks do. `test/take.test.ts` runs both commands on items without `ready`, without
the criteria field, and taken, on the in-memory tracker and on recorded GitHub responses
(`test/fixtures/github/take.json`); `test/fields.test.ts` tests the text rules of `src/fields.ts` and the setup keys
of the take. `test/metrics.test.ts` writes journals into a temporary directory and compares the rendered summary with
`test/fixtures/metrics-summary.expected.txt`; `test/metrics-ci.test.ts` runs the journal's branch, the metrics comment on CI
and the job summary against bare remotes; `test/content.test.ts` compares hostile comment content, rendered, with
`test/fixtures/comments.expected.txt`. `test/run.test.ts` runs `winch run` in process against a bare remote, the
in-memory tracker and pull request stand-ins, with an agent that plays every step from a script
(`test/helpers/run-agent.ts`), the registered `plan`, `plan-review`, `phase`, `review` and `fix` steps with their
checks, winch's own actions `take` and `pull-request`, and stand-in steps where a test plays a station by its facts.
`test/run-graph.test.ts` runs one item through the whole graph with winch's own tables of steps, rules, stations and
actions, on a bare remote whose setup's check runs a test of the fixture, to an approving review with and without a
round of `request-changes` and `fix`, and reads the remote branch and the record after the run (#47). The tests in
`test/cli.test.ts` call `run()` in process, run `src/cli.ts` as a Node process, and build the bundle into a temporary
directory and run it. `.github/workflows/check.yml` runs `npm run check` on Linux only: with Node 24 for every pull
request, with Node 22 and 24 and in two layouts for every push to main and when started by hand (the macOS job with
Node 26 is in `check-macos.yml`, started by hand through `workflow_dispatch`); its job `check` is the status branch
protection requires of main (the ruleset `agent-ready-v0` also requires `guards` of `agent-setup-guards.yml`).
Details: [testing.md](testing.md).

## Generated and vendored trees

`dist/` (the build output) and `node_modules/` (installed by `npm ci`); both are git-ignored.

## Decisions

Decisions are recorded in each work item's Decision, Why and Rejected fields and in this document.
