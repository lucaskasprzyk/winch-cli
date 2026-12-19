# Plan: Let hello greet a person by name

## End state

`node hello.js --name <name>` prints `Hello, <name>!`, `node hello.js` still prints `Hello, world!`, both exit 0,
`hello.test.js` tests both, and README.md shows how to use `--name`.

## Resources

- R1: hello.js: the greeting it prints today, which phase 1 changes.
- R2: README.md: the usage section, which phase 1 extends.
- R3: docs/style.md: a greeting is one line `Hello, <name>!`, and an option has a long name only, so the option is `--name` with no one-letter form.

## Phase 1 — Greet by name with --name

Intent: hello.js takes the name after `--name` from its arguments and greets it, keeps `world` without the option, with a test for the option in hello.test.js, and README.md shows the option.

- [C1] `node hello.js --name Ann` prints `Hello, Ann!` and exits 0 — check: agent-command — a new test in hello.test.js runs `node` with the arguments `hello.js`, `--name`, `Ann` through `execFileSync` and asserts that the output equals `Hello, Ann!\n`; `npm test` must exit 0 with that test passing
- [C2] `node hello.js` without arguments prints `Hello, world!` and exits 0 — check: agent-command — `npm test` must exit 0 with the existing test `prints the greeting` passing
- [C3] README.md shows how to greet a person by name — check: agent-command — read README.md: it must hold a code block with the line `node hello.js --name Ann` and a sentence saying that it prints `Hello, Ann!`

## Open questions

none

## Vision

none in repo
