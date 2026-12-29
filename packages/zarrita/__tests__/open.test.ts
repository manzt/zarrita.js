import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";

import { Float16Array } from "@petamoriken/float16";
import {
  type AbsolutePath,
  type AsyncReadable,
  FileSystemStore,
  type RangeQuery,
  ZipFileStore,
} from "@zarrita/storage";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { InvalidMetadataError, NotFoundError } from "../src/errors.js";
import { root } from "../src/hierarchy.js";
import { get } from "../src/indexing/ops.js";
import { slice } from "../src/indexing/util.js";
import type { ArrayMetadata, ArrayMetadataV2 } from "../src/metadata.js";
import { open } from "../src/open.js";
import {
  BoolArray,
  ByteStringArray,
  StructArray,
  UnicodeStringArray,
} from "../src/typedarray.js";
import { jsonEncodeObject } from "../src/util.js";

function range(n: number) {
  return Array.from({ length: n }, (_, i) => i);
}

let __dirname = path.dirname(url.fileURLToPath(import.meta.url));

describe("open (v2 vs v3 priority)", () => {
  let v2Array: ArrayMetadataV2 = {
    zarr_format: 2,
    chunks: [2],
    shape: [4],
    compressor: null,
    dtype: "<i2",
    fill_value: 0,
    filters: null,
    order: "C",
  };
  let v3Array: ArrayMetadata = {
    zarr_format: 3,
    node_type: "array",
    data_type: "int32",
    shape: [4],
    chunk_grid: { name: "regular", configuration: { chunk_shape: [2] } },
    codecs: [],
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    fill_value: null,
    attributes: {},
  };

  function store_root() {
    let store = new Map<AbsolutePath, Uint8Array>();
    store.set("/v2/.zgroup", jsonEncodeObject({ zarr_format: 2 }));
    store.set("/v2/foo/.zarray", jsonEncodeObject(v2Array));
    store.set(
      "/v3/zarr.json",
      jsonEncodeObject({ zarr_format: 3, node_type: "group", attributes: {} }),
    );
    store.set("/v3/foo/zarr.json", jsonEncodeObject(v3Array));
    return root(store);
  }

  it("only requests zarr.json for the first v3 open", async () => {
    let loc = store_root();
    let get = vi.spyOn(loc.store, "get");
    await open(loc.resolve("v3"));
    expect(get.mock.calls.map(([key]) => key)).toEqual(["/v3/zarr.json"]);
  });

  it("prefers the last successful version over the most frequent one", async () => {
    let loc = store_root();
    await open(loc.resolve("v3"));
    await open(loc.resolve("v3/foo"));
    await open(loc.resolve("v2"));

    let get = vi.spyOn(loc.store, "get");
    await open(loc.resolve("v2/foo"), { kind: "array", attrs: false });
    await open(loc.resolve("v3"), { kind: "group", attrs: false });
    await open(loc.resolve("v3/foo"));
    expect(get.mock.calls.map(([key]) => key)).toEqual([
      "/v2/foo/.zarray",
      "/v3/.zgroup",
      "/v3/zarr.json",
      "/v3/foo/zarr.json",
    ]);
  });

  it("ignores failed opens when choosing the next version", async () => {
    let loc = store_root();
    await open.v2(loc.resolve("v2"));
    await expect(open.v3(loc.resolve("v3"), { kind: "array" })).rejects.toThrow(
      NotFoundError,
    );
    let get = vi.spyOn(loc.store, "get");
    await open(loc.resolve("v2/foo"), { attrs: false });
    expect(get.mock.calls.map(([key]) => key)).toEqual(["/v2/foo/.zarray"]);
  });

  it("falls back to v3 when v2 metadata is not valid JSON", async () => {
    let loc = store_root();
    await open.v2(loc.resolve("v2"));
    loc.store.set("/v3/.zattrs", new TextEncoder().encode("<html>Not Found</html>"));
    let node = await open(loc.resolve("v3"));
    expect(node.attrs).toStrictEqual({});
  });

  it("reports invalid v2 metadata when v3 is missing", async () => {
    let loc = store_root();
    await open.v2(loc.resolve("v2"));
    loc.store.set("/.zarray", jsonEncodeObject({ ...v2Array, dtype: "<c8" }));
    for (let options of [{}, { kind: "array" as const }]) {
      let err = await open(loc, options).catch((e) => e);
      expect(err).toBeInstanceOf(InvalidMetadataError);
      expect(err.message).toBe("Unsupported or unknown dtype: <c8");
    }
  });

  it("reports invalid v3 metadata unless v2 is usable", async () => {
    let loc = store_root();
    loc.store.set(
      "/zarr.json",
      jsonEncodeObject({ ...v3Array, data_type: "complex64" }),
    );
    let err = await open(loc).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidMetadataError);
    expect(err.message).toBe("Unknown or unsupported dataType: complex64");

    // Usable v2 metadata still wins over unusable v3 metadata.
    loc.store.set("/.zarray", jsonEncodeObject(v2Array));
    let arr = await open(loc, { kind: "array" });
    expect(arr.dtype).toBe("int16");
  });
});

describe("v2", () => {
  let store = root(
    new FileSystemStore(path.resolve(__dirname, "../../../fixtures/v2/data.zarr")),
  );

  describe("loads .zattrs", () => {
    it.each([
      [undefined, { answer: 42 }],
      [true, { answer: 42 }],
      [false, {}],
    ])("attrs: %j", async (attrs, expected) => {
      let group = await open.v2(store, { attrs });
      expect(group.attrs).toStrictEqual(expected);
    });
  });

  describe("1d.contiguous.i2", () => {
    it.each([
      "1d.contiguous.zlib.i2",
      "1d.contiguous.blosc.i2",
      "1d.contiguous.lz4.i2",
      "1d.contiguous.zstd.i2",
      "1d.contiguous.raw.i2",
    ])("%s", async (path) => {
      let arr = await open.v2(store.resolve(path), { kind: "array" });
      expect(await arr.getChunk([0])).toStrictEqual({
        data: new Int16Array([1, 2, 3, 4]),
        shape: [4],
        stride: [1],
      });
    });
  });

  it("1d.contiguous.i4", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.i4"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int32Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.u1", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.u1"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Uint8Array([255, 0, 255, 0]),
      shape: [4],
      stride: [1],
    });
  });

  describe("1d.contiguous.f4", () => {
    it.each(["1d.contiguous.f4.le", "1d.contiguous.f4.be"])("%s", async (path) => {
      let arr = await open.v2(store.resolve(path), { kind: "array" });
      expect(await arr.getChunk([0])).toStrictEqual({
        data: new Float32Array([-1000.5, 0, 1000.5, 0]),
        shape: [4],
        stride: [1],
      });
    });
  });

  it("1d.contiguous.f8", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.f8"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Float64Array([1.5, 2.5, 3.5, 4.5]),
      shape: [4],
      stride: [1],
    });
  });

  describe("1d.contiguous.U13", () => {
    it.each(["1d.contiguous.U13.le", "1d.contiguous.U13.le"])("%s", async (path) => {
      let arr = await open.v2(store.resolve(path), {
        kind: "array",
      });
      let chunk = await arr.getChunk([0]);
      expect(chunk.data).toBeInstanceOf(UnicodeStringArray);
      expect({ ...chunk, data: Array.from(chunk.data) }).toStrictEqual({
        data: ["a", "b", "cc", "d"],
        shape: [4],
        stride: [1],
      });
    });
  });

  it("1d.contiguous.U7", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.U7"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0]);
    expect(chunk.data).toBeInstanceOf(UnicodeStringArray);
    expect({ ...chunk, data: Array.from(chunk.data) }).toStrictEqual({
      data: ["a", "b", "cc", "d"],
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.S7", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.S7"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0]);
    expect(chunk.data).toBeInstanceOf(ByteStringArray);
    expect({ ...chunk, data: Array.from(chunk.data) }).toStrictEqual({
      data: ["a", "b", "cc", "d"],
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.b1", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.b1"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0]);
    expect(chunk.data).toBeInstanceOf(BoolArray);
    expect({ ...chunk, data: Array.from(chunk.data) }).toStrictEqual({
      data: [true, false, true, false],
      shape: [4],
      stride: [1],
    });
  });

  it("2d.contiguous.i2", async () => {
    let arr = await open.v2(store.resolve("/2d.contiguous.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0, 0])).toStrictEqual({
      data: new Int16Array([1, 2, 3, 4]),
      shape: [2, 2],
      stride: [2, 1],
    });
  });

  it("3d.contiguous.i2", async () => {
    let arr = await open.v2(store.resolve("/3d.contiguous.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0, 0, 0])).toStrictEqual({
      data: new Int16Array(range(27)),
      shape: [3, 3, 3],
      stride: [9, 3, 1],
    });
  });

  describe("1d.chunked.i2", async () => {
    let arr = await open.v2(store.resolve("/1d.chunked.i2"), {
      kind: "array",
    });
    it.each([
      [[0], [1, 2]],
      [[1], [3, 4]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [2],
        stride: [1],
      });
    });
  });

  describe("1d.chunked.ragged.i2", async () => {
    let arr = await open.v2(store.resolve("/1d.chunked.ragged.i2"), {
      kind: "array",
    });
    it.each([
      [[0], [1, 2]],
      [[1], [3, 4]],
      [[2], [5, 0]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [2],
        stride: [1],
      });
    });
  });

  describe("2d.chunked.i2", async () => {
    let arr = await open.v2(store.resolve("/2d.chunked.i2"), {
      kind: "array",
    });
    it.each([
      [[0, 0], [1]],
      [[0, 1], [2]],
      [[1, 0], [3]],
      [[1, 1], [4]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [1, 1],
        stride: [1, 1],
      });
    });
  });

  describe("2d.chunked.U7", async () => {
    let arr = await open.v2(store.resolve("/2d.chunked.U7"), {
      kind: "array",
    });
    it.each([
      [[0, 0], ["a"]],
      [[0, 1], ["b"]],
      [[1, 0], ["cc"]],
      [[1, 1], ["d"]],
    ])("getChunk(%j) -> %j", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk.data).toBeInstanceOf(UnicodeStringArray);
      expect({ ...chunk, data: Array.from(chunk.data) }).toStrictEqual({
        data: expected,
        shape: [1, 1],
        stride: [1, 1],
      });
    });
  });

  describe("2d.chunked.ragged.i2", async () => {
    let arr = await open.v2(store.resolve("/2d.chunked.ragged.i2"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0],
        [1, 2, 4, 5],
      ],
      [
        [0, 1],
        [3, 0, 6, 0],
      ],
      [
        [1, 0],
        [7, 8, 0, 0],
      ],
      [
        [1, 1],
        [9, 0, 0, 0],
      ],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [2, 2],
        stride: [2, 1],
      });
    });
  });

  describe("3d.chunked.i2", async () => {
    let arr = await open.v2(store.resolve("/3d.chunked.i2"), {
      kind: "array",
    });
    it.each([
      [[0, 0, 0], [0]],
      [[0, 0, 2], [2]],
      [[1, 1, 1], [13]],
      [[2, 2, 2], [26]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [1, 1, 1],
        stride: [1, 1, 1],
      });
    });
  });

  describe("3d.chunked.O", async () => {
    let arr = await open.v2(store.resolve("/3d.chunked.O"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0, 0],
        ["a", "aa"],
      ],
      [
        [1, 0, 0],
        ["b", "bb"],
      ],
      [
        [0, 1, 0],
        ["aaa", "aaaa"],
      ],
      [
        [1, 1, 0],
        ["bbb", "bbbb"],
      ],
    ])("getChunk(%j) -> %j", async (index, expected) => {
      expect(await arr.getChunk(index)).toStrictEqual({
        data: expected,
        shape: [1, 1, 2],
        stride: [2, 2, 1],
      });
    });
  });

  describe("3d.chunked.mixed.i2.C", async () => {
    let arr = await open.v2(store.resolve("/3d.chunked.mixed.i2.C"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0, 0],
        [0, 3, 6, 9, 12, 15, 18, 21, 24],
      ],
      [
        [0, 0, 1],
        [1, 4, 7, 10, 13, 16, 19, 22, 25],
      ],
      [
        [0, 0, 2],
        [2, 5, 8, 11, 14, 17, 20, 23, 26],
      ],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [3, 3, 1],
        stride: [3, 1, 1],
      });
    });
  });

  describe("3d.chunked.mixed.i2.F", async () => {
    let arr = await open.v2(store.resolve("/3d.chunked.mixed.i2.F"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0, 0],
        [0, 9, 18, 3, 12, 21, 6, 15, 24],
      ],
      [
        [0, 0, 1],
        [1, 10, 19, 4, 13, 22, 7, 16, 25],
      ],
      [
        [0, 0, 2],
        [2, 11, 20, 5, 14, 23, 8, 17, 26],
      ],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [3, 3, 1],
        stride: [1, 3, 9],
      });
    });
  });

  it("1d.contiguous.shuffle.i2", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.shuffle.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int16Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.delta.i2", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.delta.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int16Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.delta.shuffle.i2", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.delta.shuffle.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int16Array([10, 20, 30, 40]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.bitround.f4", async () => {
    // Regression for https://github.com/manzt/zarrita.js/issues/415:
    // the v2 `bitround` filter id is normalized to `numcodecs.bitround`
    // on read, which must resolve in the default codec registry.
    let arr = await open.v2(store.resolve("/1d.contiguous.bitround.f4"), {
      kind: "array",
    });
    assert(arr.is("float32"));
    // Input [1.1, 2.2, 3.3, 4.4] bit-rounded with keepbits=3.
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Float32Array([1.125, 2.25, 3.25, 4.5]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.json2.O", async () => {
    // v2 `json2` object codec: id is normalized to `numcodecs.json2` and
    // must resolve in the default codec registry.
    let arr = await open.v2(store.resolve("/1d.contiguous.json2.O"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0]);
    expect(chunk.data).toStrictEqual(["foo", "bar", "baz", "qux"]);
    expect(chunk.shape).toStrictEqual([4]);
  });

  it("1d.contiguous.fixedscaleoffset.f4", async () => {
    // numcodecs FixedScaleOffset is translated on read into the v3
    // `scale_offset` + `cast_value` codec pair. The array is stored as
    // int16 on disk but exposed to the user as float32. Original values
    // [1000.0, 1000.1, 1000.2, 1000.3] encode to int16 [0, 1, 2, 3] and
    // decode back.
    let arr = await open.v2(store.resolve("/1d.contiguous.fixedscaleoffset.f4"), {
      kind: "array",
    });
    assert(arr.is("float32"));
    let chunk = await arr.getChunk([0]);
    expect(chunk.shape).toStrictEqual([4]);
    // float32 precision at 1000.x is ~1e-4; use `toBeCloseTo` digits=3.
    expect(chunk.data[0]).toBeCloseTo(1000.0, 3);
    expect(chunk.data[1]).toBeCloseTo(1000.1, 3);
    expect(chunk.data[2]).toBeCloseTo(1000.2, 3);
    expect(chunk.data[3]).toBeCloseTo(1000.3, 3);
  });

  it("opens group from root", async () => {
    let grp = await open(store, { kind: "group" });
    expect(grp.path).toBe("/");
  });

  it("throws when group is not found", async () => {
    let try_open = () => open.v2(store.resolve("/not/a/group"), { kind: "group" });
    await expect(try_open).rejects.toThrowError(NotFoundError);
    await expect(try_open).rejects.toThrowErrorMatchingInlineSnapshot(
      "[NotFoundError: Not found: v2 group]",
    );
  });

  describe("opens array from group", async () => {
    let grp = await open.v2(store, { kind: "group" });
    it.each(["/1d.chunked.i2", "1d.chunked.i2"])("%s", async (path) => {
      let a = await open.v2(grp.resolve(path), { kind: "array" });
      expect(a.path).toBe("/1d.chunked.i2");
    });
  });

  it("exposes fillValue on array", async () => {
    let arr = await open.v2(store.resolve("/1d.contiguous.i4"), {
      kind: "array",
    });
    expect(arr.fillValue).toBe(0);
  });
});

describe("fillValue with IEEE 754 special values", () => {
  function v2_store(fill_value: unknown) {
    let enc = new TextEncoder();
    let store = new Map<string, Uint8Array>();
    store.set(
      "/.zarray" as AbsolutePath,
      enc.encode(
        JSON.stringify({
          zarr_format: 2,
          chunks: [2],
          shape: [4],
          compressor: null,
          dtype: "<f4",
          fill_value,
          filters: null,
          order: "C",
        }),
      ),
    );
    return store;
  }

  it.each([
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
  ])("v2: %s", async (json_value, expected) => {
    let arr = await open.v2(root(v2_store(json_value)), { kind: "array" });
    expect(arr.fillValue).toBe(expected);
  });
});

describe("v3", async () => {
  let store = root(
    new FileSystemStore(path.resolve(__dirname, "../../../fixtures/v3/data.zarr")),
  );

  let zip_buffer = await fs.readFile(
    path.resolve(__dirname, "../../../fixtures/v3/data.zipped_from_within.zarr.zip"),
  );
  let blob = new Blob([zip_buffer], { type: "application/zip" });
  let zip_store = root(ZipFileStore.fromBlob(blob));

  describe("supports spaces in key paths", async () => {
    it("can be opened from FileSystemStore", async () => {
      let grp = await open.v3(store.resolve("/my group with spaces"), {
        kind: "group",
      });
      expect(grp.attrs).toStrictEqual({
        description: "A group with spaces in the name",
      });
    });
    it("can be opened from ZipFileStore", async () => {
      let grp = await open.v3(zip_store.resolve("/my group with spaces"), {
        kind: "group",
      });
      expect(grp.attrs).toStrictEqual({
        description: "A group with spaces in the name",
      });
    });
  });

  describe("1d.contiguous.i2", async () => {
    it.each([
      "1d.contiguous.gzip.i2",
      "1d.contiguous.blosc.i2",
      "1d.contiguous.raw.i2",
    ])("%s", async (path) => {
      let arr = await open.v3(store.resolve(path), { kind: "array" });
      expect(await arr.getChunk([0])).toStrictEqual({
        data: new Int16Array([1, 2, 3, 4]),
        shape: [4],
        stride: [1],
      });
    });
  });

  it("1d.contiguous.i4", async () => {
    let arr = await open.v3(store.resolve("/1d.contiguous.i4"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int32Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.delta.i4", async () => {
    let arr = await open.v3(store.resolve("/1d.contiguous.delta.i4"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int32Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("3d.contiguous.delta.i4.mixed", async () => {
    // TransposeCodec([1,0,2]) swaps first two axes via stride metadata.
    // stride [3,9,1] means arr[i,j,k] = data[3*i + 9*j + k], correctly reconstructing arange(27).
    const expectedData = new Int32Array(27);
    let n = 0;
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        for (let k = 0; k < 3; k++) {
          expectedData[i * 3 + j * 9 + k] = n++;
        }
      }
    }
    let arr = await open.v3(store.resolve("/3d.contiguous.delta.i4.mixed"), {
      kind: "array",
    });

    expect(await arr.getChunk([0, 0, 0])).toStrictEqual({
      data: expectedData,
      shape: [3, 3, 3],
      stride: [3, 9, 1],
    });
  });

  it("3d.contiguous.transpose.i4", async () => {
    // The order [2, 0, 1] is not its own inverse. If `decode` used the
    // inverse order, it would give the stride [1, 8, 2] and read the wrong
    // element at each coordinate. zarr-python wrote these bytes. Thus this
    // test holds zarrita to the format and not only to its own writes.
    let arr = await open.v3(store.resolve("/3d.contiguous.transpose.i4"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0, 0, 0]);
    expect(chunk.stride).toStrictEqual([3, 1, 6]);

    // Read each coordinate through the stride. Element (i,j,k) is
    // 12i + 4j + k.
    let { data, stride } = chunk as { data: Int32Array; stride: number[] };
    let values: number[] = [];
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 3; j++) {
        for (let k = 0; k < 4; k++) {
          values.push(data[i * stride[0] + j * stride[1] + k * stride[2]]);
        }
      }
    }
    expect(values).toStrictEqual([...globalThis.Array(24).keys()]);
  });

  it("1d.contiguous.u1", async () => {
    let arr = await open.v3(store.resolve("/1d.contiguous.u1"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Uint8Array([255, 0, 255, 0]),
      shape: [4],
      stride: [1],
    });
  });

  describe("1d.contiguous.f2", () => {
    describe("with Float16Array", () => {
      beforeAll(() => {
        vi.stubGlobal("Float16Array", globalThis.Float16Array ?? Float16Array);
      });
      afterAll(() => {
        vi.unstubAllGlobals();
      });
      it("1d.contiguous.f2.le", async () => {
        let arr = await open.v3(store.resolve("1d.contiguous.f2.le"), {
          kind: "array",
        });
        expect(await arr.getChunk([0])).toStrictEqual({
          data: new (globalThis.Float16Array ?? Float16Array)([-1000.5, 0, 1000.5, 0]),
          shape: [4],
          stride: [1],
        });
      });
    });
    describe("without Float16Array", () => {
      beforeAll(() => {
        vi.stubGlobal("Float16Array", undefined);
      });
      afterAll(() => {
        vi.unstubAllGlobals();
      });
      it("1d.contiguous.f2.le", async () => {
        await expect(() =>
          open.v3(store.resolve("1d.contiguous.f2.le"), { kind: "array" }),
        ).rejects.toThrowError();
      });
    });
  });

  describe("1d.contiguous.f4", () => {
    it.each(["1d.contiguous.f4.le", "1d.contiguous.f4.be"])("%s", async (path) => {
      let arr = await open.v3(store.resolve(path), { kind: "array" });
      expect(await arr.getChunk([0])).toStrictEqual({
        data: new Float32Array([-1000.5, 0, 1000.5, 0]),
        shape: [4],
        stride: [1],
      });
    });
  });

  it("1d.contiguous.f8", async () => {
    let arr = await open.v3(store.resolve("/1d.contiguous.f8"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Float64Array([1.5, 2.5, 3.5, 4.5]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.b1", async () => {
    let arr = await open.v3(store.resolve("/1d.contiguous.b1"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0]);
    expect(chunk.data).toBeInstanceOf(BoolArray);
    expect({ ...chunk, data: Array.from(chunk.data) }).toStrictEqual({
      data: [true, false, true, false],
      shape: [4],
      stride: [1],
    });
  });

  it("2d.contiguous.i2", async () => {
    let arr = await open.v3(store.resolve("/2d.contiguous.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0, 0])).toStrictEqual({
      data: new Int16Array([1, 2, 3, 4]),
      shape: [2, 2],
      stride: [2, 1],
    });
  });

  it("3d.contiguous.i2", async () => {
    let arr = await open.v3(store.resolve("/3d.contiguous.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0, 0, 0])).toStrictEqual({
      data: new Int16Array(range(27)),
      shape: [3, 3, 3],
      stride: [9, 3, 1],
    });
  });

  describe("1d.chunked.i2", async () => {
    let arr = await open.v3(store.resolve("/1d.chunked.i2"), {
      kind: "array",
    });
    it.each([
      [[0], [1, 2]],
      [[1], [3, 4]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [2],
        stride: [1],
      });
    });
  });

  describe("1d.chunked.ragged.i2", async () => {
    let arr = await open.v3(store.resolve("/1d.chunked.ragged.i2"), {
      kind: "array",
    });
    it.each([
      [[0], [1, 2]],
      [[1], [3, 4]],
      [[2], [5, 0]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [2],
        stride: [1],
      });
    });
  });

  describe("2d.chunked.i2", async () => {
    let arr = await open.v3(store.resolve("/2d.chunked.i2"), {
      kind: "array",
    });
    it.each([
      [[0, 0], [1]],
      [[0, 1], [2]],
      [[1, 0], [3]],
      [[1, 1], [4]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [1, 1],
        stride: [1, 1],
      });
    });
  });

  describe("2d.chunked.ragged.i2", async () => {
    let arr = await open.v3(store.resolve("/2d.chunked.ragged.i2"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0],
        [1, 2, 4, 5],
      ],
      [
        [0, 1],
        [3, 0, 6, 0],
      ],
      [
        [1, 0],
        [7, 8, 0, 0],
      ],
      [
        [1, 1],
        [9, 0, 0, 0],
      ],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [2, 2],
        stride: [2, 1],
      });
    });
  });

  describe("3d.chunked.i2", async () => {
    let arr = await open.v3(store.resolve("/3d.chunked.i2"), {
      kind: "array",
    });
    it.each([
      [[0, 0, 2], [2]],
      [[1, 1, 1], [13]],
      [[2, 2, 2], [26]],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [1, 1, 1],
        stride: [1, 1, 1],
      });
    });
  });

  describe("3d.chunked.mixed.i2.C", async () => {
    let arr = await open.v3(store.resolve("/3d.chunked.mixed.i2.C"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0, 0],
        [0, 3, 6, 9, 12, 15, 18, 21, 24],
      ],
      [
        [0, 0, 1],
        [1, 4, 7, 10, 13, 16, 19, 22, 25],
      ],
      [
        [0, 0, 2],
        [2, 5, 8, 11, 14, 17, 20, 23, 26],
      ],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [3, 3, 1],
        stride: [3, 1, 1],
      });
    });
  });

  describe("3d.chunked.mixed.i2.F", async () => {
    let arr = await open.v3(store.resolve("/3d.chunked.mixed.i2.F"), {
      kind: "array",
    });
    it.each([
      [
        [0, 0, 0],
        [0, 9, 18, 3, 12, 21, 6, 15, 24],
      ],
      [
        [0, 0, 1],
        [1, 10, 19, 4, 13, 22, 7, 16, 25],
      ],
      [
        [0, 0, 2],
        [2, 11, 20, 5, 14, 23, 8, 17, 26],
      ],
    ])("getChunk(%j) -> Int16Array(%j)", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: new Int16Array(expected),
        shape: [3, 3, 1],
        stride: [1, 3, 9],
      });
    });
  });

  it("opens group from root", async () => {
    let grp = await open.v3(store, { kind: "group" });
    expect(grp.path).toBe("/");
  });

  it("throws when group not found", async () => {
    const try_open = () => open.v3(store.resolve("/not/a/group"), { kind: "group" });
    await expect(try_open).rejects.toThrowError(NotFoundError);
    await expect(try_open).rejects.toThrowErrorMatchingInlineSnapshot(
      "[NotFoundError: Not found: v3 array or group]",
    );
  });

  describe("opens array from group", async () => {
    let grp = await open.v3(store, { kind: "group" });
    it.each(["/1d.chunked.i2", "1d.chunked.i2"])("%s", async (path) => {
      let a = await open.v3(grp.resolve(path), { kind: "array" });
      expect(a.path).toBe("/1d.chunked.i2");
    });
  });

  it("1d.contiguous.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("1d.contiguous.compressed.sharded.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int16Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.compressed.sharded.i4", async () => {
    let arr = await open.v3(store.resolve("1d.contiguous.compressed.sharded.i4"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int32Array([1, 2, 3, 4]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.compressed.sharded.u1", async () => {
    let arr = await open.v3(store.resolve("1d.contiguous.compressed.sharded.u1"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Uint8Array([255, 0, 255, 0]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.compressed.sharded.f4", async () => {
    let arr = await open.v3(store.resolve("1d.contiguous.compressed.sharded.f4"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Float32Array([-1000.5, 0, 1000.5, 0]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.compressed.sharded.f8", async () => {
    let arr = await open.v3(store.resolve("1d.contiguous.compressed.sharded.f8"), {
      kind: "array",
    });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Float64Array([1.5, 2.5, 3.5, 4.5]),
      shape: [4],
      stride: [1],
    });
  });

  it("1d.contiguous.compressed.sharded.b1", async () => {
    let arr = await open.v3(store.resolve("1d.contiguous.compressed.sharded.b1"), {
      kind: "array",
    });
    let chunk = await arr.getChunk([0]);
    expect({
      ...chunk,
      data: Array.from(chunk.data),
    }).toStrictEqual({
      data: [true, false, true, false],
      shape: [4],
      stride: [1],
    });
  });

  describe("1d.chunked.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("1d.chunked.compressed.sharded.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [number], value: number]>([
      [[0], 1],
      [[1], 2],
      [[2], 3],
      [[3], 4],
    ])("getChunk(%j) -> Int16Array([%i])", async (chunk_coord, expected) => {
      expect(await arr.getChunk(chunk_coord)).toStrictEqual({
        data: new Int16Array([expected]),
        shape: [1],
        stride: [1],
      });
    });
  });

  it("1d.chunked.compressed.sharded.start.i2", async () => {
    let ranges: RangeQuery[] = [];
    let base = store.store;
    let spy_store = {
      get: (key: AbsolutePath) => base.get(key),
      getRange: (key: AbsolutePath, range: RangeQuery) => {
        ranges.push(range);
        return base.getRange(key, range);
      },
    };
    let arr = await open.v3(
      root(spy_store).resolve("1d.chunked.compressed.sharded.start.i2"),
      {
        kind: "array",
      },
    );
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Int16Array([1]),
      shape: [1],
      stride: [1],
    });
    expect(await arr.getChunk([1])).toStrictEqual({
      data: new Int16Array([2]),
      shape: [1],
      stride: [1],
    });
    // The shard index is read from the start of the shard, not its suffix.
    expect(ranges[0]).toHaveProperty("offset", 0);
    expect(ranges[0]).not.toHaveProperty("suffixLength");
  });

  describe("1d.chunked.filled.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("1d.chunked.filled.compressed.sharded.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [number], value: number]>([
      [[0], 1],
      [[1], 2],
      [[2], 0],
      [[3], 0],
    ])("getChunk(%j) -> Int16Array([%i])", async (chunk_coord, expected) => {
      expect(await arr.getChunk(chunk_coord)).toStrictEqual({
        data: new Int16Array([expected]),
        shape: [1],
        stride: [1],
      });
    });
  });

  describe("2d.contiguous.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("2d.chunked.compressed.sharded.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [i: number, j: number], value: number]>([
      [[0, 0], 1],
      [[0, 1], 2],
      [[0, 2], 3],
      [[0, 3], 4],
      [[1, 0], 5],
      [[1, 1], 6],
      [[1, 2], 7],
      [[1, 3], 8],
      [[2, 0], 9],
      [[2, 1], 10],
      [[2, 2], 11],
      [[2, 3], 12],
      [[3, 0], 13],
      [[3, 1], 14],
      [[3, 2], 15],
      [[3, 3], 16],
    ])("getChunk(%j) -> Int16Array([%i])", async (chunk_coords, expected) => {
      expect(await arr.getChunk(chunk_coords)).toStrictEqual({
        data: new Int16Array([expected]),
        shape: [1, 1],
        stride: [1, 1],
      });
    });
  });

  describe("2d.chunked.compressed.sharded.filled.i2", async () => {
    let arr = await open.v3(store.resolve("2d.chunked.compressed.sharded.filled.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [number, number], value: number]>([
      [[0, 0], 0],
      [[0, 1], 1],
      [[0, 2], 2],
      [[0, 3], 3],
      [[1, 0], 4],
      [[1, 1], 5],
      [[1, 2], 6],
      [[1, 3], 7],
      [[2, 0], 8],
      [[2, 1], 9],
      [[2, 2], 10],
      [[2, 3], 11],
      [[3, 0], 12],
      [[3, 1], 13],
      [[3, 2], 14],
      [[3, 3], 15],
    ])("getChunk(%j) -> Int32Array([%i])", async (chunk_coord, expected) => {
      expect(await arr.getChunk(chunk_coord)).toStrictEqual({
        data: new Int16Array([expected]),
        shape: [1, 1],
        stride: [1, 1],
      });
    });
  });

  describe("2d.chunked.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("2d.chunked.compressed.sharded.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [number, number], value: number]>([
      [[0, 0], 1],
      [[0, 1], 2],
      [[0, 2], 3],
      [[0, 3], 4],
      [[1, 0], 5],
      [[1, 1], 6],
      [[1, 2], 7],
      [[1, 3], 8],
      [[2, 0], 9],
      [[2, 1], 10],
      [[2, 2], 11],
      [[2, 3], 12],
      [[3, 0], 13],
      [[3, 1], 14],
      [[3, 2], 15],
      [[3, 3], 16],
    ])("getChunk(%j) -> Int32Array([%i])", async (chunk_coord, expected) => {
      expect(await arr.getChunk(chunk_coord)).toStrictEqual({
        data: new Int16Array([expected]),
        shape: [1, 1],
        stride: [1, 1],
      });
    });
  });

  it("3d.contiguous.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("3d.contiguous.compressed.sharded.i2"), {
      kind: "array",
    });
    expect(await arr.getChunk([0, 0, 0])).toStrictEqual({
      data: new Int16Array(Array.from({ length: 27 }, (_, i) => i)),
      shape: [3, 3, 3],
      stride: [9, 3, 1],
    });
  });

  describe("3d.chunked.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("3d.chunked.compressed.sharded.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [number, number, number], value: number]>([
      [[0, 0, 0], 0],
      [[1, 0, 1], 17],
      [[2, 0, 0], 32],
      [[1, 1, 1], 21],
      [[1, 3, 2], 30],
      [[3, 3, 3], 63],
    ])("getChunk(%j) –> Int16Array([%i])", async (chunk_coords, expected) => {
      expect(await arr.getChunk(chunk_coords)).toStrictEqual({
        data: new Int16Array([expected]),
        shape: [1, 1, 1],
        stride: [1, 1, 1],
      });
    });
  });

  describe("3d.chunked.mixed.compressed.sharded.i2", async () => {
    let arr = await open.v3(store.resolve("3d.chunked.mixed.compressed.sharded.i2"), {
      kind: "array",
    });
    it.each<[chunk_coord: [number, number, number], value: number[]]>([
      [
        [0, 0, 0],
        [0, 3, 6, 9, 12, 15, 18, 21, 24],
      ],
      [
        [0, 0, 1],
        [1, 4, 7, 10, 13, 16, 19, 22, 25],
      ],
      [
        [0, 0, 2],
        [2, 5, 8, 11, 14, 17, 20, 23, 26],
      ],
    ])("getChunk(%j) -> Int16Array([%i])", async (chunk_coord, expected) => {
      expect(await arr.getChunk(chunk_coord)).toStrictEqual({
        data: new Int16Array(expected),
        shape: [3, 3, 1],
        stride: [3, 1, 1],
      });
    });
  });

  describe("struct", () => {
    let fields = [
      { name: "id", data_type: "int32" },
      { name: "flag", data_type: "bool" },
      { name: "value", data_type: "float64" },
      { name: "big", data_type: "int64" },
      {
        name: "label",
        data_type: {
          name: "fixed_length_utf32",
          configuration: { length_bytes: 12 },
        },
      },
      {
        name: "tag",
        data_type: {
          name: "null_terminated_bytes",
          configuration: { length_bytes: 4 },
        },
      },
      {
        name: "point",
        data_type: {
          name: "struct",
          configuration: {
            fields: [
              { name: "x", data_type: "float32" },
              { name: "y", data_type: "float32" },
            ],
          },
        },
      },
    ];
    let records = [
      {
        id: 1,
        flag: true,
        value: 1.5,
        big: 2n ** 40n,
        label: "ab",
        tag: "xy",
        point: { x: 1, y: 2 },
      },
      {
        id: 2,
        flag: false,
        value: -2.5,
        big: -5n,
        label: "cd\u00e9",
        tag: "wxyz",
        point: { x: 3, y: 4 },
      },
      {
        id: 3,
        flag: true,
        value: Number.NaN,
        big: 7n,
        label: "",
        tag: "",
        point: { x: 5, y: 6 },
      },
    ];
    // zarr-python's default: zero for numbers, and "0" for strings.
    let fill = {
      id: 0,
      flag: false,
      value: 0,
      big: 0n,
      label: "0",
      tag: "0",
      point: { x: 0, y: 0 },
    };

    // The same records as `struct`, little- and big-endian, and under
    // `structured`, the name and metadata from before it was registered.
    describe.each([
      "1d.chunked.struct",
      "1d.chunked.struct.be",
      "1d.chunked.structured",
    ])("%s", async (name) => {
      let arr = await open.v3(store.resolve(`/${name}`), { kind: "array" });

      it("has correct metadata", () => {
        expect(arr.dtype).toStrictEqual({
          name: "struct",
          configuration: { fields },
        });
        expect(arr.is("struct")).toBe(true);
        expect(arr.is("number")).toBe(false);
        expect(arr.is("string")).toBe(false);
        expect(arr.shape).toStrictEqual([5]);
        expect(arr.chunks).toStrictEqual([2]);
      });

      it("reads a chunk", async () => {
        assert(arr.is("struct"));
        let chunk = await arr.getChunk([0]);
        expect(chunk.data).toBeInstanceOf(StructArray);
        expect(chunk.data.BYTES_PER_ELEMENT).toBe(45);
        expect(Array.from(chunk.data)).toStrictEqual(records.slice(0, 2));
        expect(chunk.shape).toStrictEqual([2]);
        expect(chunk.stride).toStrictEqual([1]);
      });

      it("reads the whole array, with the fill value where nothing was written", async () => {
        let { data, shape } = await get(arr);
        expect(shape).toStrictEqual([5]);
        // The second chunk holds one record that was written and one
        // that was not. The third chunk was never stored.
        expect(Array.from(data)).toStrictEqual([...records, fill, fill]);
      });

      it("reads a slice and a single record", async () => {
        let { data, shape } = await get(arr, [slice(1, 3)]);
        expect(shape).toStrictEqual([2]);
        expect(Array.from(data)).toStrictEqual(records.slice(1, 3));
        expect(await get(arr, [1])).toStrictEqual(records[1]);
        expect(await get(arr, [4])).toStrictEqual(fill);
      });
    });

    it("refuses other data types that are objects, with a reason", async () => {
      let metadata = {
        zarr_format: 3,
        node_type: "array",
        shape: [2],
        data_type: {
          name: "numpy.datetime64",
          configuration: { unit: "s", scale_factor: 1 },
        },
        chunk_grid: { name: "regular", configuration: { chunk_shape: [2] } },
        chunk_key_encoding: { name: "default" },
        fill_value: 0,
        codecs: [{ name: "bytes", configuration: { endian: "little" } }],
        attributes: {},
      };
      let memStore = new Map<AbsolutePath, Uint8Array>([
        ["/zarr.json", new TextEncoder().encode(JSON.stringify(metadata))],
      ]);
      await expect(open.v3(root(memStore), { kind: "array" })).rejects.toThrow(
        'Unknown or unsupported dataType: {"name":"numpy.datetime64"',
      );
    });

    describe("2d.chunked.compressed.struct", async () => {
      let arr = await open.v3(store.resolve("/2d.chunked.compressed.struct"), {
        kind: "array",
      });
      let written = (i: number, j: number) => ({ a: 10 * i + j, b: i + j / 4 });
      let fill = { a: 7, b: Number.NaN };

      it("reads the whole array", async () => {
        let { data, shape, stride } = await get(arr);
        expect(shape).toStrictEqual([3, 4]);
        expect(stride).toStrictEqual([4, 1]);
        expect(Array.from(data)).toStrictEqual([
          written(0, 0),
          written(0, 1),
          written(0, 2),
          fill,
          written(1, 0),
          written(1, 1),
          written(1, 2),
          fill,
          fill,
          fill,
          fill,
          fill,
        ]);
      });

      it("reads a selection across chunks", async () => {
        let { data, shape } = await get(arr, [slice(0, 2), slice(1, 3)]);
        expect(shape).toStrictEqual([2, 2]);
        expect(Array.from(data)).toStrictEqual([
          written(0, 1),
          written(0, 2),
          written(1, 1),
          written(1, 2),
        ]);
        expect(await get(arr, [null, 2])).toMatchObject({ shape: [3] });
        expect(await get(arr, [1, 2])).toStrictEqual(written(1, 2));
      });
    });
  });

  describe("1d.contiguous.string.vlen", async () => {
    let arr = await open.v3(store.resolve("/1d.contiguous.string.vlen"), {
      kind: "array",
    });

    it("has correct metadata", () => {
      expect(arr.dtype).toBe("string");
      expect(arr.shape).toEqual([4]);
    });

    it("reads string data", async () => {
      let chunk = await arr.getChunk([0]);
      expect(chunk).toStrictEqual({
        data: ["hello", "world", "zarr", "v3"],
        shape: [4],
        stride: [1],
      });
    });
  });

  describe("1d.chunked.string.vlen", async () => {
    let arr = await open.v3(store.resolve("/1d.chunked.string.vlen"), {
      kind: "array",
    });

    it.each([
      [[0], ["a", "bb"]],
      [[1], ["ccc", "dddd"]],
    ])("getChunk(%j) -> %j", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: expected,
        shape: [2],
        stride: [1],
      });
    });
  });

  describe("2d.chunked.string.vlen", async () => {
    let arr = await open.v3(store.resolve("/2d.chunked.string.vlen"), {
      kind: "array",
    });

    it.each([
      [
        [0, 0],
        ["hello", "world"],
      ],
      [
        [1, 0],
        ["foo", "bar"],
      ],
    ])("getChunk(%j) -> %j", async (index, expected) => {
      let chunk = await arr.getChunk(index);
      expect(chunk).toStrictEqual({
        data: expected,
        shape: [1, 2],
        stride: [2, 1],
      });
    });
  });

  describe("string edge cases", () => {
    it("handles empty strings", async () => {
      let arr = await open.v3(store.resolve("/1d.string.empty"), {
        kind: "array",
      });
      let chunk = await arr.getChunk([0]);
      expect(chunk.data).toEqual(["", "test", ""]);
    });

    it("handles unicode characters", async () => {
      let arr = await open.v3(store.resolve("/1d.string.unicode"), {
        kind: "array",
      });
      let chunk = await arr.getChunk([0]);
      expect(chunk.data).toEqual(["hello", "世界", "🚀🎉", "Ñoño"]);
    });
  });

  it("deduplicates concurrent shard index fetches", async () => {
    let fs_store = new FileSystemStore(
      path.resolve(__dirname, "../../../fixtures/v3/data.zarr"),
    );
    let spy = vi.spyOn(fs_store, "getRange");
    // 2d.chunked.compressed.sharded.i2: shape [4,4], shard [2,2], inner [1,1]
    // chunks [0,0],[0,1],[1,0],[1,1] are all in shard c/0/0
    let arr = await open.v3(
      root(fs_store).resolve("2d.chunked.compressed.sharded.i2"),
      {
        kind: "array",
      },
    );
    spy.mockClear();
    // Read 4 chunks from the same shard concurrently
    let results = await Promise.all([
      arr.getChunk([0, 0]),
      arr.getChunk([0, 1]),
      arr.getChunk([1, 0]),
      arr.getChunk([1, 1]),
    ]);
    expect(results[0].data).toStrictEqual(new Int16Array([1]));
    expect(results[1].data).toStrictEqual(new Int16Array([2]));
    expect(results[2].data).toStrictEqual(new Int16Array([5]));
    expect(results[3].data).toStrictEqual(new Int16Array([6]));
    // Count suffix range requests (shard index fetches)
    let suffix_calls = spy.mock.calls.filter(
      (call) => call[1] && "suffixLength" in call[1],
    );
    expect(suffix_calls).toHaveLength(1);
    spy.mockRestore();
  });

  it("evicts cached shard index on fetch failure and retries", async () => {
    let fs_store = new FileSystemStore(
      path.resolve(__dirname, "../../../fixtures/v3/data.zarr"),
    );
    if (!fs_store.getRange) throw new Error("FileSystemStore must support getRange");
    let original = fs_store.getRange.bind(fs_store);
    let call_count = 0;
    vi.spyOn(fs_store, "getRange").mockImplementation((key, range) => {
      call_count++;
      // Fail the first suffix range request (shard index), pass the rest
      if (call_count === 1 && range && "suffixLength" in range) {
        return Promise.reject(new Error("transient network error"));
      }
      return original(key, range);
    });
    let arr = await open.v3(
      root(fs_store).resolve("2d.chunked.compressed.sharded.i2"),
      {
        kind: "array",
      },
    );
    call_count = 0;
    // First read should fail
    await expect(arr.getChunk([0, 0])).rejects.toThrow("transient network error");
    // Retry should succeed (cache evicted the failed Promise)
    let chunk = await arr.getChunk([0, 0]);
    expect(chunk.data).toStrictEqual(new Int16Array([1]));
  });

  describe("sharded arrays from ZipFileStore (uncompressed)", async () => {
    let uncompressed_zip_buffer = await fs.readFile(
      path.resolve(__dirname, "../../../fixtures/v3/data.uncompressed.zarr.zip"),
    );
    let blob = new Blob([uncompressed_zip_buffer], { type: "application/zip" });
    let uncompressed_zip_store = root(ZipFileStore.fromBlob(blob));

    it("reads 1d.contiguous.compressed.sharded.i2 from uncompressed zip", async () => {
      let arr = await open.v3(
        uncompressed_zip_store.resolve("1d.contiguous.compressed.sharded.i2"),
        { kind: "array" },
      );
      expect(await arr.getChunk([0])).toStrictEqual({
        data: new Int16Array([1, 2, 3, 4]),
        shape: [4],
        stride: [1],
      });
    });

    it("reads 1d.chunked.compressed.sharded.i2 from uncompressed zip", async () => {
      let arr = await open.v3(
        uncompressed_zip_store.resolve("1d.chunked.compressed.sharded.i2"),
        {
          kind: "array",
        },
      );
      expect(await arr.getChunk([0])).toStrictEqual({
        data: new Int16Array([1]),
        shape: [1],
        stride: [1],
      });
      expect(await arr.getChunk([2])).toStrictEqual({
        data: new Int16Array([3]),
        shape: [1],
        stride: [1],
      });
    });

    it("reads 2d.chunked.compressed.sharded.i2 from uncompressed zip", async () => {
      let arr = await open.v3(
        uncompressed_zip_store.resolve("2d.chunked.compressed.sharded.i2"),
        {
          kind: "array",
        },
      );
      expect(await arr.getChunk([1, 2])).toStrictEqual({
        data: new Int16Array([7]),
        shape: [1, 1],
        stride: [1, 1],
      });
    });

    it("reads 3d.chunked.compressed.sharded.i2 from uncompressed zip", async () => {
      let arr = await open.v3(
        uncompressed_zip_store.resolve("3d.chunked.compressed.sharded.i2"),
        {
          kind: "array",
        },
      );
      expect(await arr.getChunk([1, 1, 1])).toStrictEqual({
        data: new Int16Array([21]),
        shape: [1, 1, 1],
        stride: [1, 1, 1],
      });
    });
  });

  it("reads sharded array when index_codecs has no checksum (#424)", async () => {
    // Hand-built sharded array where index_codecs is just `bytes` (no
    // crc32c). The shard layout is: 4 raw data bytes followed by a 64-byte
    // index (4 chunks * 16 bytes per offset/length pair).
    let shard = new Uint8Array(4 + 4 * 16);
    shard.set([10, 20, 30, 40], 0);
    let view = new DataView(shard.buffer);
    for (let i = 0; i < 4; i++) {
      view.setBigUint64(4 + i * 16, BigInt(i), true);
      view.setBigUint64(4 + i * 16 + 8, 1n, true);
    }

    let entries = new Map<AbsolutePath, Uint8Array>();
    let enc = new TextEncoder();
    entries.set(
      "/zarr.json",
      enc.encode(
        JSON.stringify({
          zarr_format: 3,
          node_type: "array",
          shape: [4],
          data_type: "uint8",
          chunk_grid: {
            name: "regular",
            configuration: { chunk_shape: [4] },
          },
          chunk_key_encoding: {
            name: "default",
            configuration: { separator: "/" },
          },
          fill_value: 0,
          codecs: [
            {
              name: "sharding_indexed",
              configuration: {
                chunk_shape: [1],
                codecs: [{ name: "bytes", configuration: { endian: "little" } }],
                index_codecs: [{ name: "bytes", configuration: { endian: "little" } }],
                index_location: "end",
              },
            },
          ],
          attributes: {},
        }),
      ),
    );
    entries.set("/c/0", shard);

    let memStore: AsyncReadable = {
      get(key) {
        return Promise.resolve(entries.get(key));
      },
      getRange(key: AbsolutePath, range: RangeQuery) {
        let bytes = entries.get(key);
        if (!bytes) return Promise.resolve(undefined);
        if ("suffixLength" in range) {
          return Promise.resolve(bytes.slice(bytes.length - range.suffixLength));
        }
        return Promise.resolve(bytes.slice(range.offset, range.offset + range.length));
      },
    };

    let arr = await open.v3(root(memStore), { kind: "array" });
    expect(await arr.getChunk([0])).toStrictEqual({
      data: new Uint8Array([10]),
      shape: [1],
      stride: [1],
    });
    expect(await arr.getChunk([3])).toStrictEqual({
      data: new Uint8Array([40]),
      shape: [1],
      stride: [1],
    });
  });
});
