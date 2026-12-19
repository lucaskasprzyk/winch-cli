# Plan: Code host: hold submitReview at a body of exactly the limit; true sentences on null startedAt and statusCheckRollup

## End state

The contract suite has a case `review-at-limit`, run on the stand-in and on GitHub's recorded responses. It publishes bodies of exactly `commentLimit` bytes (ASCII, then `€`) and refuses one of `commentLimit + 1` bytes in `€`. A case of its own holds the stand-in's whole-second filter in `commentsSince`. docs/architecture.md (row `requiredChecks`) and docs/testing.md say what the code does. Nothing in `src/` or `test/helpers/memory-host.ts` differs from before; the two edits that prove the tests bite are tried and undone.

## Resources

- R1: .github — listed; holds workflows and templates, which the item does not touch. Nothing taken.
- R2: templates — listed (`templates/winch.yml`), not touched. Nothing taken.
- R3: .winch — setup.yaml gives the one check, `npm run check:phase`. Not touched.
- R4: src — `src/host/github.ts` is where the two edits of the criteria are tried and undone; no change stays.

## Phase 1 — Hold the review limit and the stand-in's second, correct two docs

Intent: Add the `review-at-limit` case with its recording and placeholders, add the stand-in's second case, fix the two doc passages, and show by two tried-and-undone edits that the new tests bite.

- [C1] `bodyOfBytes` takes an optional third parameter `unit` (default `"a"`), `review-at-limit` is in `HOST_CONTRACT_TESTS` and `CASES` and publishes `commentLimit` bytes in ASCII and in `€`, refuses `commentLimit + 1` bytes in `€` with "invalid", and ends with `published()` 2; the recording holds two GET/POST pairs (ids 4101, 4102) with `$REVIEW_AT_LIMIT` and `$REVIEW_AT_LIMIT_WIDE` in `PLACEHOLDERS` — check: agent-command — read test/helpers/host-contract.ts, test/host-contract.test.ts and test/fixtures/github/host-contract.json for these; run `npm run check:phase`, which must exit 0 with the two recording tests of test/host-contract.test.ts:235 and :242 passing.
- [C3] A `describe("the stand-in's comments since a time")` below the two `hostContract(...)` calls arranges comments at `2026-12-01T10:00:59.500Z` and `2026-12-01T10:01:00.250Z` on a `MemoryHost` and, for `since` `2026-12-01T10:01:00Z` and for `2026-12-01T10:01:00.900Z`, expects only the second comment — check: agent-command — read test/host-contract.test.ts for the case; `npm run check:phase` exits 0 with it.
- [C2, C4] With `this.commentFits(body)` replaced by `this.pullRequestBodyFits(body)` at src/host/github.ts:481 (lint and type check still passing), one run of `npm run check:phase` ends with exit status 1; the edit is then undone — check: agent-command — read .winch/items/8-code-host-hold-submitreview-at-a-body-of-exactly/phases/1.md for the quoted edit, exit status 1, one line of a test from the output showing lint and type check passed, and the statement that it was undone; read src/host/github.ts:365-366 and :481 as before. The failing case's name is not asked for (C4).
- [C3, C4] With the filter of test/helpers/memory-host.ts:383-385 comparing `Date.parse(comment.at) > from - 1000` (the constant `second` removed), a run of its own of `npm run check:phase` ends with 1; the edit is then undone — check: agent-command — read phases/1.md for the quoted edit, the exit status and the statement that it was undone; read test/helpers/memory-host.ts:382-385 as before.
- [C5] docs/architecture.md:2604 has the new `requiredChecks` text of decision 5 of the description, word for word, and docs/testing.md "Code host contract" says after "a review body one byte over the limit are refused …" that a body of exactly the limit is published, also in three-byte characters, and that only the stand-in holds a comment time with a fraction — check: agent-command — read both files at those places.
- [C6] No assertion of an existing test changed, `bodyOfBytes` with two arguments gives the same body, and `npm run check:phase` passes with every edit undone — check: agent-command — read `bodyOfBytes` and the phase file's statement that no assertion changed; run `npm run check:phase`, which must exit 0 at the end, with src/ and test/helpers/memory-host.ts unchanged against their state at the start of the phase.

## Open questions

none

## Vision

docs/vision.md
