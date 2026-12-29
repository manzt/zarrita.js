import type { Readable } from "@zarrita/storage";

import { type Array, getContext } from "../hierarchy.js";
import type { Chunk, DataType, Scalar, TypedArray } from "../metadata.js";
import {
  assertSharedArrayBufferAvailable,
  createBuffer,
  resolveSignal,
} from "../util.js";
import { BasicIndexer, type IndexerProjection } from "./indexer.js";
import type {
  GetOptions,
  Indices,
  Prepare,
  Projection,
  SetFromChunk,
  SetScalar,
  Slice,
} from "./types.js";
import { createQueue } from "./util.js";

function unwrap<D extends DataType>(arr: TypedArray<D>, idx: number): Scalar<D> {
  return ("get" in arr ? arr.get(idx) : arr[idx]) as Scalar<D>;
}

export async function get<
  D extends DataType,
  Store extends Readable,
  Arr extends Chunk<D>,
  Sel extends (null | Slice | number)[],
>(
  arr: Array<D, Store>,
  selection: null | Sel,
  opts: GetOptions,
  setter: {
    prepare: Prepare<D, Arr>;
    setScalar: SetScalar<D, Arr>;
    setFromChunk: SetFromChunk<D, Arr>;
  },
): Promise<
  null extends Sel[number] ? Arr : Slice extends Sel[number] ? Arr : Scalar<D>
> {
  if (opts.useSharedArrayBuffer) {
    assertSharedArrayBufferAvailable();
  }

  let signal = resolveSignal(opts);
  let context = getContext(arr);
  let indexer = new BasicIndexer({
    selection,
    shape: arr.shape,
    chunkShape: arr.chunks,
  });

  // Handle scalar arrays (shape=[]) directly, since the indexer yields nothing
  // for zero-dimensional arrays.
  if (arr.shape.length === 0) {
    let { data } = await arr.getChunk(
      [],
      { signal },
      { useSharedArrayBuffer: opts.useSharedArrayBuffer },
    );
    // @ts-expect-error - TS can't narrow this conditional type
    return unwrap(data, 0);
  }

  let size = indexer.shape.reduce((a, b) => a * b, 1);
  let data: TypedArray<D>;
  if (opts.useSharedArrayBuffer) {
    let sample = new context.TypedArray(0);
    if (!("BYTES_PER_ELEMENT" in sample)) {
      console.warn(
        "zarrita: useSharedArrayBuffer is not supported for non-buffer-backed data types.",
      );
      data = new context.TypedArray(size);
    } else {
      let buffer = createBuffer(size * sample.BYTES_PER_ELEMENT, true);
      data = new context.TypedArray(buffer, 0, size);
    }
  } else {
    data = new context.TypedArray(size);
  }
  let out = setter.prepare(
    data,
    indexer.shape,
    context.getStrides(indexer.shape, indexer.outputAxes),
  );

  // The codecs may be able to read only the selected part of each chunk.
  let decodePartial = context.wholeChunksOnly
    ? undefined
    : await context.codec.getPartialDecoder();

  let queue = opts.createQueue?.() ?? createQueue();
  for (const { chunkCoords, mapping } of indexer) {
    queue.add(async () => {
      signal?.throwIfAborted();
      if (decodePartial && mapping.length === context.chunkShape.length) {
        let getter = context.getByteGetter(chunkCoords, { signal });
        let part = await decodePartial(getter, mapping);
        if (!part) {
          let shape = mapping.map(({ from }) => selectedLength(from));
          let data = new context.TypedArray(shape.reduce((a, b) => a * b, 1));
          // @ts-expect-error: TS can't infer that `fillValue` is union (assumes never) but this is ok
          data.fill(context.fillValue);
          part = { data, shape, stride: context.getStrides(shape) };
        }
        let chunk = setter.prepare(part.data, part.shape, part.stride);
        setter.setFromChunk(out, chunk, mapping.map(fromSelected));
        return;
      }
      let { data, shape, stride } = await arr.getChunk(
        chunkCoords,
        { signal },
        { useSharedArrayBuffer: opts.useSharedArrayBuffer },
      );
      let chunk = setter.prepare(data, shape, stride);
      setter.setFromChunk(out, chunk, mapping);
    });
  }

  await queue.onIdle();

  // If the final out shape is empty (point selection), return a scalar.
  // @ts-expect-error - TS can't narrow this conditional type
  return indexer.shape.length === 0 ? unwrap(out.data, 0) : out;
}

/** The number of elements a chunk selection reads along one axis. */
function selectedLength(from: number | Indices): number {
  if (typeof from === "number") return 1;
  let [start, stop, step] = from;
  return Math.max(0, Math.ceil((stop - start) / step));
}

/** The same projection from a chunk that holds only the selected elements. */
function fromSelected(projection: IndexerProjection): Projection {
  if (projection.to === null) return { from: 0, to: null };
  return { from: [0, selectedLength(projection.from), 1], to: projection.to };
}
