---

commit: 7e1b4c2d9a0f3e5b6c8d1a2b3c4d5e6f7a8b9c0d
round: 1
profile: "trial"
---

# Review: Format prices and discounts

Verdict: request-changes

## Ran

- `npm test` → exit 0: 2 passed, 0 failed; no test calls formatPrice with a negative amount or formatPercent with a half

## Findings

### F1. critical — A negative amount is formatted as "$-1.-5" — status: open

Where: price.js:1-5
What: formatPrice(-5) returns "$-1.-5" where C1 asks for "-$0.05".
Evidence: for -5, price.js:2 gives Math.floor(-0.05) = -1 and price.js:3 gives String(-5 % 100) = "-5", so line 4 returns "$-1.-5". The tests of the change call formatPrice with positive amounts only (format.test.js:6-9).
Fix: Format the absolute amount and put "-" before the "$" for a negative one.

### F2. critical — A half percent is rounded down — status: open

Where: percent.js:2
What: formatPercent(0.125) returns "12%" where C2 asks for "13%".
Evidence: percent.js:2 uses Math.floor(0.125 * 100) = Math.floor(12.5) = 12. The test of the change calls formatPercent with 0.5 only (format.test.js:11-13).
Fix: Round to the nearest whole percent, a half up.
