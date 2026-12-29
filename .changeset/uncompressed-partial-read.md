---
"zarrita": minor
"@zarrita/storage": patch
---

**`get` reads only the part of an uncompressed chunk that it needs.**

An `array_to_bytes` codec can now implement an optional `decodePartial(getter, selection)` method. It receives a `ByteGetter` for the encoded chunk (`get` and `getRange`) and the selection, and decides which bytes to read.

The `bytes` codec implements it. When `bytes` is the only codec and the store supports `getRange`, `get` makes one range request for the rows of each chunk that a selection touches. If a selection stays within one row, the range also narrows along the next axis, and so on. This includes uncompressed chunks inside a shard. Chunks smaller than 1 MiB are still read whole.

Arrays with an extension that overrides `getChunk` still read every chunk through it. If a server ignores the range, the whole chunk is read. To support this, the error `FetchStore` throws for an ignored range is now named `RangeIgnoredError`.
