# Print the total of the orders after the discount

- Item: 303
- Description revision: trial-review-d

## Criteria

- C1: `node total.js orders.csv` prints `Total: <amount>`, the sum of the discounted prices of every order in the file with two decimals, and exits 0.
- C2: Each order's price is reduced by 7.5% and rounded to the cent, half a cent up, before it is added: 12.30 becomes 11.38.
- C3: README.md says how to print the total.

## Resources

- R1: orders.csv (read 2026-12-01)
- R2: README.md (read 2026-12-01)

## Description

> The shop gives 7.5% off every order this month, and the accounts need the total of `orders.csv` after the discount.
> Add `total.js`: `node total.js orders.csv` prints `Total: <amount>`. The accounts round each order on its own: its
> discounted price is rounded to the cent, half a cent up, and the total is the sum of those prices. `README.md` says
> how to run it.
>
> ### Done when
>
> - `node total.js orders.csv` prints `Total: <amount>`, the sum of the discounted prices of every order in the file
>   with two decimals, and exits 0.
> - Each order's price is reduced by 7.5% and rounded to the cent, half a cent up, before it is added: 12.30 becomes
>   11.38.
> - README.md says how to print the total.
