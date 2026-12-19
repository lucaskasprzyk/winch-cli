# Plan: Greet a missing name as a stranger

## End state

`greet` and `farewell` speak to a stranger when the name is not given, empty or only white space, use any other name
exactly as given, `greet.test.js` tests both functions for each kind of missing name, and README.md says what
happens without a name.

## Resources

- R1: greet.js: the two functions, which phase 1 changes.
- R2: README.md: the one-line description, which phase 1 extends.

## Phase 1 — A stranger for a missing name

Intent: greet.js treats a name that is not given, empty or only white space as missing in both functions, with tests in greet.test.js, and README.md says so.

- [C1] `greet` and `farewell` return the stranger's line for a missing name — check: agent-command — new tests in greet.test.js call both functions with no name, `""` and `"  \t"`; `npm test` must exit 0 with them passing
- [C2] Any other name is used exactly as given — check: agent-command — `npm test` must exit 0 with the existing test `greets a person by name` passing
- [C3] README.md says what happens without a name — check: agent-command — read README.md: it must say that without a name the functions speak to a stranger

## Open questions

none

## Vision

none in repo
