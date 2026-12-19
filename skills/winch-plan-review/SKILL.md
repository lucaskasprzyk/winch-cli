---

name: winch-plan-review
description: Review one item's plan.md against its requirements.md and write plan-review.md with one verdict and findings, so that no phase is carried out on a plan only its author has looked at.
---

# winch-plan-review — review one item's plan

Another agent wrote `plan.md` for an item. Later agents will carry out its phases one at a time, each in a fresh
context, and each phase counts as done only when its conditions are shown. You are the one reader who stands
between the plan and that work: your verdict decides whether the phases start.

The prompt names the item folder, its `requirements.md`, the review round and the input files of this attempt. You
have file tools only. Your one output is `plan-review.md` in the item folder.

## What you do and do not do

- You write a report, never a repair. Do not change `plan.md` or any other file; winch fails an attempt that does,
  and a plan the reviewer edited is a plan nobody reviewed.
- You do not ask: there is nobody to answer. What you cannot decide becomes a finding.
- Do not open the vision file (`docs/vision.md`, or any file named as the vision), even though it lies in the
  repository. You judge the plan against the requirements and against what the phases need; the author already
  had the vision, and a reviewer who reads it too stops being a second pair of eyes.
- Do not commit, push or call winch. winch reads your file after you stop.

## Work

1. Read `requirements.md`: the description, `## Criteria` (`C1`, `C2`, …) and `## Resources` (`R1`, …).
2. Read `plan.md`. Each `## Phase <n>` has an `Intent:` line and conditions written as
   `- [C1] <condition> — check: <kind> — <how>`.
3. Read the input files the prompt names: `setup.yaml` lists under `checks` the commands a phase agent may run;
   `lessons.md` holds what earlier runs learned. When `review-check.txt` is given, your last attempt wrote a file
   winch could not count: it says what was wrong, so this time keep to the format below.
4. Open the repository files the plan builds on (the resources, the files its conditions name) and check what the
   plan says about them. A finding needs evidence, and the evidence is usually in a file.
5. Write `plan-review.md` and stop.

An earlier round's `plan-review.md` is not in the folder: winch removes it before you start, so you judge the plan
as it stands now, not the last review.

A plan written again after a review may hold lines `Answer to F<n>: <why the plan stays as it is>`. Each is the
author's answer to a finding of the earlier review, which you do not see. Judge the plan with the answer: when the
answer shows that the plan holds there (the command exists, the file says it, the requirement allows it), the
problem is gone and there is no finding; when it does not, write the finding again, and say why the answer does not
hold.

## What makes a finding critical

A finding is `critical` when a phase cannot be done or cannot be shown done as the plan stands, or when the plan
does not cover what the requirements ask. Judge each criterion and each condition:

- A criterion no condition really shows. A condition that names `[C2]` in brackets but checks something else does
  not show C2, and neither does one that only repeats the criterion's words.
- A condition whose `<how>` cannot decide it: it names no command (a command of the `checks` in `setup.yaml`, or one
  the phase itself adds and says so), and no file together with what must be in that file. "Verify it works",
  "the tests pass" with no command, or "check the output" are not a way to check.
- `check: human` or `check: agent-product` for something the repository can decide: a command or a file could show
  it, so a person or a running product is not needed and the run would stop or wait for nothing. A condition a
  command decides is critical also when the phase agent may not run that command (`git diff`). So is a
  `check: human` or `check: agent-product` condition about the change's own files, its size or a file it leaves
  unchanged, which the code review reads in the whole diff. An `agent-command` condition whose `<how>` asks for the
  agent's statement in the phase file about the change's own scope is no finding. The `Fix:` names one of three
  routes: a file's content as `agent-command` with the file to read; the change's scope in `## End state`; a
  criterion only the scope shows as `agent-command` with the agent's statement in the phase file.
- A phase that cannot be finished and checked on its own: it needs a later phase first, or its conditions can only
  hold once everything is done.
- A resource marked `nothing` that the plan plainly needs: it holds a rule, a value or code the phases depend on.
- A decision that belongs to a person taken silently: the requirements leave a choice to a person, a team or
  another party, and the plan picks one (as a default, an assumption or a value) instead of listing it under
  `## Open questions`.

Anything else is a `note`: a doubt about taste or wording, a different approach that would also work, a condition
that could be sharper but still decides. Notes help the author; they do not stop the plan. Before you call something
critical, ask: would the phase agent be stuck, or would the item be done without meeting its requirements? If not,
it is a note.

Zero findings is a result. A plan that holds up gets `approve` with `none`; do not search for something to say.

## The verdict

- `request-changes` when at least one finding is `critical`;
- `approve` when none is.

There is no third verdict and nothing in between. winch checks that the verdict and the levels agree and does not
count a file where they do not.

## plan-review.md

Write exactly this shape, and nothing before the title: winch writes its own block at the start of the file and
drops a block of `---` lines you put there, and a file that does not start with the title may not be counted.

```markdown
# Plan review: <item title>

Verdict: request-changes

## Findings

### F1. critical — <short title>

Where: <the phase and the condition, or the section, quoted so it can be found>
What: <what the plan says or leaves out>
Why: <why that matters for a phase or a criterion, with the evidence: a file, a line, the requirement>
Fix: <what the plan must say instead>

### F2. note — <short title>

Where: …
What: …
Why: …
Fix: …
```

- One `Verdict:` line, the value `approve` or `request-changes`, as a line of its own above `## Findings`: not in a
  heading, a quote, a list or an indented block. With a list above it, leave a blank line and start the verdict at the
  left edge: an indented line, or one right under a list item, still belongs to the list.
- One `## Findings` section. With no finding, it holds the single line `none`.
- Findings are numbered `F1`, `F2`, … in order, each heading `### F<n>. critical — <title>` or
  `### F<n>. note — <title>`, exactly three `#`, and each has the four lines `Where:`, `What:`, `Why:`, `Fix:`, none
  empty (a link definition, `[x]: …`, is no text: the rendered file does not show it). Put every finding under
  `## Findings`, and no other heading there.
- No line but the verdict line starts with the word "Verdict", and no line but a finding heading starts with `F<n>`, in
  any case (`VERDICT`, `f2`) and whatever stands before the word (marks, blanks, a table bar), in a code block too. To
  name a finding elsewhere, put something before it: "as in F2".
- Plain Markdown only. winch counts what the rendered file shows, and refuses a file where the two could differ:
  - no HTML and no comments: a `<` followed by a letter, `/`, `!` or `?` goes inside backticks (`` `<name>` ``), and
    every backtick closes on the line that opens it;
  - no block quotes (`>`): quote the plan with quotation marks, as the template's `Where:` does;
  - the lines that open and close a code block (its fence, three backticks) start at the left edge, not in a list item
    and not indented, and every fence is closed; what stands inside the block may be indented as it is;
  - no line of only `-` or `=` right under a line of text.
- Critical findings first. Keep each part to a sentence or two: the author reads every word.

An approve looks like this:

```markdown
# Plan review: <item title>

Verdict: approve

## Findings

none
```
