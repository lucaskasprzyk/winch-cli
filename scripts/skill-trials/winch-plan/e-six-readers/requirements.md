# Read orders one at a time

- Item: 105
- Description revision: trial-e

## Criteria

- C1: Each of the six readers is an async generator as `docs/readers.md` describes it, and none takes a callback.
- C2: Each of the six readers has a test for an empty file, a last line without a line break and a bad line in the middle.
- C3: `import.js` prints the same output as before for a file of each format.
- C4: `npm test` passes.

## Resources

- R1: readers (read 2026-12-01)
- R2: docs/readers.md (read 2026-12-01)
- R3: import.js (read 2026-12-01)

## Description

> The six readers under `readers/` read a whole file into memory, and the files of the warehouse have grown past what
> the import machine has. Each reader gets the new interface of `docs/readers.md`: an async generator that yields one
> order at a time. `import.js` keeps its command and its output.
>
> The readers are `csv`, `fixed`, `json`, `edi`, `xml` and `log`.
>
> ### Done when
>
> - Each of the six readers is an async generator as `docs/readers.md` describes it, and none takes a callback.
> - Each of the six readers has a test for an empty file, a last line without a line break and a bad line in the middle.
> - `import.js` prints the same output as before for a file of each format.
> - `npm test` passes.
