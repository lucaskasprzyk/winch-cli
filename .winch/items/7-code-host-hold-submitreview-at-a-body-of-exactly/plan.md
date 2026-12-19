# Plan: Code host: hold submitReview at a body of exactly the limit; true sentences on null startedAt and statusCheckRollup

## End state

The code host contract has a case `review-at-limit` that runs on the stand-in and on a recording of GitHub's responses. It publishes bodies of exactly the limit in ASCII and in `€`, and refuses one byte more. `bodyOfBytes` takes an optional `unit`. A case of its own holds the stand-in's whole-second filter of `commentsSince`. docs/architecture.md (row `requiredChecks`) and docs/testing.md say what the code does. No file of `src/` and no `memory-host.ts` differs from main; no existing assertion changes.

## Resources

- R1: nothing (`.github` holds no condition of this plan; it stays untouched)
- R2: nothing (`templates` stays untouched)
- R3: nothing (`.winch` stays untouched; `setup.yaml` gives the one check, `npm run check:phase`)
- R4: src/host/github.ts is where the two edits to try and undo lie (:365-366, :481); nothing else in `src` changes

## Phase 1 — Add the cases, the recording and the docs, and show the tests catch the three edits

Intent: Add `review-at-limit` and the stand-in's second case, record GitHub's side, correct the two docs, then try the three edits of the criteria one at a time and undo each, so the new tests are shown to bite.

- [C1] `review-at-limit` is in `HOST_CONTRACT_TESTS` and `CASES` of test/helpers/host-contract.ts; it publishes `commentLimit` bytes in ASCII, then `commentLimit` bytes in `€`, refuses `commentLimit + 1` bytes in `€` with "invalid", and expects `published()` of 2 — check: agent-command — read the case in test/helpers/host-contract.ts and `npm run check:phase` shows `review-at-limit` passing under both "stand-in" and "GitHub, recorded responses"
- [C1] test/fixtures/github/host-contract.json holds `review-at-limit` as two pairs of GET `/repos/acme/widgets/pulls/7` and POST `/repos/acme/widgets/pulls/7/reviews`, built like `review-head`, review ids 4101 and 4102, bodies `$REVIEW_AT_LIMIT` and `$REVIEW_AT_LIMIT_WIDE`, which `PLACEHOLDERS` in test/host-contract.test.ts fills from `bodyOfBytes(BODY_LIMIT, renderMarkdown)` and `bodyOfBytes(BODY_LIMIT, renderMarkdown, "€")`; "hold one recording for each contract test and no other" and "name only placeholders that exist" pass — check: agent-command — read the three files and `npm run check:phase` shows both tests passing
- [C3] A `describe("the stand-in's comments since a time")` below the two `hostContract(...)` calls arranges comments at `2026-12-01T10:00:59.500Z` and `2026-12-01T10:01:00.250Z` on a `MemoryHost` and asks with `since` `2026-12-01T10:01:00Z`, then `2026-12-01T10:01:00.900Z`; both times only the second comment comes back — check: agent-command — read it in test/host-contract.test.ts and `npm run check:phase` shows it passing
- [C5] `bodyOfBytes(bytes, render, unit = "a")` fills the line with as many whole `unit`s as fit and the rest with `a`, keeps its `assert.equal` on the byte count, and gives with two arguments the same body as before; no assertion of an existing test changed — check: agent-command — read the function, and state in phases/1.md that no assertion of an existing test changed (the agent edited only by adding the new case, the new `describe`, the placeholders and the recording) and that two arguments give the same body
- [C4] docs/architecture.md:2604 holds the new text of decision 5 word for word ("a check run without its name or `status`, or whose `startedAt` is neither null nor a readable time, a status without its `context`, `state` or a readable `createdAt`, and a commit without the field `statusCheckRollup` or a rollup without `contexts.nodes` fail "failed"; a `startedAt` of null is taken (below, "Required checks"), and a `statusCheckRollup` of null gives no checks"); docs/testing.md, "Code host contract", says after the clause on a review body one byte over the limit that a body of exactly the limit is published, also in characters of three bytes, and that the stand-in alone holds a comment time with a fraction — check: agent-command — read both files at those places
- [C2] Edit A, `this.commentFits(body)` replaced by `this.pullRequestBodyFits(body)` in `submitReview` (src/host/github.ts:481), written so lint and type check pass, makes `npm run check:phase` fail on `review-at-limit` of the GitHub recording; edit B, `renderMarkdown(content).length` counted in place of bytes in `commentFits` (:365-366), alone does the same; each undone with the file tools — check: agent-command — phases/1.md quotes each edit, the failing case's name and its first error line, and states both were undone; src/host/github.ts:365-366 and :481 read as on main
- [C3] Edit C, the filter of test/helpers/memory-host.ts:383-385 comparing `Date.parse(comment.at) > from - 1000` (the constant `second` of :382 removed with it), fails the case of the stand-in's comments since a time (may share a run with edit A); undone with the file tools — check: agent-command — phases/1.md quotes the edit and the failure's first error line and states it was undone; memory-host.ts:382-385 read as on main
- [C1, C5] With every edit undone, the whole of `npm run check:phase` passes, and phases/1.md lists the files the agent changed: only test/helpers/host-contract.ts, test/host-contract.test.ts, test/fixtures/github/host-contract.json, docs/architecture.md and docs/testing.md — check: agent-command — run `npm run check:phase` (exit 0) and read the list in phases/1.md; src/host/github.ts and test/helpers/memory-host.ts read as on main

## Open questions

none

## Vision

docs/vision.md
