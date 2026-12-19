# Plan: Format prices and discounts

## End state

`price.js` holds `formatPrice`, which formats any amount in cents, refunds included, and `percent.js` holds
`formatPercent`, which rounds a ratio to the nearest whole percent; `format.test.js` tests both, and README.md names
them.

## Resources

- R1: README.md: the one-line description, which phase 1 extends.

## Phase 1 — Two formatting helpers

Intent: price.js and percent.js with their tests in format.test.js, and README.md names both.

- [C1] `formatPrice` formats any amount, refunds included — check: agent-command — tests in format.test.js call it with a positive and a negative amount; `npm test` must exit 0 with them passing
- [C2] `formatPercent` rounds to the nearest whole percent, a half up — check: agent-command — a test in format.test.js calls it with `0.125`; `npm test` must exit 0 with it passing
- [C3] README.md names both functions — check: agent-command — read README.md: it must name `formatPrice` and `formatPercent`

## Open questions

none

## Vision

none in repo
