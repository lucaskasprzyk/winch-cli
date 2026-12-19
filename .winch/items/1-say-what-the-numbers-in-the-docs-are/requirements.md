# Say what the numbers in the docs are

- Item: 1
- Description revision: sha256:fc083619e075b207c5809366be6f4a91d3f67c53d11f93d7340769d166d80c1e

## Criteria

- C1: `CONTRIBUTING.md` and `AGENTS.md` hold the two texts above, word for word, each once (`check: agent-product`, read in the two files).
- C2: The setup's checks pass.

## Resources

- R1: CONTRIBUTING.md (read 2026-12-19)
- R2: AGENTS.md (read 2026-12-19)
- R3: docs (read 2026-12-19)
- R4: src (read 2026-12-19)
- R5: test (read 2026-12-19)

## Description

> ### What
>
> Two texts say what the numbers `#N` in this repository's files are. Docs and code comments name items such as `#95`;
> they are items of the private repository winch-cli had before publication, and no issue or pull request here carries
> that history.
>
> 1. `CONTRIBUTING.md`, as the last paragraph of the section that describes how the repository is worked, word for word:
>    "Numbers such as `#95` in the docs and in code comments name items of the private repository that came before this
>    one. They are history, not links: the same number here is another item."
> 2. `AGENTS.md`, as one line among the writing rules, word for word: "- `#N` in docs and code comments names an item of
>    the private repository before publication; do not copy such a number into an issue, a pull request or a commit
>    message."
>
> Nothing else changes: no number in any file is rewritten.
>
> ### Done when
>
> - `CONTRIBUTING.md` and `AGENTS.md` hold the two texts above, word for word, each once (`check: agent-product`, read in
>   the two files).
> - The setup's checks pass.
>
> ### Spec / context reference
>
> `CONTRIBUTING.md`, `AGENTS.md`.
>
> ### Out of scope
>
> Rewriting the numbers in `docs/`, `src/` and `test/`. Links to the private repository.
