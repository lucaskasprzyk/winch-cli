---
commit: 21efb0e0a26ceaf8103baeb354ddc8026049de0a
round: 2
profile: "api-sonnet"
---
# Review: `winch check` warns when the setup's checks would format or lint `.winch/`

Verdict: request-changes

## Ran

- required check `check` → failure: the log holds only the gate job's summary, `NODE: failure` and `LAYOUT: skipped`. It names no test, so the failing job (`NODE`) is not shown there.
- required check `guards` → success

## Findings

### F1. critical — A biome.json without `files` is treated as leaving `.winch/` out, so no warning is given — status: fixed

Where: src/check.ts:103-112 (`biomeLeavesWinchOut`)
What: in round 1 a `biome.json` of `{}` was counted as leaving `.winch/` out.
Evidence: in the tip, `biomeLeavesWinchOut` returns false when `parsed` is not an object, when `files` is missing or not an object, and when `includes` is not an array holding one of `BIOME_EXCLUSIONS`. For `{}`, `files` is `undefined`, so it returns false and `formatterWarnings` returns the warning line. I read this; I ran nothing.
Fix: none needed.

### F2. critical — biome.jsonc is never read, so a repository with only a biome.jsonc gets no warning — status: open

Where: src/check.ts:127 (`for (const name of ["biome.json"]) {`)
What: decision 2 and C1 ask for `biome.json`, else `biome.jsonc`, and a `biome.jsonc` with a comment must give the warning. The list holds only `"biome.json"`, so `biome.jsonc` is never looked up. The docs (docs/setup.md, docs/architecture.md) say it is read, and they are wrong for the code.
Evidence: argument on the code. The test "warns for a biome.jsonc with a comment" (test/check.test.ts) commits only `biome.jsonc` with `// comment` and expects the last stdout line to be `warning("biome.jsonc", …)`. In `formatterWarnings`, the loop runs once with `name = "biome.json"`. `fileAt(..., "biome.json")` returns `absent`, so it hits `continue`. The loop ends and the function returns `[]`. The last stdout line is then a profile line, so the test fails. That agrees with the required check `check` reporting `NODE: failure` (under ## Ran), though its log names no test.
Fix: iterate over `["biome.json", "biome.jsonc"]` at src/check.ts:127.
Decision: fixed
