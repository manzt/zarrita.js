---
"zarrita": minor
"@zarrita/storage": patch
---

Read only the needed rows of uncompressed chunks. When an array's only codec is `bytes` (or it is a v2 array with no compressor, filters, or F order) and the store supports `getRange`, `get` fetches the rows of each chunk that a selection touches with one range request, instead of the whole chunk. An uncompressed chunk is stored in C order, so those rows are one contiguous run of bytes. Chunks smaller than 1 MiB are still read whole, and so are arrays whose `getChunk` is overridden by an extension or a subclass. If a server ignores the range, the whole chunk is read, as before. To support this, the error `FetchStore` throws for an ignored range is now named `RangeIgnoredError`.
