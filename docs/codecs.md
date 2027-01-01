# Codecs

Codecs turn the stored bytes of a chunk into an array and back. **zarrita**
finds each codec by the name in the array's metadata, in a registry that you can
add to.

## Built-in codecs

These codecs need no setup. The ones that use WebAssembly are loaded the first
time an array needs them.

- **Compression:** `blosc`, `gzip`, `lz4`, `zlib`, `zstd`
- **Array to bytes:** `bytes`, `json2`, `sharding_indexed`, `vlen-utf8`
- **Transforms and checksums:** `bitround`, `cast_value`, `crc32c`,
  `scale_offset`, `transpose`, `numcodecs.delta`, `numcodecs.shuffle`

If an array uses a codec that is not in the registry, reading it throws an
`UnknownCodecError` with the name of the codec.

## Community codecs

These packages are maintained outside of zarrita.

| Package                                                             | Codec              | Description                                                                                            |
| ------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------ |
| [`zarrita-pcodec`](https://github.com/catalystneuro/zarrita-pcodec) | `numcodecs.pcodec` | [Pcodec](https://github.com/pcodec/pcodec), lossless compression for numerical data. Reads and writes. |

To add yours, open a pull request that edits this page.

## Registering a codec

Add the codec to `zarr.registry` once, before you read any arrays. The key is the
codec's name in the metadata, and the value is a function that returns a promise
for the codec. With a dynamic `import`, the codec is only loaded when an array
needs it.

```ts
import * as zarr from "zarrita";

zarr.registry.set("numcodecs.pcodec", async () => {
  const { PcodecCodec } = await import("zarrita-pcodec");
  return PcodecCodec;
});
```

For Zarr v2 arrays, zarrita adds `numcodecs.` to the `id` of the compressor and
filters. A v2 compressor with the `id` `pcodec` is therefore looked up as
`numcodecs.pcodec`.

The registry also lets you replace a built-in codec, for example with an
implementation that uses an API of your runtime.

## Writing a codec

A codec is a class with a static `fromConfig` method. It receives the codec's
`configuration` from the metadata, and the data type and shape of the chunk. The
`kind` of the codec says what it converts:

| `kind`           | `encode`                    | `decode`                    |
| ---------------- | --------------------------- | --------------------------- |
| `array_to_array` | chunk → chunk               | chunk → chunk               |
| `array_to_bytes` | chunk → `Uint8Array`        | `Uint8Array` → chunk        |
| `bytes_to_bytes` | `Uint8Array` → `Uint8Array` | `Uint8Array` → `Uint8Array` |

A chunk is an object with `data`, `shape` and `stride`. Both methods can return a
promise.

This codec reverses the bytes of a chunk:

```ts
import * as zarr from "zarrita";

class ReverseCodec {
  kind = "bytes_to_bytes" as const;

  static fromConfig() {
    return new ReverseCodec();
  }

  encode(bytes: Uint8Array): Uint8Array {
    return bytes.slice().reverse();
  }

  decode(bytes: Uint8Array): Uint8Array {
    return bytes.slice().reverse();
  }
}

zarr.registry.set("example.reverse", async () => ReverseCodec);
```
