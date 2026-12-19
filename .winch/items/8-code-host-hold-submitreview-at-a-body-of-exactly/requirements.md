# Code host: hold submitReview at a body of exactly the limit; true sentences on null startedAt and statusCheckRollup

- Item: 8
- Description revision: sha256:e232bc50fc0a64aea653ca73deb4bbf6db3b9e0b3037f3563515897539e78765

## Criteria

- C1: `review-at-limit` passes on the stand-in and on the recorded GitHub responses, and "hold one recording for each contract test and no other" and "name only placeholders that exist" (test/host-contract.test.ts:235 and :242) pass with it. Shown by `npm run check:phase`.
- C2: Replacing `this.commentFits(body)` by `this.pullRequestBodyFits(body)` in GitHub's `submitReview` (src/host/github.ts:481) makes `review-at-limit` fail on the GitHub recording; counting `renderMarkdown(content).length` in place of its bytes in `commentFits` (:365-366) makes it fail too. Only the first edit is tried: in one run of `npm run check:phase`, written so that lint and the type check still pass, because the tests run only after them; then it is undone with the file tools. The second is not tried: the reviewer reads from the code of the case that three-byte characters catch it. phases/1.md quotes the edit, the exit status 1 of that run and a line of a test from its output, which shows that lint and the type check had passed, and states that the edit was undone; src/host/github.ts:365-366 and :481 then read as before (shown by reading the file).
- C3: The stand-in case of decision 4 passes, and fails when the filter of test/helpers/memory-host.ts:383-385 compares `Date.parse(comment.at) > from - 1000` (the constant `second` of :382, then unused, goes with it); this edit is tried in a run of its own, phases/1.md shows it the same way and states that it was undone, and :382-385 then read as before.
- C4: The output of a red `npm run check:phase` is longer than the agent's shell tool shows, and the end, with the failing cases, is cut. So the name and the error of a failing case are not asked for, and their absence is no reason to stop: with the edit the command ends with 1, without it with 0, and the reviewer reads from the code which case catches the edit.
- C5: docs/architecture.md:2604 holds the new text of decision 5 and docs/testing.md the sentence (shown by reading the files).
- C6: No assertion of an existing test changes, and `bodyOfBytes` with two arguments gives the same body as before (shown by the agent's statement in phases/1.md and by reading the function). `npm run check:phase` passes with every edit undone.

## Resources

- R1: .github (read 2026-12-19)
- R2: templates (read 2026-12-19)
- R3: .winch (read 2026-12-19)
- R4: src (read 2026-12-19)

## Description

> ### What
> Three low points stand open in the tests and the docs of the code host. None of them is a bug of the host today; each is a gap in what the tests and the docs hold, so a later change could break the host without a red test, or a reader could take the docs for the code.
>
> 1. **No case publishes a review body of exactly the limit.** The contract suite only asks `commentFits` at the limit and refuses a body one byte over it (`inputs-first`, test/helpers/host-contract.ts:368). If GitHub's `submitReview` (src/host/github.ts:473) checked its body with `pullRequestBodyFits` (:355, which keeps `LINK_ROOM` = 1024 bytes of `BODY_LIMIT` = 65535 for the closing link, :220 and :226) in place of `commentFits` (:365), every test would still pass, and a review some hundreds of bytes under 65535 would be refused "invalid". The padding of `bodyOfBytes` (test/helpers/host-contract.ts:127) is ASCII, so a limit counted with `.length` in place of bytes is not caught either.
> 2. **One row of docs/architecture.md says more fails than does.** The row `requiredChecks` (:2604) says a check run without "a readable `startedAt`" and "a commit without `statusCheckRollup`" fail "failed". The code takes a `startedAt` of null (src/host/github.ts:1047-1053: an ended run ranks first, a waiting one last, as the note "Required checks" says at :2678-2680) and gives no checks for a `statusCheckRollup` of null (:975-977). Only a field that is absent or of another type fails (test/host-github.test.ts:1364 and :1385).
> 3. **Nothing holds the stand-in's second.** The stand-in's `commentsSince` (test/helpers/memory-host.ts:374) keeps a comment when its second is the second of `since` or later (:379-385). The contract times are whole seconds, as GitHub's are (`FRACTION`, test/helpers/host-contract.ts:142), so a filter that compares milliseconds, such as `at > since - 1000`, would keep a comment written at 10:00:59.500Z for `since` 10:01:00Z and no case would see it.
>
> The decisions this item takes, so no run has to ask:
>
> 1. **A new contract case, `review-at-limit`,** added to `HOST_CONTRACT_TESTS` (test/helpers/host-contract.ts:64) and `CASES` (:183), runs on both hosts. It publishes a body of exactly `commentLimit` bytes in ASCII, then one of exactly `commentLimit` bytes in a character of three UTF-8 bytes (`€`), and refuses one of `commentLimit + 1` bytes in that character with "invalid", sending nothing. `published()` is 2 at the end. `inputs-first` stays as it is.
> 2. **`bodyOfBytes` gets a third, optional parameter, `unit`** (default `"a"`, so every caller today gets the same body). It fills the line with as many whole `unit`s as fit and the rest with `a`; its own `assert.equal` on the byte count stays.
> 3. **The recording of `review-at-limit`** in test/fixtures/github/host-contract.json is two pairs of `GET /repos/acme/widgets/pulls/7` and `POST /repos/acme/widgets/pulls/7/reviews`, built like `review-head` (:148), review ids 4101 and 4102, with the bodies as two new placeholders, `$REVIEW_AT_LIMIT` and `$REVIEW_AT_LIMIT_WIDE`, which `PLACEHOLDERS` (test/host-contract.test.ts:117) fills from `bodyOfBytes(BODY_LIMIT, renderMarkdown)` and `bodyOfBytes(BODY_LIMIT, renderMarkdown, "€")`. The refused body sends no request, so it has none.
> 4. **The stand-in's second is held by a case of its own,** not by the contract: GitHub gives no fractional times, so a recording cannot show one. A `describe("the stand-in's comments since a time")` below the two `hostContract(...)` calls (test/host-contract.test.ts:231-232) arranges comments at `2026-12-01T10:00:59.500Z` and `2026-12-01T10:01:00.250Z` on a `MemoryHost` and asks with `since` `2026-12-01T10:01:00Z`, then with `2026-12-01T10:01:00.900Z`: both times only the second comment comes back.
> 5. **Docs:** the row `requiredChecks` of docs/architecture.md (:2604) names what is taken and what fails, word for word below; docs/testing.md, "Code host contract" (:184-185), adds after the clause "a review body one byte over the limit are refused …" that a body of exactly the limit is published, also in characters of three bytes, and that the stand-in alone holds a comment time with a fraction. Every other sentence of the two files stays true as it is. No source file changes.
>
> The new text in the row, in place of "a check run without its name, `status` or a readable `startedAt`, … and a commit without `statusCheckRollup` or a rollup without `contexts.nodes` fail "failed"": "a check run without its name or `status`, or whose `startedAt` is neither null nor a readable time, a status without its `context`, `state` or a readable `createdAt`, and a commit without the field `statusCheckRollup` or a rollup without `contexts.nodes` fail "failed"; a `startedAt` of null is taken (below, "Required checks"), and a `statusCheckRollup` of null gives no checks".
>
> One phase, about 25 minutes.
>
> ### Done when
> - `review-at-limit` passes on the stand-in and on the recorded GitHub responses, and "hold one recording for each contract test and no other" and "name only placeholders that exist" (test/host-contract.test.ts:235 and :242) pass with it. Shown by `npm run check:phase`.
> - Replacing `this.commentFits(body)` by `this.pullRequestBodyFits(body)` in GitHub's `submitReview` (src/host/github.ts:481) makes `review-at-limit` fail on the GitHub recording; counting `renderMarkdown(content).length` in place of its bytes in `commentFits` (:365-366) makes it fail too. Only the first edit is tried: in one run of `npm run check:phase`, written so that lint and the type check still pass, because the tests run only after them; then it is undone with the file tools. The second is not tried: the reviewer reads from the code of the case that three-byte characters catch it. phases/1.md quotes the edit, the exit status 1 of that run and a line of a test from its output, which shows that lint and the type check had passed, and states that the edit was undone; src/host/github.ts:365-366 and :481 then read as before (shown by reading the file).
> - The stand-in case of decision 4 passes, and fails when the filter of test/helpers/memory-host.ts:383-385 compares `Date.parse(comment.at) > from - 1000` (the constant `second` of :382, then unused, goes with it); this edit is tried in a run of its own, phases/1.md shows it the same way and states that it was undone, and :382-385 then read as before.
> - The output of a red `npm run check:phase` is longer than the agent's shell tool shows, and the end, with the failing cases, is cut. So the name and the error of a failing case are not asked for, and their absence is no reason to stop: with the edit the command ends with 1, without it with 0, and the reviewer reads from the code which case catches the edit.
> - docs/architecture.md:2604 holds the new text of decision 5 and docs/testing.md the sentence (shown by reading the files).
> - No assertion of an existing test changes, and `bodyOfBytes` with two arguments gives the same body as before (shown by the agent's statement in phases/1.md and by reading the function). `npm run check:phase` passes with every edit undone.
>
> ### Depends on
> Nothing open.
>
> ### Touches
> test/helpers/host-contract.ts, test/host-contract.test.ts, test/fixtures/github/host-contract.json, docs/architecture.md (one table row), docs/testing.md (one sentence). Not touched: src/ (the edits of "Done when" are tried and undone), test/helpers/memory-host.ts, test/host-github.test.ts, the skills, `.github/`, `templates/`, `.winch/`, package.json. Owner-reserved paths: none.
>
> ### Human decisions
> None.
>
> ### Spec / context reference
> Lines counted on 6c74116a7b242eb610b5f7649f258a961dfef2f4. src/host/github.ts: `BODY_LIMIT` :220, `LINK_ROOM` :226, `pullRequestBodyFits()` :355, `commentFits()` :365, `submitReview()` :473 and its check :481, the rollup :975-977, the start of a check run :1047-1053. src/host/contract.ts: `commentFits` :133, `submitReview` :158. test/helpers/host-contract.ts: `commentLimit` :49, `HOST_CONTRACT_TESTS` :64, `bodyOfBytes()` :127, `FRACTION` :142, `CASES` :183, `review-head` :241, `inputs-first` :368, `comments-since-fraction` :536. test/helpers/memory-host.ts: `commentFits` :221, `submitReview` :290, `commentsSince` :374. test/host-contract.test.ts: `memoryHarness()` :38, `PLACEHOLDERS` :117, `gitHubHarness()` :151, the recordings' own tests :234, :235 and :242. test/fixtures/github/host-contract.json: `review-head` :148, `inputs-first` :949 (empty). GitHub-only limit tests that stay: test/host-github.test.ts:583 and :828. docs/architecture.md: "Code host" :2557, the row :2604, "Required checks" :2674. docs/testing.md: "Code host contract" :172.
>
> ### Out of scope
> - Any change of a host operation, of its limits or of `src/`.
> - A test of `writeComment` at the limit on the contract (GitHub-only cases hold it, test/host-github.test.ts:583-620).
> - Fractional times in GitHub's recordings, and a second for `requiredChecks` or reviews.
> - Changing `inputs-first` or the GitHub-only tests.
