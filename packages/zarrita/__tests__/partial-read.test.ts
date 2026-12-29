import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

import type { AbsolutePath, RangeQuery } from "@zarrita/storage";
import { ReferenceStore } from "@zarrita/storage";
import { describe, expect, it } from "vitest";

import * as zarr from "../src/index.js";
import { cStride } from "./helpers.js";

/** An in-memory store that serves byte ranges and records every chunk read. */
class RangeStore {
  map = new Map<string, Uint8Array>();
  reads: { key: string; range?: RangeQuery; bytes: number }[] = [];

  get(key: AbsolutePath) {
    let value = this.map.get(key);
    if (value && !key.endsWith("zarr.json")) {
      this.reads.push({ key, bytes: value.length });
    }
    return value;
  }

  getRange(key: AbsolutePath, range: RangeQuery) {
    let value = this.map.get(key);
    if (!value) return undefined;
    let out =
      "suffixLength" in range
        ? value.subarray(value.length - range.suffixLength)
        : value.subarray(range.offset, range.offset + range.length);
    this.reads.push({ key, range, bytes: out.length });
    return out;
  }

  set(key: AbsolutePath, value: Uint8Array) {
    this.map.set(key, value);
  }
}

const BYTES: zarr.CodecMetadata[] = [
  { name: "bytes", configuration: { endian: "little" } },
];

async function int16Array(
  store: RangeStore | Map<string, Uint8Array>,
  shape: number[],
  chunkShape: number[],
  codecs: zarr.CodecMetadata[] = BYTES,
) {
  let arr = await zarr.create(zarr.root(store).resolve("/a"), {
    shape,
    chunkShape,
    dtype: "int16",
    codecs,
  });
  let size = shape.reduce((a, b) => a * b, 1);
  let data = new Int16Array(size);
  for (let i = 0; i < size; i++) data[i] = i % 30000;
  await zarr.set(arr, null, { data, shape, stride: cStride(shape) });
  if (store instanceof RangeStore) store.reads.length = 0;
  return arr;
}

function bytesRead(store: RangeStore) {
  return store.reads.reduce((total, r) => total + r.bytes, 0);
}

describe("partial reads of uncompressed chunks", () => {
  it("reads only the rows a slice touches", async () => {
    let store = new RangeStore();
    let arr = await int16Array(store, [100_000, 10], [100_000, 10]);
    let result = await zarr.get(arr, [zarr.slice(500, 600), 3]);
    expect(Array.from(result.data)).toEqual(
      Array.from({ length: 100 }, (_, i) => (500 + i) * 10 + 3),
    );
    expect(store.reads).toEqual([
      { key: "/a/c/0/0", range: { offset: 10_000, length: 2000 }, bytes: 2000 },
    ]);
  });

  it.each<[string, (zarr.Slice | number | null)[], number, number]>([
    ["one element", [7, 50, 3], 7 * 1000 + 50 * 10 + 3, 1],
    ["rows of one frame", [7, zarr.slice(20, 25), 3], 7 * 1000 + 20 * 10, 5 * 10],
    ["part of one row", [7, 50, zarr.slice(2, 6)], 7 * 1000 + 50 * 10 + 2, 4],
    [
      "part of a frame, through a length-1 slice",
      [zarr.slice(7, 8), 50, null],
      7500,
      10,
    ],
    ["whole frames", [zarr.slice(7, 9), 50, 3], 7 * 1000, 2 * 1000],
  ])(
    "narrows the range along the inner axes: %s",
    async (_, selection, start, length) => {
      let store = new RangeStore();
      let arr = await int16Array(store, [1000, 100, 10], [1000, 100, 10]);
      let whole = await int16Array(new Map(), [1000, 100, 10], [1000, 100, 10]);
      expect(await zarr.get(arr, selection)).toEqual(await zarr.get(whole, selection));
      expect(store.reads).toEqual([
        {
          key: "/a/c/0/0/0",
          range: { offset: start * 2, length: length * 2 },
          bytes: length * 2,
        },
      ]);
    },
  );

  it("reads from the first to the last row of a stepped slice", async () => {
    let store = new RangeStore();
    let arr = await int16Array(store, [100_000, 10], [100_000, 10]);
    let result = await zarr.get(arr, [zarr.slice(10, 20, 3), null]);
    expect(result.shape).toEqual([4, 10]);
    expect(result.data[10]).toBe(130);
    expect(bytesRead(store)).toBe(10 * 10 * 2);
  });

  it("reads whole chunks when every row is selected", async () => {
    let store = new RangeStore();
    let arr = await int16Array(store, [100_000, 10], [100_000, 10]);
    await zarr.get(arr, null);
    expect(store.reads).toEqual([{ key: "/a/c/0/0", bytes: 2_000_000 }]);
  });

  it("reads only the touched rows of each chunk a selection spans", async () => {
    let store = new RangeStore();
    let arr = await int16Array(store, [400_000, 10], [100_000, 10]);
    await zarr.get(arr, [zarr.slice(99_990, 100_010), 2]);
    expect(
      store.reads
        .map((r) => [r.key, r.bytes])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ["/a/c/0/0", 200],
      ["/a/c/1/0", 200],
    ]);
  });

  it("reads compressed chunks whole", async () => {
    let store = new RangeStore();
    let arr = await zarr.create(zarr.root(store).resolve("/a"), {
      shape: [100_000, 10],
      chunkShape: [100_000, 10],
      dtype: "int16",
      codecs: [...BYTES, { name: "gzip", configuration: { level: 1 } }],
    });
    let data = new Int16Array(1_000_000).map((_, i) => i);
    store.set("/a/c/0/0", new Uint8Array(gzipSync(new Uint8Array(data.buffer))));
    let result = await zarr.get(arr, [zarr.slice(10, 20), 0]);
    expect(Array.from(result.data)).toEqual(
      Array.from({ length: 10 }, (_, i) => (10 + i) * 10),
    );
    expect(store.reads).toHaveLength(1);
    expect(store.reads[0].range).toBeUndefined();
  });

  it("reads a chunk that was never written as the fill value", async () => {
    let store = new RangeStore();
    let arr = await zarr.create(zarr.root(store).resolve("/a"), {
      shape: [200_000, 4],
      chunkShape: [200_000, 4],
      dtype: "int16",
      codecs: BYTES,
      fillValue: 7,
    });
    let result = await zarr.get(arr, [zarr.slice(10, 20), null]);
    expect(Array.from(result.data)).toEqual(Array.from({ length: 40 }, () => 7));
  });

  it("returns the same values as whole-chunk reads", async () => {
    let shape = [60, 700, 50];
    let chunkShape = [25, 700, 50];
    let partial = await int16Array(new RangeStore(), shape, chunkShape);
    let whole = await int16Array(new Map(), shape, chunkShape); // no getRange
    let selections: (zarr.Slice | number | null)[][] = [
      [zarr.slice(3, 9), null, null],
      [4, zarr.slice(1, 5), 2],
      [zarr.slice(20, 52, 5), 3, null],
      [59, 6, 4],
      [zarr.slice(null), zarr.slice(2, 3), null],
    ];
    for (let selection of selections) {
      expect(await zarr.get(partial, selection)).toEqual(
        await zarr.get(whole, selection),
      );
    }
  });

  it.each([
    ["ignores the range and sends the whole chunk", (value: Uint8Array) => value],
    [
      "ignores the end of the range",
      (value: Uint8Array, range: { offset: number }) => value.subarray(range.offset),
    ],
  ])("handles a store that %s", async (_, serve) => {
    let store = new RangeStore();
    store.getRange = (key: AbsolutePath, range: RangeQuery) => {
      let value = store.map.get(key);
      return value && "offset" in range ? serve(value, range) : value;
    };
    let arr = await int16Array(store, [200_000, 4], [200_000, 4]);
    let selections: [number, number][] = [
      [0, 2],
      [10, 12],
      [50, 52],
      [199_998, 200_000],
    ];
    for (let [start, stop] of selections) {
      let result = await zarr.get(arr, [zarr.slice(start, stop), 0]);
      expect(Array.from(result.data)).toEqual([
        (start * 4) % 30000,
        (start * 4 + 4) % 30000,
      ]);
    }
  });

  it("reads whole chunks from a server that ignores Range", async () => {
    let source = new RangeStore();
    await int16Array(source, [200_000, 4], [200_000, 4]);
    let server = http.createServer((request, response) => {
      let body = source.map.get(request.url ?? "");
      response.writeHead(body ? 200 : 404, {
        "Content-Length": body?.length ?? 0,
      });
      response.end(body);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      let { port } = server.address() as AddressInfo;
      let store = new zarr.FetchStore(`http://127.0.0.1:${port}`);
      let arr = await zarr.open.v3(zarr.root(store).resolve("/a"), {
        kind: "array",
      });
      let result = await zarr.get(arr, [zarr.slice(50, 52), 0]);
      expect(Array.from(result.data as Int16Array)).toEqual([200, 204]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("reads references to part of a file, and inline chunks", async () => {
    let source = new RangeStore();
    await int16Array(source, [200_000, 4], [200_000, 4]);
    let metadata = new TextDecoder().decode(source.map.get("/a/zarr.json"));
    let chunk = source.map.get("/a/c/0/0") as Uint8Array;
    let ranges: (string | null)[] = [];
    let store = ReferenceStore.fromSpec(
      {
        version: 1,
        refs: {
          "remote/zarr.json": metadata,
          "remote/c/0/0": ["https://example.com/file.h5", 1000, 1_600_000],
          "inline/zarr.json": metadata,
          "inline/c/0/0": `base64:${Buffer.from(chunk).toString("base64")}`,
        },
      },
      {
        async fetch(request) {
          ranges.push(request.headers.get("Range"));
          return new Response(chunk.slice(400, 416), { status: 206 });
        },
      },
    );
    for (let path of ["remote", "inline"]) {
      let arr = await zarr.open.v3(zarr.root(store).resolve(path), {
        kind: "array",
      });
      let result = await zarr.get(arr, [zarr.slice(50, 52), 0]);
      expect(Array.from(result.data as Int16Array)).toEqual([200, 204]);
    }
    expect(ranges).toEqual(["bytes=1400-1415"]);
  });

  it("does not read the whole chunk after another kind of failure", async () => {
    let store = new RangeStore();
    let arr = await int16Array(store, [200_000, 4], [200_000, 4]);
    store.getRange = () => {
      throw new Error("503");
    };
    await expect(zarr.get(arr, [zarr.slice(50, 52), 0])).rejects.toThrow("503");
    expect(store.reads).toEqual([]);
  });

  it("throws when a store sends an unexpected number of bytes", async () => {
    let store = new RangeStore();
    store.getRange = (key: AbsolutePath, range: RangeQuery) => {
      let value = store.map.get(key);
      if (!value || !("offset" in range)) return value;
      return value.subarray(range.offset, range.offset + range.length - 1);
    };
    let arr = await int16Array(store, [200_000, 4], [200_000, 4]);
    await expect(zarr.get(arr, [zarr.slice(50, 52), 0])).rejects.toMatchObject({
      cause: { message: expect.stringContaining("the store returned 15 bytes") },
    });
  });

  it("reads whole chunks through an extension that overrides getChunk", async () => {
    let store = new RangeStore();
    let calls = 0;
    let withNegation = zarr.defineArrayExtension((array) => ({
      async getChunk(coords: number[], options?: zarr.GetOptions) {
        calls++;
        let chunk = await array.getChunk(coords, options);
        let data = (chunk.data as Int16Array).map((x) => -x);
        return { ...chunk, data };
      },
    }));
    let arr = withNegation(await int16Array(store, [200_000, 4], [200_000, 4]));
    let result = await zarr.get(arr, [zarr.slice(10, 12), 0]);
    expect(Array.from(result.data as Int16Array)).toEqual([-40, -44]);
    expect(calls).toBe(1);
    expect(store.reads).toEqual([{ key: "/a/c/0/0", bytes: 1_600_000 }]);
  });

  it("reads part of an uncompressed chunk inside a shard", async () => {
    let store = new RangeStore();
    let inner = new Int16Array(800_000).map((_, i) => i % 30000);
    let index = new BigUint64Array([100n, 1_600_000n, 2n ** 64n - 1n, 2n ** 64n - 1n]);
    let shard = new Uint8Array(100 + 1_600_000 + 32);
    shard.set(new Uint8Array(inner.buffer), 100);
    shard.set(new Uint8Array(index.buffer), 1_600_100);
    let arr = await zarr.create(zarr.root(store).resolve("/a"), {
      shape: [400_000, 4],
      chunkShape: [400_000, 4],
      dtype: "int16",
      fillValue: 7,
      codecs: [
        {
          name: "sharding_indexed",
          configuration: {
            chunk_shape: [200_000, 4],
            codecs: BYTES,
            index_codecs: BYTES,
          },
        },
      ],
    });
    store.set("/a/c/0/0", shard);
    let result = await zarr.get(arr, [zarr.slice(50, 52), 0]);
    expect(Array.from(result.data)).toEqual([200, 204]);
    expect(store.reads).toEqual([
      { key: "/a/c/0/0", range: { suffixLength: 32 }, bytes: 32 },
      { key: "/a/c/0/0", range: { offset: 100 + 400, length: 16 }, bytes: 16 },
    ]);
    let missing = await zarr.get(arr, [zarr.slice(300_000, 300_002), 0]);
    expect(Array.from(missing.data)).toEqual([7, 7]);
  });

  it("uses decodePartial of a codec from the registry", async () => {
    let selections: zarr.Projection[][] = [];
    class Constant {
      kind = "array_to_bytes" as const;
      static fromConfig() {
        return new Constant();
      }
      encode() {
        return new Uint8Array(1);
      }
      decode(): never {
        throw new Error("decoded a whole chunk");
      }
      async decodePartial(getter: zarr.ByteGetter, selection: zarr.Projection[]) {
        selections.push(selection);
        let bytes = await getter.getRange?.({ offset: 1, length: 1 });
        return (
          bytes && {
            data: new Int16Array(3).fill(bytes[0]),
            shape: [3, 1],
            stride: [1, 1],
          }
        );
      }
    }
    zarr.registry.set("test.constant", async () => Constant);
    try {
      let store = new RangeStore();
      let arr = await zarr.create(zarr.root(store).resolve("/a"), {
        shape: [10, 4],
        chunkShape: [10, 4],
        dtype: "int16",
        codecs: [{ name: "test.constant", configuration: {} }],
      });
      store.set("/a/c/0/0", new Uint8Array([1, 42, 3]));
      let result = await zarr.get(arr, [zarr.slice(2, 8, 2), 1]);
      expect(result).toEqual({
        data: new Int16Array([42, 42, 42]),
        shape: [3],
        stride: [1],
      });
      expect(selections).toEqual([
        [
          { from: [2, 8, 2], to: [0, 3, 1] },
          { from: 1, to: null },
        ],
      ]);
    } finally {
      zarr.registry.delete("test.constant");
    }
  });

  it("does not report a missing codec until a chunk needs it", async () => {
    let arr = await zarr.create(zarr.root(new RangeStore()).resolve("/a"), {
      shape: [4],
      chunkShape: [4],
      dtype: "int16",
      codecs: [{ name: "test.missing", configuration: {} }],
      fillValue: 7,
    });
    expect((await zarr.get(arr)).data).toEqual(new Int16Array(4).fill(7));
  });

  it("reads small chunks whole, so that a cache can reuse them", async () => {
    let store = new RangeStore();
    await int16Array(store, [1000, 4], [1000, 4]);
    let cached = zarr.withByteCaching({
      get: async (key) => store.get(key),
      getRange: async (key, range) => store.getRange(key, range),
    });
    let arr = await zarr.open.v3(zarr.root(cached).resolve("/a"), {
      kind: "array",
    });
    for (let start = 0; start < 1000; start += 100) {
      let result = await zarr.get(arr, [zarr.slice(start, start + 2), 0]);
      expect(Array.from(result.data as Int16Array)).toEqual([start * 4, start * 4 + 4]);
    }
    expect(store.reads).toEqual([{ key: "/a/c/0/0", bytes: 8000 }]);
  });

  it.each([
    ["just under 1 MiB", 131_071, { bytes: 1_048_568 }],
    ["1 MiB", 131_072, { range: { offset: 80, length: 16 }, bytes: 16 }],
  ])("compares the chunk size with the cutoff: %s", async (_, rows, read) => {
    let store = new RangeStore();
    let arr = await int16Array(store, [rows, 4], [rows, 4]);
    await zarr.get(arr, [zarr.slice(10, 12), 0]);
    expect(store.reads).toEqual([{ key: "/a/c/0/0", ...read }]);
  });

  it("reads part of a chunk through an extension that leaves getChunk alone", async () => {
    let store = new RangeStore();
    let withLabel = zarr.defineArrayExtension(() => ({ label: "a" }));
    let arr = withLabel(await int16Array(store, [200_000, 4], [200_000, 4]));
    let result = await zarr.get(arr, [zarr.slice(10, 12), 0]);
    expect(Array.from(result.data)).toEqual([40, 44]);
    expect(bytesRead(store)).toBe(2 * 4 * 2);
  });

  it("reads transposed chunks whole", async () => {
    let store = new RangeStore();
    let arr = await int16Array(
      store,
      [200_000, 4],
      [200_000, 4],
      [{ name: "transpose", configuration: { order: [1, 0] } }, ...BYTES],
    );
    let result = await zarr.get(arr, [zarr.slice(10, 12), 0]);
    expect(Array.from(result.data)).toEqual([40, 44]);
    expect(store.reads).toEqual([{ key: "/a/c/0/0", bytes: 1_600_000 }]);
  });

  it("handles big-endian data", async () => {
    let store = new RangeStore();
    let arr = await int16Array(
      store,
      [200_000, 3],
      [200_000, 3],
      [{ name: "bytes", configuration: { endian: "big" } }],
    );
    let result = await zarr.get(arr, [zarr.slice(100, 103), 1]);
    expect(Array.from(result.data)).toEqual([301, 304, 307]);
    expect(bytesRead(store)).toBe(3 * 3 * 2);
  });

  describe("v2 arrays", () => {
    /** A [200_000, 4] v2 array with one uncompressed chunk holding `bytes`. */
    async function v2Array(
      store: RangeStore,
      dtype: string,
      order: "C" | "F",
      bytes: Uint8Array,
    ) {
      let meta = {
        zarr_format: 2,
        shape: [200_000, 4],
        chunks: [200_000, 4],
        dtype,
        compressor: null,
        filters: null,
        fill_value: 0,
        order,
      };
      store.set("/a/.zarray", new TextEncoder().encode(JSON.stringify(meta)));
      store.set("/a/0.0", bytes);
      let arr = await zarr.open.v2(zarr.root(store).resolve("/a"), {
        kind: "array",
      });
      store.reads.length = 0;
      return arr;
    }

    /** Element `[row, col]` is `row * 4 + col`, laid out in the given order. */
    function int16Bytes(littleEndian: boolean, order: "C" | "F" = "C") {
      let bytes = new Uint8Array(1_600_000);
      let view = new DataView(bytes.buffer);
      for (let row = 0; row < 200_000; row++) {
        for (let col = 0; col < 4; col++) {
          let index = order === "C" ? row * 4 + col : col * 200_000 + row;
          view.setInt16(index * 2, row * 4 + col, littleEndian);
        }
      }
      return bytes;
    }

    it.each([
      ["<i2", true],
      [">i2", false],
    ])("reads only the needed rows of a %s array", async (dtype, little) => {
      let store = new RangeStore();
      let arr = await v2Array(store, dtype, "C", int16Bytes(little));
      let result = await zarr.get(arr, [zarr.slice(10, 12), 0]);
      expect(Array.from(result.data as Int16Array)).toEqual([40, 44]);
      expect(store.reads).toEqual([
        { key: "/a/0.0", range: { offset: 80, length: 16 }, bytes: 16 },
      ]);
    });

    it("reads F order chunks whole", async () => {
      let store = new RangeStore();
      let arr = await v2Array(store, "<i2", "F", int16Bytes(true, "F"));
      let result = await zarr.get(arr, [zarr.slice(10, 12), 0]);
      expect(Array.from(result.data as Int16Array)).toEqual([40, 44]);
      expect(store.reads).toEqual([{ key: "/a/0.0", bytes: 1_600_000 }]);
    });

    it("reads only the needed rows of a fixed-length string array", async () => {
      let store = new RangeStore();
      let text = Array.from({ length: 800_000 }, (_, i) =>
        String(i % 1000).padStart(3, "0"),
      ).join("");
      let arr = await v2Array(store, "|S3", "C", new TextEncoder().encode(text));
      let result = await zarr.get(arr, [zarr.slice(10, 12), 0]);
      expect(Array.from(result.data as Iterable<string>)).toEqual(["040", "044"]);
      expect(bytesRead(store)).toBe(2 * 4 * 3);
    });
  });
});
