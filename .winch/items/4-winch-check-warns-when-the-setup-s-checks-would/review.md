---
commit: 3d13789da94e563fcae712155ba820b73fa8abb3
round: 1
profile: "api-sonnet"
---
# Review: `winch check` warns when the setup's checks would format or lint `.winch/`

Verdict: request-changes

## Ran

- required check `check` → failure: the log holds only the gate job's summary, `NODE: failure` and `LAYOUT: skipped`. It names no test, so the failing job (`NODE`) is not shown there.
- required check `guards` → success

## Findings

### F1. critical — A biome.json without `files` is treated as leaving `.winch/` out, so no warning is given — status: open

Where: src/check.ts:105 (`if (typeof files !== "object" || files === null) return true;`)
What: for `biome.json` = `{}` (no `files` key), `biomeLeavesWinchOut` returns true and `formatterWarnings` returns `[]`. C1 asks for exit 0, empty stderr and the Biome warning as the last stdout line. Decision 2 says only a `files.includes` that holds an exclusion counts as leaving `.winch/` out.
Evidence: argument on the code. The test "warns last for a biome.json without files" (test/check.test.ts) commits `{}` and expects the warning last. In `formatterWarnings` (src/check.ts:127-135) `fileAt` returns a `file` entry, and `JSON.parse("{}")` gives `{}`. At src/check.ts:104 `files` is `undefined`, so the `typeof files !== "object"` test at :105 is true and the function returns true. `formatterWarnings` then returns `[]` at :134, and the last stdout line is a profile line, not the warning. That test, and the `NODE` job that runs it, fail for this reason. The log in required-checks.txt does not show it; the `NODE: failure` line is all it gives. The same path hides the warning for any config with no `files`, such as the "profile cannot start" case.
Fix: return false at src/check.ts:105 when `files` is missing or not an object. Only a `files.includes` array holding one of the `BIOME_EXCLUSIONS` should return true.
Decision: fixed
