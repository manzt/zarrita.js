import { describe, expect, it } from "vitest";

import * as zarr from "../src/index.js";

const MAX_UINT64 = 2n ** 64n - 1n;

function encode(text: string) {
  return new TextEncoder().encode(text);
}

/** A v3 array document with `fill` and `attributes` as literal JSON. */
function v3Array(dtype: string, fill: string, attributes = "{}") {
  return `{
    "zarr_format": 3, "node_type": "array", "shape": [2], "data_type": "${dtype}",
    "chunk_grid": { "name": "regular", "configuration": { "chunk_shape": [2] } },
    "chunk_key_encoding": { "name": "default", "configuration": { "separator": "/" } },
    "codecs": [{ "name": "bytes", "configuration": { "endian": "little" } }],
    "fill_value": ${fill}, "attributes": ${attributes}
  }`;
}

function v2Array(dtype: string, fill: string) {
  return `{
    "zarr_format": 2, "shape": [2], "chunks": [2], "dtype": "${dtype}", "order": "C",
    "compressor": null, "filters": null, "fill_value": ${fill}
  }`;
}

async function readFill(store: zarr.Readable, path = "/") {
  let arr = await zarr.open(zarr.root(store).resolve(path), { kind: "array" });
  let { data } = await zarr.get(arr);
  return {
    fillValue: arr.fillValue,
    first: (data as BigUint64Array)[0],
    attrs: arr.attrs,
  };
}

describe("fill values past 2^53", () => {
  it.each([
    ["uint64", "18446744073709551615", MAX_UINT64],
    ["int64", "-9223372036854775808", -(2n ** 63n)],
    ["int64", "9007199254740993", 9007199254740993n],
    ["int64", "-1", -1n],
  ])("reads a v3 %s fill value of %s", async (dtype, text, expected) => {
    let store = new Map([["/zarr.json", encode(v3Array(dtype, text))]]);
    expect(await readFill(store)).toMatchObject({
      fillValue: expected,
      first: expected,
    });
  });

  it("reads a v2 fill value", async () => {
    let store = new Map([["/.zarray", encode(v2Array("<u8", "18446744073709551615"))]]);
    expect(await readFill(store)).toMatchObject({
      fillValue: MAX_UINT64,
      first: MAX_UINT64,
    });
  });

  it("reads back the fill value that create wrote", async () => {
    let store = new Map<string, Uint8Array>();
    await zarr.create(store, {
      shape: [2],
      chunkShape: [2],
      dtype: "uint64",
      fillValue: MAX_UINT64,
    });
    expect((await readFill(store)).fillValue).toBe(MAX_UINT64);
  });

  it("reads fill values from consolidated metadata", async () => {
    let v3 = `{
      "zarr_format": 3, "node_type": "group", "attributes": {},
      "consolidated_metadata": {
        "kind": "inline", "must_understand": false,
        "metadata": { "a": ${v3Array("uint64", "18446744073709551615")} }
      }
    }`;
    let v2 = `{
      "zarr_consolidated_format": 1,
      "metadata": {
        ".zgroup": { "zarr_format": 2 },
        "a/.zarray": ${v2Array("<u8", "18446744073709551615")},
        "a/.zattrs": { "fill_value": 18446744073709551615 }
      }
    }`;
    for (let [key, text] of [
      ["/zarr.json", v3],
      ["/.zmetadata", v2],
    ]) {
      let store = await zarr.withConsolidatedMetadata(
        new Map([[key, encode(text)]]) as never,
      );
      expect(await readFill(store, "/a")).toMatchObject({ fillValue: MAX_UINT64 });
    }
  });

  it("keeps large integers elsewhere as numbers", async () => {
    let attributes = `{
      "fill_value": 18446744073709551615, "id": [12345678901234567890],
      "text": "\\"12345678901234567890\\" 12345678901234567890", "x": 0.12345678901234567890
    }`;
    let doc = v3Array("uint64", "18446744073709551615", attributes);
    let { fillValue, attrs } = await readFill(new Map([["/zarr.json", encode(doc)]]));
    expect(fillValue).toBe(MAX_UINT64);
    expect(attrs).toEqual(JSON.parse(attributes));
  });

  it("reads a large integer as a number for a float data type", async () => {
    let store = new Map([
      ["/zarr.json", encode(v3Array("float64", "100000000000000000000"))],
    ]);
    expect(await readFill(store)).toMatchObject({ fillValue: 1e20, first: 1e20 });
  });
});
