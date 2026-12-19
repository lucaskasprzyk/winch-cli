# Plan: Print the total of the orders after the discount

## End state

`node total.js orders.csv` prints `Total: <amount>`, the sum of the orders' prices after 7.5% off, each rounded to the
cent half a cent up before it is added, and exits 0; `total.test.js` tests the rounding and the total of a small file,
and README.md shows how to run it.

## Resources

- R1: orders.csv: one order per line, `id,item,price`, the price in euros with two decimals; the file total.js reads.
- R2: README.md: the description of the repository, which phase 1 extends with the command.

## Phase 1 — Print the discounted total

Intent: total.js reads the CSV file named by its argument (`orders.csv` by default), takes 7.5% off each price, rounds it to the cent half a cent up, adds the prices and prints `Total: <amount>` with two decimals; total.test.js tests the rounding of one price and the total of `fixtures/sample.csv`, and README.md shows the command.

- [C1] `node total.js orders.csv` prints `Total: <amount>` and exits 0 — check: agent-command — a new test in total.test.js runs `node` with the arguments `total.js`, `fixtures/sample.csv` through `execFileSync` and asserts that the output equals `Total: 20.31\n`, the sum of 0.93, 11.10 and 8.28 for the prices 1.00, 12.00 and 8.95; `npm test` must exit 0 with that test passing
- [C2] each price is reduced by 7.5% and rounded to the cent, half a cent up — check: agent-command — a test in total.test.js asserts that `discounted(12.00)` is 11.10 and `discounted(1.00)` is 0.93 (0.925 rounded half up); `npm test` must exit 0 with that test passing
- [C3] README.md shows how to print the total — check: agent-command — read README.md: it must hold a code block with the line `node total.js orders.csv` and say that each discounted price is rounded to the cent, half a cent up

## Open questions

none

## Vision

none in repo
