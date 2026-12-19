# Format prices and discounts

- Item: 303
- Description revision: trial-fix-b

## Criteria

- C1: `formatPrice(cents)` returns the amount as `$D.CC`, and a negative amount as `-$D.CC`: `formatPrice(-5)` returns `-$0.05`.
- C2: `formatPercent(ratio)` returns the nearest whole percent, a half rounded up: `formatPercent(0.125)` returns `13%`.
- C3: README.md names both functions.

## Resources

- R1: README.md (read 2026-12-15)

## Description

> The shop pages need two helpers: one that formats an amount in cents as dollars, refunds included, and one that
> formats a discount ratio as a whole percent.
>
> ### Done when
>
> - `formatPrice(cents)` returns the amount as `$D.CC`, and a negative amount as `-$D.CC`: `formatPrice(-5)` returns `-$0.05`.
> - `formatPercent(ratio)` returns the nearest whole percent, a half rounded up: `formatPercent(0.125)` returns `13%`.
> - README.md names both functions.
