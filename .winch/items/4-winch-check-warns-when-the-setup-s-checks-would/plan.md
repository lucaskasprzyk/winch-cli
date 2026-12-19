# Plan: `winch check` warns when the setup's checks would format or lint `.winch/`

## End state

`winch check` reads `biome.json`, else `biome.jsonc`, at the root of the commit the setup was read from (with `fileAt()`, never the working tree) and prints one `Warning:` line on stdout, after the profile blocks, when that file does not leave `.winch/` out. Exit code and stderr do not change. The new `formatterWarnings(repoDir, loaded, env)` lives in src/check.ts and is called from `check()` in src/main.ts. docs/setup.md, docs/architecture.md and CHANGELOG.md say so. Whether Prettier and ESLint are covered too waits for a person (see Open questions).

## Resources

- R1: .winch: read; holds setup.yaml (`checks: [npm run check:phase]`) and earlier item folders; nothing else taken.
- R2: .winch/items: read; item 1's folder shows the shape of an item folder; nothing else taken.
- R3: biome.json: read; its `files.includes` is `["**", "!.winch", "!CODE_OF_CONDUCT.md"]`, which the C6 case must see without a warning.
- R4: package.json: read; `check:phase` is lint (`biome check .`), typecheck and scripts/test-phase.ts.
- R5: .github: listed; the plan takes nothing from it, and it is not touched.
- R6: templates: listed (templates/winch.yml); the plan takes nothing from it, and it is not touched.

## Phase 1 — Biome warning, tests, docs and changelog

Intent: Add `formatterWarnings` for Biome only (decisions 1-5 of the item), wire it into `check()`, test it, and document it. This part is the same under either answer.

- [C1] test/check.test.ts holds `describe("winch check warns about .winch/ in a formatter's configuration")` with cases on `makeRepos()`, `MAIN_SETUP` and the CI environment of "confirms a secret:NAME account on CI": `biome.json` without `files` gives exit 0, empty stderr and the Biome line (with the commit) as last stdout line; `{"files":{"includes":["**","!.winch"]}}` gives the output of a repository without `biome.json`, the `Setup:` commit aside; a `biome.jsonc` with a comment gives the warning; an uncommitted `biome.json` gives none; a missing profile key with a `biome.json` without the exclusion gives exit 1, the unchanged stderr line and the warning on stdout — check: agent-command — run `npm run check:phase`; it passes and the cases are in the file.
- [C1] The warning text is word for word `Warning: winch finds no "!.winch" in files.includes of biome.json on origin/main at <commit>; a check that runs Biome reaches the files winch writes under .winch/ and can stop a step`, with the file's name, `loaded.ref` and `loaded.commit` filled in; a git error while reading the file exits 1 with `winch check: <reason>` on stderr — check: agent-command — read `formatterWarnings` in src/check.ts and the call in `check()` of src/main.ts; both are there, and src/pull-request.ts, src/setup.ts, src/git.ts and biome.json are unchanged (`git diff --stat`).
- [C6] One more case commits this repository's own biome.json (read from `root`) as the test repository's `biome.json` and sees no `Warning:` line — check: agent-command — `npm run check:phase` passes with that case in test/check.test.ts.
- [C4] No assertion of an existing test changed and the existing cases see no warning — check: agent-command — `git diff` of test/check.test.ts shows only added lines; phases/1.md states that no existing assertion was changed.
- [C5] docs/setup.md holds the paragraph of decision 5 after the `checks` text, and one sentence on the `Warning:` lines under `winch check`; docs/architecture.md "Setup file" holds one sentence on them; the two sentences on when the command exits 1 also name the git error — check: agent-command — read the named places of both files and find those sentences.
- [C7] CHANGELOG.md holds "`winch check` warns when the configuration of a formatter does not leave `.winch/` out." once, as the last line of `### Added` under `## [0.2.0]` — check: agent-command — read CHANGELOG.md and find the line once, in that place.
- [C8] `npm run check:phase` passes — check: agent-command — run it; exit 0.

## Phase 2 — The answer's tools

Intent: Carry out the person's answer to the open question below. This phase starts only once the answer is in the plan; until then no step may carry it out.

- [C2] Only if the answer is A: a `.prettierrc` without `.prettierignore` gives no warning (one more case), and the docs name no Prettier or ESLint file — check: agent-command — `npm run check:phase` passes with that case in test/check.test.ts.
- [C3] Only if the answer is B: Prettier and ESLint warnings follow decisions of answer B in the item description, in the order Biome, Prettier, ESLint, with cases for each pair in C3 (including the three-line case) — check: agent-command — `npm run check:phase` passes with those cases in test/check.test.ts.
- [C5] Only if the answer is B: docs/setup.md and docs/architecture.md name the Prettier and ESLint files too — check: agent-command — read both files and find the names.
- [C8] `npm run check:phase` passes — check: agent-command — run it; exit 0.

## Open questions

- Does the warning cover Biome only (answer A: no warning for Prettier or ESLint) or Biome, Prettier and ESLint (answer B: the root configuration files and the `.prettierignore`/`.eslintignore` rules listed in the item's description)? The item says a person decides this; phase 2 waits for it.

## Vision

docs/vision.md
