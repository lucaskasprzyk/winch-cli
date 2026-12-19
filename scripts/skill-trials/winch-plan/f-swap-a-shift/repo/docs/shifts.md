# Shifts

How we decided to keep them. `rota.json` holds for each shift everyone who had it, in order, the one who has it now
last: `"2026-12-14 early": ["Ann", "Ben"]`. Older files hold one name, `"2026-12-14 early": "Ann"`, and are read too.

`lib/store.js` is the only code that knows what the file looks like, and everything else goes through it:

- `assign(rota, shift, name)` puts the name at the end of the list, so a swap is an `assign()` of a shift somebody has.
- `holders(rota, shift)` gives the list.
- `label(rota, shift)` gives the text to show: `Ann`, or for a swapped shift `Ben (for Ann)`, the one who has it and the
  one who had it first.
- `holder(rota, shift)`, which gives one name, is from before. Its two callers are `lib/page.js` and `lib/calendar.js`,
  and it goes when neither calls it any more.

In the calendar the `SEQUENCE` of a shift is the number of its swaps, or calendar programs keep showing the old entry.
