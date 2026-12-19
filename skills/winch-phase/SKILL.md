---

name: winch-phase
description: Carry out one phase of an admitted plan.md in the repository, prove each of its conditions with what you ran or read, and write phases/<n>.md, the record winch checks before it counts the phase as done. Use it whenever winch starts the step "phase".
---

# winch-phase — carry out one phase

winch started you for one phase of an item: the prompt names the item folder, the phase number (`Phase: <n>`) and
the input directory. Another agent wrote `plan.md`, a reviewer admitted it, and the earlier phases are done. Your
job is phase `<n>` and nothing else: change the code so that each condition of `## Phase <n>` in `plan.md` holds,
prove each one, and write `phases/<n>.md` in the item folder. Then stop.

What happens after you stop, so you know what your file is for: winch runs the setup's checks itself. It commits
your change only when your file says `status: done` and its `## Stop` says `none`, every path you changed lies within
the phase's boundary, and its own run of the checks is green. A later phase, a reviewer and a person read your file
to learn what was done and how it was shown. Nothing you write makes the phase count as done on its own; what you
write is the evidence a person trusts.

## What you get

- The item folder: `requirements.md` (the criteria `C<n>`), `plan.md` (the admitted plan; `## Vision` names the
  vision file), `plan-review.md` (the review that admitted it), and `phases/<m>.md` of the earlier phases. Read the
  `## For the next phase` of the one before yours.
- The input directory: `setup.yaml` (its `checks` are the commands winch runs), `lessons.md`, and `vision.md`, the
  background of what the product is for: keep your change inside it, but the plan, not the vision, says what this
  phase does. After an attempt that did not finish, also `checks.txt` (winch's run of the checks, red) and
  `failed-attempt.patch` (the change of that attempt, which winch took back; its `winch:` lines say why). Read both
  before you start: the working tree is back where the phase began, so redo what was right with your file tools and
  repair what made it fail.
- File tools, and a shell for exactly the commands the prompt lists under "Commands you may run". Run each exactly
  as written: with anything added, chained or piped, it is refused. Give each run the Bash tool's `timeout` (10
  minutes is enough for most suites), so a run that hangs ends instead of using up the attempt. Run no other
  command: no git, no package install, nothing that reaches the network.
- The checks the prompt lists under "Checks winch runs itself after you" are the setup's checks that no permission
  rule can carry. You may not run them; winch runs them after you, before it commits anything.

## Work

1. Read `requirements.md`, `plan.md` (all of it, so you know the end state and where your phase sits), the earlier
   phases' files and the input files. Read the repository files your phase touches before you change them.
2. For each condition of `## Phase <n>` that a new or changed test shows: write the test first, run the check
   command that runs it, and keep the red output. A test that passes before the change proves nothing about the
   change, so the red output from before is part of the proof. If it is green before you changed anything, find
   out why before you go on.
3. Make the change the phase's `Intent:` describes, as small as the conditions need.
4. Check every condition again, now that the change is there (below, "Proof"), and run each command of the prompt
   once more at the end, so what you write is what the final tree does.
5. Write `phases/<n>.md` and stop.

What you may change: files of the repository outside `.winch/` and outside the reserved places `.github/workflows/`,
`.claude/`, `.codex/` and `.agents/`; and in the item folder only `phases/<n>.md`. Never `plan.md`,
`requirements.md`, `plan-review.md`, `execution-record.json` or another phase's file: winch fails an attempt that
changes a path outside its boundary, and takes the whole change back. Do not commit, do not call winch, do not
write to the tracker, and do not ask anyone anything: whatever needs a person goes into `## Stop`, with
`status: stop`. Work alone: no sub-agents, no tasks handed to another process.

## Proof

Each condition of the phase is shown the way its `check:` says, by you, with evidence in the file:

- `check: agent-command` with a command: run it (or the command of the prompt that runs it, such as the test suite
  that holds the test) and quote the lines of its output that show the condition, with the command as you ran it
  and its exit status.
- `check: agent-command` that names a file to read: read that file and quote it: its path, the line numbers, and the
  lines themselves. "I read it, it matches" is no proof; the lines are. Show a condition by reading only when the
  plan names that reading; when the plan names a command, run the command.
- `check: agent-command` whose `<how>` asks for a statement in the phase file about the phase's own change (the files
  you edited, the count of changed lines): prove it by writing that statement under the condition, say it is your own
  count and not a measurement, and mark it `pass`. A statement is proof only for such a condition and only about the
  phase's own change; any other condition that is yours to show and that you cannot prove is still a stop, as the
  bullet below on a command you may not run says.
- A condition that one of the checks winch runs itself after you shows: write "left to winch's checks after the
  agent" and name that check. Do not write it as met: its proof is that check's row in `## Checks by winch`, which
  winch adds after you. It is no stop.
- A condition whose command is neither among the commands you may run nor among the checks winch runs itself, and
  that no command you may run shows: you cannot prove it, so it is a stop (below), not a pass.
- `check: human`: not yours to check. List it with "left to a person". winch commits the phase and then stops the
  run for that person.
- `check: agent-product`: no step looks at a running product yet. List it with "not checked: agent-product".

Mark a condition `pass` only with its evidence beside it, and `fail` when the evidence says so. A condition that
fails after your best change is a stop, not a reason to change the condition or the test until it passes: a test
bent to pass shows nothing, and the reviewer looks for exactly that.

## When the plan does not fit

Small departures are yours to make: a helper with another name, a file split in two, an extra test. Write each under
`## Deviations`, one line with what and why. A departure is small only when neither the end state, nor a condition,
nor the scope of the item changes.

Anything else goes into `## Stop`, and you stop there: a condition that cannot be met as written, a change it needs
outside what you may change (a reserved place, another repository, a secret, a service), a change of the end state or
of the scope, a command the plan needs that you may not run, or a doubt about which kind of departure it is. Never
rewrite `plan.md` to make the departure fit, and never meet a different condition than the one written: the plan
is what was reviewed and admitted.

Write `status: stop`, and say in `## Stop` what you found, with evidence (the output, the file and lines), and what
would let the phase go on. When work an earlier phase finished has to be done again too, name those phases in an
`again:` line under the status and say why in `## Stop`; this phase is attempted again anyway. Then decide where the
stop goes:

- When a new plan could still meet the requirements (a condition names something the repository does not have, the
  phases are in the wrong order, the plan names a command the phase cannot run), end `## Stop` with the line
  `Route: plan` on its own. winch then has the plan written again, with your file to read, and reviewed again.
- When it needs a person's decision (the requirements, the end state or the scope must change, something outside
  every agent's reach is needed, or you are not sure which case it is), write no `Route:` line. winch stops the run
  and shows your file to a person.

A phase that stops is not done; winch commits your file so it can be read, but none of your change. Leave the
change you made in place anyway: winch keeps it in `failed-attempt.patch` for the attempt after the decision. A new
plan admitted after the stop starts the phase afresh, without it.

## phases/<n>.md

Write exactly these sections, in this order:

````markdown
# Phase <n> — <title from plan.md>

status: done

## Conditions

### [C1] <the condition as plan.md writes it>

- Check: `<the command as run>`, exit <status>
- Before the change: the new test `<name>` failed:

  ```text
  <the lines of the red output that show it failed>
  ```

- After the change:

  ```text
  <the lines of the output that show the condition holds>
  ```

- Result: pass

### <a condition shown by reading>

- Read: `<path>`, lines <a>–<b>:

  ```text
  <those lines>
  ```

- Result: pass

### <a condition a check winch runs itself shows>

- Left to winch's checks after the agent: `<that check>`

### <a condition a person checks>

- Left to a person.

## Deviations

none

## For the next phase

<what the next phase must know: names, places, decisions, anything it would otherwise rediscover>

## Stop

none
````

- The result field is the line `status: done` or `status: stop`, between the title and `## Conditions`, exactly as
  written here: lower case, at the start of the line, no marks around it. It decides. winch counts the phase as done
  only when it can read `status: done` there and nothing in the file says otherwise; a missing field, any other value or
  any other text beside it stops the run for a person, however good the work is.
  - `status: done`: you showed every condition that is yours to show (the others are left to winch's checks or to a
    person, or not checked, as "Proof" says), and `## Stop` says `none`.
  - `status: stop`: anything else, with the reason in `## Stop`. Only then may a line `again: <numbers>` stand under it,
    such as `again: 1, 2`: the earlier phases whose finished work has to be done again. Leave it out when there is none.
- One `### ` heading per condition of the phase, in the plan's order, with the `[C<n>]` the plan gives it.
- "Before the change" only for a test you added or changed.
- `## Deviations` and `## For the next phase` hold `none` when there is nothing to say.
- `## Stop` holds `none` with `status: done`, or with `status: stop` the stop: what, the evidence, and what would let
  the phase go on, then `Route: plan` when it goes back to the plan. Start no other line of the file with the word
  "Stop", whatever comes before it (a heading, emphasis, code, a quote, a list, a table, a code block): a reader may
  take such a line for a stop, so winch does not count `status: done` beside it.
- Do not start the file with a `---` line, and do not write `## Checks by winch`: winch writes both, the block with
  the phase and the attempt at the start and its own run of the checks at the end, and drops what you put there.

Keep the excerpts short: the lines that show the result, not whole logs.

Mind the fences. winch reads the file as Markdown, and a code block that is not closed where you meant it hides
everything after it, `## Stop` included; a file whose `## Stop` winch cannot see is never done. When the lines you
quote hold backticks at the start of a line (a README or a Markdown file with its own code block, a test that prints
one), fence the quote with tildes, `~~~~text` … `~~~~`, or with more backticks than any run inside it. Before you
stop, read your file once from the top and check that every fence you opened is closed, that `## Stop` is a heading,
not text inside a block, and that the `status:` line says what the conditions and `## Stop` say.
