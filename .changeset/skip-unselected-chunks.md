---
"zarrita": patch
---

Visit only the chunks that contain a selected element. A slice with a step larger than the chunk no longer fetches or writes the chunks in between, and an empty slice or a dimension of length 0 gives an empty result instead of throwing "Input contains an empty iterator".
