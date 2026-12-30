---
"zarrita": minor
---

**`zarr.open` now tries v3 first.**

`zarr.open` is a convenience function for opening v2 and v3 datasets without specifying the format. As the Zarr ecosystem moves toward v3, we’ve updated the default detection order to prefer v3. Subsequent opens prefer the last format that worked on that store.

Most users can upgrade without changes. If both formats exist at the same path, `zarr.open` may now open a different node.

If you know the format, we recommend using `zarr.open.v2` or `zarr.open.v3` directly. For more control over detection, you can combine them in your own helper. For example, to always try v2 first:

```js
import * as zarr from "zarrita";

async function openV2First(location, options) {
  try {
    return await zarr.open.v2(location, options);
  } catch (err) {
    if (!zarr.isZarritaError(err, "NotFoundError", "InvalidMetadataError")) {
      throw err;
    }
    return zarr.open.v3(location, options);
  }
}
```
