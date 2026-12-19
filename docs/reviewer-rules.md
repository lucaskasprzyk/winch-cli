# Rules for the reviewer of winch-cli pull requests

This file is `docs/reviewer-rules.md` in the winch-cli repository; the review desk gives it to the reviewer of
each pull request before every pass, and `AGENTS.md` points to it. Read these before you answer. They are the rules
of this repository and the reasons the review desk has dropped reviewer findings before. A finding that one of these
rules excludes is not a finding: do not write it as Medium or High. If you think a rule is wrong for this pull
request, say so in one line under `## Excluded by rules` with the rule's number, and the desk decides. List there,
one line each, every finding you set aside because of a rule.

Sources: `AGENTS.md` and `skills/winch-review/SKILL.md` as on `main`; the rest come from earlier reviews,
named by pull request and round, except rule 3, which comes from the review desk's brief and carries its reason
itself. Each rule names one.

## Scope

1. **The requirements are the issue's "What", "Done when" and "Out of scope", plus the task.** Behaviour that the
   issue leaves out, or that a later issue will build (named in the issue, the task or the "Standing decisions" the
   brief gives), is not a defect of this pull request. At most a Low line. — `AGENTS.md:87` (main)
2. **A defect that was there before the change does not block**, unless the change sets it off or the issue asks to
   fix it. Check `pr.diff`: if the lines are context lines, or the code is unchanged from the base, it is at most
   Low. This covers test helpers every test shares and that the pull request does not touch. —
   `skills/winch-review/SKILL.md:101` (main)
3. **A standing decision of the leading session is not a finding.** The brief lists them; a finding that contradicts
   one is dropped: they were settled with the owner before the pull request was written, so re-arguing them in a
   review sends settled work back. A finding that needs a new design decision: write your recommended ruling, Low. —
   the review desk's brief (not in the repository; the reason is in the rule)
4. **A behaviour the documents state as decided is not a defect, unless this pull request introduces it or changes
   its description in the docs.** `docs/architecture.md` ("Decisions taken …", "What … does not see", the author's
   numbered decisions written into the docs), `docs/setup.md` and `docs/testing.md` state what winch deliberately
   does not do. Quote the sentence if you think the code departs from it; disagreeing with the decision itself is
   Low. The rule does not cover a behaviour the pull request introduces, or one whose description in the docs the
   pull request changes: judge that like new code. — review of #88, round 1; narrowed after the review of #101,
   round 1 (finding 2)

## Inputs and their weight

5. **Ordinary writing blocks; deliberate obfuscation is residual.** An input an agent or a person writes by accident
   or by quoting the plan is in scope. An input that needs deliberate tricks (a bare `\r`, zero-width or other
   invisible format characters, entities, backslashes, backtick runs of different lengths around raw HTML, broken
   emphasis) is residual risk: Low, never blocking. — review of #56, round 3
6. **winch's readers refuse rather than interpret.** A reader that refuses a valid-looking file, or stops for a person
   where it need not, costs one retried attempt or one look: that is the designed side. A finding needs the other
   direction: a wrong file admitted, committed or counted. — review of #56, round 1
7. **Markdown means what GitHub renders** (CommonMark plus GFM). Before you call a parse of headings, code spans,
   autolinks, rules or setext underlines wrong, check that GitHub would render the input differently: a backtick run
   pairs with the next run of equal length; extended autolinks start only at a line start, after white space or
   `*_~(`; `<scheme:…>` is an autolink; a line of `-` or `=` is a rule or an underline. — review of #55, round 2
8. **A process killed between two writes is not a finding** unless this pull request opens a new window. Every write
   of winch has such a window, and the lead ruled out a new mechanism for them. — review of #59, round 3

## Evidence

9. **Medium or higher needs a concrete input and the lines it runs through** to the wrong result. "It is unconfirmed
   whether …", "this might fail if …", or a construction the code does not have is not evidence: it goes under
   `## Not verified`, not as a finding. — `skills/winch-review/SKILL.md:105` (main)
10. **Before you call a claim of the PR body or the report false or unshown, read what you were given**: the facts
    the brief states (CI result, test counts), `pr.diff` (which files a commit changed), the task's "What was
    measured". A sentence true as written is not a finding; a tighter wording is Low. A line range that contains
    what it cites is not a wrong range. — review of #79, round 1
11. **Tests pin behaviour, not the absence of every other implementation.** "A different construction would also
    pass" is not a gap; a plausible fault of this code that leaves the test green is. A mutation of a test, or of
    words the issue does not ask a test for, is not a test gap. — review of #83, round 1
12. **One defect, one finding**, every place under `Where:`. Two findings are two defects that need two fixes. —
    `skills/winch-review/SKILL.md:113` (main)

## Repository rules a finding must not contradict

13. Agent sessions do not edit `.github/workflows/`, do not change the package version and do not touch owner-reserved
    paths (`OWNER_RESERVED` in `.github/workflows/review-guard.ts`): never ask the author to. — `AGENTS.md:19` (main)
14. Tests never call a real model and never touch the network; agents and GitHub are stand-ins. A finding that asks
    for a real call is wrong; one that names a way a test reaches the network is right. — `AGENTS.md:23` (main)
15. Only files matching `test/**/*.test.ts` run; sources use only erasable TypeScript syntax (no enums, namespaces,
    parameter properties) and import with the `.ts` extension. — `AGENTS.md:39` (main)
