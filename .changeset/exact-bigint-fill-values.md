---
"zarrita": patch
---

Read `int64` and `uint64` fill values past 2^53 exactly. They were rounded when the metadata was parsed, so a `uint64` fill value of 18446744073709551615 was read as 0.
