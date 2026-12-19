# orders

Imports orders from the files our partners send: `node import.js <format> <file>`.

Each format has a reader under `readers/`, today with a callback: `read(path, done)`. How a reader is written is in
[docs/readers.md](docs/readers.md); how the tests run, and how long, in [docs/testing.md](docs/testing.md).
