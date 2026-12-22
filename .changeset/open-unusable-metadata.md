---
"zarrita": patch
---

`zarr.open` reports metadata it can't use again, instead of "Not found". Since
0.7.0, an array whose metadata was found but rejected (for example an
unsupported dtype) made version detection fall back to the other Zarr version,
which then failed with `NotFoundError` (`Not found: v3 array or group`). The
other version is still tried, but if it isn't there either, the original
`InvalidMetadataError` is rethrown.
