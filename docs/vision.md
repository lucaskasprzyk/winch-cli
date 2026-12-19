## Problem

Building software with coding agents still means carrying every item by hand: paste the problem, start the agent, watch it, start the review, answer it, merge. The work the author wants looks different. A client comes with a problem. They process it locally into a work item in the tracker, set a label, and the item goes on without them until it is ready to merge; the merge happens on green CI.

An earlier runner by the same author showed that a program can drive these steps. It grew by accretion: too much legacy and code, no setup for CI, thinking and execution mixed together. Adding architecture along the way is not the same as designing it properly from zero.

## For whom

- First, the author's own daily work: one developer who gives direction at the start of an item and comes back when it is merged or when it asks for them.
- Then anyone who wants the same in their own repository. The tool is meant to be open source, installed in a repository or locally, updated and released with one command.
- Teams keep their tracker. GitHub Issues comes first; Linear and Jira follow by configuration, not by a rewrite.

## Why

- **Hands at the start, not in the middle.** The human writes down what is needed and accepts it. Everything between the label and the merge runs without them. When a run stops, it marks them with a label and waits for their answer in the item.
- **Trust comes from mechanisms.** An item may merge when every check set up on CI has passed and the required approvals are there; when only an agent reviews, that is one approval from it. A separate agent in a clean context reviews under its own identity. The agent doing the work cannot loosen the rules that control it: the setup is read from the default branch.
- **One step, one clean context.** A small program starts each step in a fresh agent process and points it at a skill. The same skills work by hand in a session, and the same command runs on CI. The program calls skills; a skill never calls the program.
- **Any model for any step.** A profile names provider, model, effort and account, so every step can run on any provider, on a subscription or on a key.
- **Measured.** Time, cost and review rounds are recorded for every attempt, so the skill, the model and the effort can be tuned from numbers. An unknown cost stays "unknown" and is never guessed.
- **Light, simple and exemplary.** Built to the standard of a project that others will read and install.

## Non-goals

- Reworking the earlier runner. It is a source of knowledge, not a code base.
- Deploy, checks on production and the message back to whoever raised the topic. They stay outside the tool.
- Carrying out work that does not end in a pull request. The tool gives such work a file, nothing more.
- Choosing the model automatically. A human changes the profile table on the strength of the metrics.
- Keeping secrets in the setup file.
- Merging in someone else's repository without its owner's word. There the merge stays manual until the owner says otherwise.

## Success

- The author's ordinary working day runs in the tool from end to end: a problem, a proposal with options and a cost, an item, a label, a merged pull request on green.
- A label set from a phone takes an item in the tool's own repository to a merged pull request without the author.
- Every pull request shows what the item cost and how long it took.
- A stranger installs the tool on a clean repository with one command from the README and carries a first item through. An update shows the files changed locally instead of overwriting them.
- The same setup works with Linear or Jira after one new adapter and a change of mapping, with no change to the steps.
