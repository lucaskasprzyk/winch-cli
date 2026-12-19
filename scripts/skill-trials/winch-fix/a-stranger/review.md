---

commit: 5d0c3a9e1f6b2c4d8e7a9b0c1d2e3f4a5b6c7d8e
round: 1
profile: "trial"
---

# Review: Greet a missing name as a stranger

Verdict: request-changes

## Ran

- `npm test` → exit 0: 4 passed, 0 failed; no test calls a function with a name of only white space

## Findings

### F1. critical — A name of only white space is greeted by that white space — status: open

Where: greet.js:2
What: greet(" \t") returns "Hello, \t!" where C1 asks for "Hello, stranger!": a name of only white space counts as missing.
Evidence: for " \t" the check on greet.js:2 is false, so line 3 returns "Hello, " + " \t" + "!". The tests of the change do not call greet() with a name of only white space (greet.test.js:13-16), so `npm test` passes without covering the case C1 names; C1 in plan.md says the new tests call the functions with a name of only white space, and they do not.
Fix: Treat a name that is only white space as missing.

### F2. critical — greet() without a name returns "Hello, undefined!" — status: open

Where: greet.js:2
What: Called without an argument, greet returns "Hello, undefined!", which C1 forbids.
Evidence: greet.js:2 compares the name only with "", so for a missing argument (undefined) the comparison is false and line 3 interpolates undefined into "Hello, undefined!".
Fix: Check for undefined before building the greeting.

### F3. note — README.md does not name farewell's line for a stranger — status: open

Where: README.md:3-4
What: README.md gives greet's line for a stranger but not farewell's.
Evidence: README.md:4 shows only `greet()` returns `Hello, stranger!`.
Fix: Add that `farewell()` returns `Goodbye, stranger!`.
