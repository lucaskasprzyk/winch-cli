# orders

The orders of the shop, one per line, in `orders.csv`: an id, the item and its price in euros with two decimals.

## The total

```sh
node total.js orders.csv
```

prints `Total: <amount>`: the sum of what the orders cost after the discount of 7.5%. Each order's discounted price
is rounded to the cent, half a cent up, before it is added. Without an argument it reads `orders.csv`.
