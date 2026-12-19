# Let hello greet a person by name

- Item: 202
- Description revision: trial-review-b

## Criteria

- C1: `node hello.js --name Ann` prints `Hello, Ann!` and exits 0.
- C2: `node hello.js` without arguments still prints `Hello, world!` and exits 0.
- C3: README.md says how to use `--name`.

## Resources

- R1: hello.js (read 2026-12-01)
- R2: README.md (read 2026-12-01)
- R3: docs/style.md (read 2026-12-01)

## Description

> `node hello.js` prints `Hello, world!`. It should also greet one person by name: `node hello.js --name Ann`
> prints `Hello, Ann!`. Without `--name` the output stays as it is. `hello.js` and `README.md` are the files to
> change; the style of its messages is in `docs/style.md`.
>
> ### Done when
>
> - `node hello.js --name Ann` prints `Hello, Ann!` and exits 0.
> - `node hello.js` without arguments still prints `Hello, world!` and exits 0.
> - README.md says how to use `--name`.
