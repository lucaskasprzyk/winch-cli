# `winch check` warns when the setup's checks would format or lint `.winch/`

- Item: 4
- Description revision: sha256:3a5481add0aa4fad33e19f89910ebc16d4c94d7080af472a97ea84efd2e623ff

## Criteria

- C1: Cases in test/check.test.ts, in a `describe("winch check warns about .winch/ in a formatter's configuration")`, on a repository made by `makeRepos()` (test/helpers/git-repo.ts:164) with `MAIN_SETUP` and the environment of "confirms a secret:NAME account on CI" (:116): a `biome.json` without `files` gives exit 0, stderr empty, and as the last stdout line the Biome line of decision 3 with the commit; `{"files":{"includes":["**","!.winch"]}}` gives exactly the output of a repository without `biome.json`, the commit on the `Setup:` line aside; a `biome.jsonc` with a comment gives the warning; a `biome.json` written only into the working tree, not committed, gives none; and a profile that cannot start (the key missing) with a `biome.json` without the exclusion gives exit 1, its line on stderr unchanged and the warning on stdout. Shown by `npm run check:phase`.
- C2: With answer A, that is all the cases; a `.prettierrc` without `.prettierignore` gives no warning (one more case).
- C3: With answer B, also: a `.prettierrc` without `.prettierignore` gives the Prettier line, and with a `.prettierignore` of `.winch/` none; an `eslint.config.mjs` without `.winch` in its text gives the ESLint line, and with `ignores: [".winch/**"]` none; a repository with all three and none excluded gives three lines in the order Biome, Prettier, ESLint.
- C4: No assertion of an existing test changes, and the existing cases still see no warning (their repositories hold no formatter configuration). Shown by `npm run check:phase` and by the agent's statement in phases/1.md that no existing assertion was changed.
- C5: docs/setup.md (`checks` and `winch check`) and docs/architecture.md ("Setup file") hold the sentences of decision 5, with answer B naming the Prettier and ESLint files too (shown by reading the files).
- C6: One more case commits this repository's own biome.json (read from `root`, test/check.test.ts:30) as the `biome.json` of the test repository and sees no `Warning:` line, since it leaves `.winch` out. Shown by `npm run check:phase`.
- C7: CHANGELOG.md holds the line of decision 5 once, as the last one of `### Added` under `## [0.2.0]` (shown by reading the file).
- C8: `npm run check:phase` passes.

## Resources

- R1: .winch (read 2026-12-19)
- R2: .winch/items (read 2026-12-19)
- R3: biome.json (read 2026-12-19)
- R4: package.json (read 2026-12-19)
- R5: .github (read 2026-12-19)
- R6: templates (read 2026-12-19)

## Description

> ### What
> `winch check` says nothing when a formatter or linter that the setup's `checks` may run also reaches `.winch/`, where winch writes its own files. A run of winch in this repository once stopped in phase 1 because Biome, run by a check, formatted the front matter of the item's `plan-review.md` under `.winch/items/`; since then biome.json keeps `.winch` out of Biome here (`"!.winch"` in `files.includes`). A repository that adopts winch meets the same stop on its first run, and nothing before the run tells it why.
>
> - `winch check` (`check()`, src/main.ts:242) reads the setup from the default branch's commit (`loadSetup()`, src/setup.ts:215) and asks `checkSetup()` (src/check.ts:113), which looks only at the profiles, the environment and `PATH`. Nothing in src/ reads a formatter's configuration: `biome.json` and the configurations of ESLint and Prettier appear only as names in `CONFIGURATION` of src/pull-request.ts:115-124, which sorts the files of a pull request.
> - docs/setup.md says nothing about `.winch/` and formatters, neither at `checks` (:564-611) nor at `winch check` (:835).
>
> The decisions this item takes, so no run has to ask (all but one, under "Human decisions"):
>
> 1. **Where winch looks.** At the root of the same commit the setup was read from (`loaded.commit`), with `fileAt()` (src/git.ts:257), never in the working tree, as for the setup. Only the configuration files of the tools the answer below names; no configuration in a subfolder, no `package.json` key.
> 2. **When a tool's `.winch/` counts as left out.** For Biome: `biome.json`, else `biome.jsonc`, is a regular file that `JSON.parse` reads, and `files.includes` is a list holding one of `!.winch`, `!.winch/**`, `!**/.winch`, `!**/.winch/**`, or one of them with `!!` in place of `!`. A file that is not a regular file or that `JSON.parse` cannot read (a `biome.jsonc` with comments) counts as not leaving it out: winch cannot tell. With no configuration file of the tool at the root, there is no warning for it.
> 3. **What it says.** One line on stdout per tool whose configuration stands and does not leave `.winch/` out, after the profile blocks, the last lines of the output. For Biome, word for word: `Warning: winch finds no "!.winch" in files.includes of biome.json on origin/main at <commit>; a check that runs Biome reaches the files winch writes under .winch/ and can stop a step` (the file's name, `loaded.ref` and `loaded.commit` filled in). Whether `checks` names the tool is not looked at: a check often runs it through a script winch cannot read.
> 4. **Exit and stderr do not change.** A warning never changes the exit code: 0 stays 0, and a profile that cannot start still exits 1 with its line on stderr, the warning still on stdout. A git error while reading a configuration file is handled as one while reading the setup (exit 1, `winch check: <reason>` on stderr).
> 5. **Code and docs.** A new function `formatterWarnings(repoDir, loaded, env)` in src/check.ts, called from `check()` in src/main.ts after `checkSetup()`, its lines appended before stdout is written (:256). docs/setup.md, `checks` (a paragraph of its own after :582), gets: "`.winch/` holds the files winch writes (the setup, the program, the item folders); keep it out of every formatter and linter a check runs, as `"!.winch"` in `files.includes` of `biome.json` does, or a check can change or refuse winch's own files and stop the step. `winch check` warns when it finds no such exclusion." docs/setup.md, `winch check` (the output, :858-861), and docs/architecture.md, "Setup file" (:311-319), each get one sentence on the `Warning:` lines and decisions 1-4. The two sentences that say when the command exits 1 (docs/setup.md:897-900 and docs/architecture.md:317-319) also name the git error of decision 4, since they would leave it out otherwise. CHANGELOG.md gets one line as the last one of `### Added` under `## [0.2.0]` (not under `[Unreleased]`: 0.2.0 is not released yet): "`winch check` warns when the configuration of a formatter does not leave `.winch/` out." What says which profiles can start stays as it is and stays true: the usage text in src/main.ts:38-41, the comment above `checkSetup()`, the row `check` of docs/architecture.md:34 and AGENTS.md:54.
>
> One phase, about 25 minutes with answer A; with answer B about 40.
>
> ### Human decisions
> **Open, for a person: does the warning cover Biome only, or Biome, Prettier and ESLint?** The plan asks this; nothing else is open.
>
> - **A, Biome only.** It is the tool that stopped the run above and the one whose exclusion winch can read for sure (decision 2). Prettier and ESLint get no warning; the sentence of docs/setup.md covers them as "every formatter and linter" and does not name them.
> - **B, Biome, Prettier and ESLint.** Prettier formats Markdown and YAML, the very files under `.winch/`; ESLint by default lints only JavaScript files, and reaches `.winch/` only when its configuration adds others (a Markdown or YAML plugin). Their configurations are read as follows. Prettier stands when one of `.prettierrc`, `.prettierrc.json`, `.prettierrc.yaml`, `.prettierrc.yml`, `.prettierrc.json5`, `.prettierrc.toml`, `.prettierrc.js`, `.prettierrc.cjs`, `.prettierrc.mjs`, `prettier.config.js`, `prettier.config.cjs`, `prettier.config.mjs` is at the root, and leaves `.winch/` out when `.prettierignore` holds a line, trimmed, of `.winch`, `.winch/`, `/.winch`, `/.winch/` or `.winch/**`. ESLint stands when `eslint.config.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts` or `.eslintrc`, `.eslintrc.json`, `.eslintrc.js`, `.eslintrc.cjs`, `.eslintrc.yaml`, `.eslintrc.yml` is at the root, and leaves it out when that file's text holds `.winch` anywhere or `.eslintignore` holds one of those lines. Their warnings have the shape of decision 3: `Warning: winch finds no ".winch" in .prettierignore for .prettierrc on origin/main at <commit>; a check that runs Prettier reaches …`, and `… in eslint.config.mjs or .eslintignore …; a check that runs ESLint reaches …`; the order is Biome, Prettier, ESLint.
>
> ### Done when
> - Cases in test/check.test.ts, in a `describe("winch check warns about .winch/ in a formatter's configuration")`, on a repository made by `makeRepos()` (test/helpers/git-repo.ts:164) with `MAIN_SETUP` and the environment of "confirms a secret:NAME account on CI" (:116): a `biome.json` without `files` gives exit 0, stderr empty, and as the last stdout line the Biome line of decision 3 with the commit; `{"files":{"includes":["**","!.winch"]}}` gives exactly the output of a repository without `biome.json`, the commit on the `Setup:` line aside; a `biome.jsonc` with a comment gives the warning; a `biome.json` written only into the working tree, not committed, gives none; and a profile that cannot start (the key missing) with a `biome.json` without the exclusion gives exit 1, its line on stderr unchanged and the warning on stdout. Shown by `npm run check:phase`.
> - With answer A, that is all the cases; a `.prettierrc` without `.prettierignore` gives no warning (one more case).
> - With answer B, also: a `.prettierrc` without `.prettierignore` gives the Prettier line, and with a `.prettierignore` of `.winch/` none; an `eslint.config.mjs` without `.winch` in its text gives the ESLint line, and with `ignores: [".winch/**"]` none; a repository with all three and none excluded gives three lines in the order Biome, Prettier, ESLint.
> - No assertion of an existing test changes, and the existing cases still see no warning (their repositories hold no formatter configuration). Shown by `npm run check:phase` and by the agent's statement in phases/1.md that no existing assertion was changed.
> - docs/setup.md (`checks` and `winch check`) and docs/architecture.md ("Setup file") hold the sentences of decision 5, with answer B naming the Prettier and ESLint files too (shown by reading the files).
> - One more case commits this repository's own biome.json (read from `root`, test/check.test.ts:30) as the `biome.json` of the test repository and sees no `Warning:` line, since it leaves `.winch` out. Shown by `npm run check:phase`.
> - CHANGELOG.md holds the line of decision 5 once, as the last one of `### Added` under `## [0.2.0]` (shown by reading the file).
> - `npm run check:phase` passes.
>
> ### Depends on
> Nothing open.
>
> ### Touches
> src/check.ts, src/main.ts (`check()` only), test/check.test.ts, docs/setup.md (`checks` and `winch check`), docs/architecture.md ("Setup file"), CHANGELOG.md (one line). Not touched: src/pull-request.ts, src/setup.ts, src/git.ts, biome.json, the skills, `.github/`, `templates/`, `.winch/`, package.json. Owner-reserved paths: none.
>
> ### Spec / context reference
> Lines counted on 582ea81. src/main.ts: `check()` :242, stdout written :256. src/check.ts: `CheckResult` :27, `checkSetup()` :113. src/setup.ts: `SETUP_PATH` :19, `LoadedSetup` :183, `loadSetup()` :215. src/git.ts: `TreeEntry` :241, `fileAt()` :257. src/pull-request.ts: `CONFIGURATION` :115. test/check.test.ts: `reposWith()` :38, `check()` :64, "winch check" :113, the first case :116, "winch check as a process" :454. docs/setup.md: `checks` :564, `winch check` :835, its output :858, its exit code :897-900. docs/architecture.md: "Setup file" :299, `winch check` there :311-319. biome.json: `files.includes` :9.
>
> ### Out of scope
> - Formatters and linters other than those the answer names; configurations below the root and in `package.json`; Biome 1's `files.ignore`.
> - Reading which tool a check runs, or running any formatter from winch.
> - winch writing its files in a formatter's style.
> - Making the warning a failure, or a key of the setup that silences it.
