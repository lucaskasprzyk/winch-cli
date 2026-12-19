# Let people swap a shift

- Item: 106
- Description revision: trial-f

## Criteria

- C1: `rota.json` keeps everyone who had a shift, as `docs/shifts.md` describes it, and a file written before this change is still read.
- C2: `node rota.js swap "2026-12-14 early" Ben` gives the shift to Ben; for a shift nobody has it prints `nobody has 2026-12-14 early` and exits 1.
- C3: `node rota.js page` shows a swapped shift as `Ben (for Ann)`.
- C4: `node rota.js calendar` shows a swapped shift as `Ben (for Ann)`, with the number of swaps as its `SEQUENCE`.
- C5: `holder()` is gone from `lib/store.js`, and nothing calls it.
- C6: `help/swap.md` says how to swap a shift and what the page and the calendar show after it.
- C7: `npm test` passes.

## Resources

- R1: docs/shifts.md (read 2026-12-01)
- R2: docs/work.md (read 2026-12-01)
- R3: docs/testing.md (read 2026-12-01)
- R4: lib/store.js (read 2026-12-01)

## Description

> People swap shifts by telling each other, and the rota keeps showing the one who had the shift first, because
> `rota.json` holds one name for each shift. Swapping becomes a command, and the page and the calendar show a swapped
> shift. How shifts are to be kept and shown is in `docs/shifts.md`; the code does not do it yet. How long changes take us
> is in `docs/work.md`, how the tests run in `docs/testing.md`.
>
> ### Done when
>
> - `rota.json` keeps everyone who had a shift, as `docs/shifts.md` describes it, and a file written before this change is still read.
> - `node rota.js swap "2026-12-14 early" Ben` gives the shift to Ben; for a shift nobody has it prints `nobody has 2026-12-14 early` and exits 1.
> - `node rota.js page` shows a swapped shift as `Ben (for Ann)`.
> - `node rota.js calendar` shows a swapped shift as `Ben (for Ann)`, with the number of swaps as its `SEQUENCE`.
> - `holder()` is gone from `lib/store.js`, and nothing calls it.
> - `help/swap.md` says how to swap a shift and what the page and the calendar show after it.
> - `npm test` passes.
