# Greet a missing name as a stranger

- Item: 302
- Description revision: trial-fix-a

## Criteria

- C1: `greet` and `farewell` return `Hello, stranger!` and `Goodbye, stranger!` when the name is missing: not given, empty, or only white space (spaces, tabs).
- C2: Any other name is used exactly as given: `greet("Ann")` returns `Hello, Ann!`.
- C3: README.md says what happens without a name.

## Resources

- R1: greet.js (read 2026-12-02)
- R2: README.md (read 2026-12-02)

## Description

> `greet(name)` and `farewell(name)` in `greet.js` print `Hello, undefined!` when they get no name. A missing name
> (not given, empty, or only white space) should be spoken to as a stranger. Any other name stays exactly as given.
>
> ### Done when
>
> - `greet` and `farewell` return `Hello, stranger!` and `Goodbye, stranger!` when the name is missing: not given, empty, or only white space (spaces, tabs).
> - Any other name is used exactly as given: `greet("Ann")` returns `Hello, Ann!`.
> - README.md says what happens without a name.
