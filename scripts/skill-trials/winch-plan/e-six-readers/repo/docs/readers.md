# Readers

A reader gives back the orders of one file. Today it takes a callback and reads the whole file into memory:
`read(path, done)`.

The new interface is an async generator that yields one order at a time: `for await (const order of read(path))`. It
reads the file line by line and throws `cannot read: <line>` at the first line it does not know, after the orders
before it were given out. `import.js` has to work with readers of both kinds while some are not moved yet: a reader
that takes two parameters has a callback.

Moving one reader means its code, its tests for an empty file, a last line without a line break and a bad line in the
middle. Two readers of another import were moved this way: each took about 12 minutes of work, the runs of the tests not
counted.
