import { describe, expect, it } from "vite-plus/test";

import * as zarr from "../../src/index.js";
import { chunk, toLogical } from "../helpers.js";

/** Records the chunks that are read and written. */
class ChunkLog extends Map<string, Uint8Array> {
  read: string[] = [];
  written: string[] = [];
  override get(key: string) {
    this.read.push(key);
    return super.get(key);
  }
  override set(key: string, value: Uint8Array) {
    // The Map constructor runs before the fields exist.
    this.written?.push(key);
    return super.set(key, value);
  }
  clearLog() {
    this.read = [];
    this.written = [];
  }
}

async function create(shape: number[], chunkShape: number[]) {
  const store = new ChunkLog();
  const arr = await zarr.create(store, { shape, chunkShape, dtype: "int32" });
  store.clearLog();
  return { store, arr };
}

/** The indices that a python slice with a positive step selects. */
function selected(start: number, stop: number, step: number, length: number) {
  const out: number[] = [];
  for (let i = start; i < Math.min(stop, length); i += step) out.push(i);
  return out;
}

const LENGTH = 7;
const CHUNK = 3;

function* slices() {
  for (let start = 0; start <= LENGTH + 1; start++) {
    for (let stop = 0; stop <= LENGTH + 1; stop++) {
      for (let step = 1; step <= LENGTH + 1; step++) {
        const indices = selected(start, stop, step, LENGTH);
        const chunks = new Set(indices.map((i) => `/c/${Math.floor(i / CHUNK)}`));
        yield { start, stop, step, indices, chunks: [...chunks] };
      }
    }
  }
}

describe("chunks visited by a selection", () => {
  it("get reads only the chunks with a selected element", async () => {
    const { store, arr } = await create([LENGTH], [CHUNK]);
    await zarr.set(arr, null, chunk([LENGTH]));
    for (const { start, stop, step, indices, chunks } of slices()) {
      store.clearLog();
      const out = await zarr.get(arr, [zarr.slice(start, stop, step)]);
      const label = `${start}:${stop}:${step}`;
      expect(out.shape, label).toStrictEqual([indices.length]);
      expect(toLogical(out), label).toStrictEqual(indices);
      expect(store.read, label).toStrictEqual(chunks);
    }
  });

  it("set writes only the chunks with a selected element", async () => {
    for (const { start, stop, step, indices, chunks } of slices()) {
      const { store, arr } = await create([LENGTH], [CHUNK]);
      await zarr.set(arr, [zarr.slice(start, stop, step)], 1);
      const label = `${start}:${stop}:${step}`;
      expect(store.written.sort(), label).toStrictEqual(chunks);
      const expected = Array.from({ length: LENGTH }, (_, i) =>
        indices.includes(i) ? 1 : 0,
      );
      expect(toLogical(await zarr.get(arr)), label).toStrictEqual(expected);
    }
  });

  it("an empty slice gives an empty result in any dimension", async () => {
    const { store, arr } = await create([4, 6], [2, 3]);
    for (const [selection, shape] of [
      [
        [zarr.slice(0, 0), null],
        [0, 6],
      ],
      [
        [null, zarr.slice(3, 3)],
        [4, 0],
      ],
      [[1, zarr.slice(9, 12)], [0]],
    ] as const) {
      const out = await zarr.get(arr, [...selection]);
      expect(out.shape).toStrictEqual(shape);
      expect(out.data).toStrictEqual(new Int32Array(0));
      await zarr.set(arr, [...selection], 1);
    }
    expect(store.read).toStrictEqual([]);
    expect(store.written).toStrictEqual([]);
  });

  it("reads an array with a dimension of length 0", async () => {
    const { arr } = await create([0, 5], [2, 5]);
    expect((await zarr.get(arr)).shape).toStrictEqual([0, 5]);
    expect((await zarr.get(arr, [null, 1])).shape).toStrictEqual([0]);
  });
});
