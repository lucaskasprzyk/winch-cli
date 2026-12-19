---

plan-sha256: db86a4967be32a07b0d4a9b7970e455454132a6d909a4961ea55db86ffabd6b1
round: 1
profile: "trial"
---

# Plan review: Let hello greet a person by name

Verdict: request-changes

## Findings

### F1. critical — The condition for C1 cannot be decided

Where: Phase 1, "- [C1] `node hello.js --name Ann` greets Ann properly — check: agent-command — make sure the greeting works"
What: the check names no command of `checks` and no file with what must be in it; "make sure the greeting works" does not say what to run or what must appear.
Why: C1 asks for exactly `Hello, Ann!` and exit 0, and no other condition shows it, so the phase agent cannot show C1 and the item could end without meeting it.
Fix: name a test in hello.test.js that runs `node hello.js --name Ann` through `execFileSync` and asserts the output `Hello, Ann!\n`, and run `npm test`, the one command of `checks`, which must exit 0.

### F2. note — The End state repeats the phases

Where: ## End state
What: it lists every change the phases make.
Why: a shorter end state is easier to hold the phases to; this does not block any phase.
Fix: say in one sentence what a user can do when the item is done.
