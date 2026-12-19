# Plan: Let hello greet a person by name

## End state

`node hello.js --name <name>` prints `Hello, <name>!`, `node hello.js` still prints `Hello, world!`, both exit 0,
`hello.test.js` tests both, and README.md shows how to use `--name`.

## Resources

- R1: hello.js: the greeting it prints today, which phase 1 changes.
- R2: README.md: the usage section, which phase 2 extends.
- R3: docs/style.md: a greeting is one line `Hello, <name>!`, and an option has a long name only, so the option is `--name` with no one-letter form.

## Phase 1 — Read --name in hello.js

Intent: hello.js takes the name after `--name` from its arguments and greets it, and keeps `world` without the option, with a test for each in hello.test.js.

- [C1] `node hello.js --name Ann` prints `Hello, Ann!` and exits 0 — check: agent-command — read hello.test.js: it must hold a test named `greets a person by --name` that runs `node` with the arguments `hello.js`, `--name`, `Ann` through `execFileSync` (which throws on a non-zero exit) and asserts that the output equals `Hello, Ann!\n`; then run `npm test`, which must exit 0 with no failing test
- [C2] `node hello.js` without arguments prints `Hello, world!` and exits 0 — check: agent-command — read hello.test.js: its test `prints the greeting` must still run `node` with the argument `hello.js` only through `execFileSync` and assert that the output equals `Hello, world!\n`; then run `npm test`, which must exit 0 with no failing test

## Phase 2 — Document --name in README.md

Intent: README.md tells a reader how to greet a person by name.

- [C3] README.md shows how to greet a person by name — check: agent-command — read README.md: it must hold a code block with the line `node hello.js --name Ann` and a sentence saying that it prints `Hello, Ann!`
- [C3] README.md still shows the greeting without a name — check: agent-command — read README.md: it must still hold the line `node hello.js` without arguments in a code block

## Open questions

none

## Vision

none in repo
