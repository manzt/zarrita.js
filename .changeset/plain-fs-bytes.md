---
"@zarrita/storage": patch
---

Return plain `Uint8Array`s from `FileSystemStore` instead of Node `Buffer`s. `Buffer.slice` doesn't copy, so repeated reads of an uncompressed big-endian array through `withByteCaching` alternated between correct and incorrect values, and `withRangeCoalescing` gave wrong strings for uncompressed sharded arrays.
