import type { ByteGetter } from "../codecs.js";
import type { Projection } from "../indexing/types.js";
import type {
  Chunk,
  CodecMetadata,
  DataType,
  TypedArrayConstructor,
} from "../metadata.js";
import { byteswapInplace, getCtr, getStrides } from "../util.js";

const LITTLE_ENDIAN_OS = systemIsLittleEndian();

/**
 * Chunks smaller than this are always read whole. They are quick to fetch, and
 * a store that caches them can then serve every later read from one request.
 */
const MIN_PARTIAL_READ_BYTES = 1024 * 1024;

function systemIsLittleEndian(): boolean {
  const a = new Uint32Array([0x12345678]);
  const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  return !(b[0] === 0x12);
}

function bytesPerElement<D extends DataType>(
  TypedArray: TypedArrayConstructor<D>,
): number {
  if ("BYTES_PER_ELEMENT" in TypedArray) {
    return TypedArray.BYTES_PER_ELEMENT as number;
  }
  // Unicode string array is backed by a Int32Array.
  return 4;
}

export class BytesCodec<D extends Exclude<DataType, "v2:object" | "string">> {
  kind = "array_to_bytes";
  #stride: Array<number>;
  #TypedArray: TypedArrayConstructor<D>;
  #BYTES_PER_ELEMENT: number;
  #shape: Array<number>;
  #endian?: "little" | "big";

  constructor(
    configuration: { endian?: "little" | "big" } | undefined,
    meta: { dataType: D; shape: number[]; codecs: CodecMetadata[] },
  ) {
    this.#endian = configuration?.endian;
    this.#TypedArray = getCtr(meta.dataType);
    this.#shape = meta.shape;
    this.#stride = getStrides(meta.shape, "C");
    // TODO: fix me.
    // hack to get bytes per element since it's dynamic for string types.
    const sample = new this.#TypedArray(0);
    this.#BYTES_PER_ELEMENT = sample.BYTES_PER_ELEMENT;
  }

  static fromConfig<D extends Exclude<DataType, "v2:object" | "string">>(
    configuration: { endian: "little" | "big" },
    meta: { dataType: D; shape: number[]; codecs: CodecMetadata[] },
  ): BytesCodec<D> {
    return new BytesCodec(configuration, meta);
  }

  encode(arr: Chunk<D>): Uint8Array {
    let bytes = new Uint8Array(arr.data.buffer);
    if (LITTLE_ENDIAN_OS && this.#endian === "big") {
      bytes = bytes.slice();
      byteswapInplace(bytes, bytesPerElement(this.#TypedArray));
    }
    return bytes;
  }

  computeEncodedSize(decodedSize: number): number {
    return decodedSize;
  }

  decode(bytes: Uint8Array): Chunk<D> {
    if (LITTLE_ENDIAN_OS && this.#endian === "big") {
      // Copy before swapping so we never mutate the input in place; it
      // may be a shared buffer (e.g. from `withByteCaching`). See #431.
      bytes = bytes.slice();
      byteswapInplace(bytes, bytesPerElement(this.#TypedArray));
    }
    if (bytes.byteOffset % this.#BYTES_PER_ELEMENT !== 0) {
      // Typed array views must start at an offset that's a multiple of
      // their element size. The store may hand back a view into a larger
      // buffer (e.g. a shard's suffix bytes) that doesn't happen to land
      // on such a boundary, so copy into a fresh, aligned buffer.
      bytes = bytes.slice();
    }
    return {
      data: new this.#TypedArray(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength / this.#BYTES_PER_ELEMENT,
      ),
      shape: this.#shape,
      stride: this.#stride,
    };
  }

  /**
   * The bytes are in C order, so the selected rows along the first axis are one
   * contiguous run. When the selection stays within a single row, the same
   * holds along the next axis, and so on. This reads that run, and returns a
   * strided view of the selected elements in it.
   */
  async decodePartial(
    getter: ByteGetter,
    selection: Projection[],
  ): Promise<Chunk<D> | undefined> {
    let axes = selection.map(({ from }, i) => {
      if (from === null) return { first: 0, step: 1, count: this.#shape[i] };
      if (typeof from === "number") return { first: from, step: 1, count: 1 };
      let [start, stop, step] = from;
      return {
        first: start,
        step,
        count: Math.max(0, Math.ceil((stop - start) / step)),
      };
    });
    let shape = axes.map((axis) => axis.count);
    let stride = this.#stride.map((s, i) => s * axes[i].step);
    if (shape.includes(0)) {
      return { data: new this.#TypedArray(0), shape, stride };
    }

    let size = this.#shape.reduce((a, b) => a * b, 1);
    let start = 0;
    let length = size;
    if (getter.getRange && size * this.#BYTES_PER_ELEMENT >= MIN_PARTIAL_READ_BYTES) {
      for (let [i, { first, step, count }] of axes.entries()) {
        let span = (count - 1) * step + 1;
        start += first * this.#stride[i];
        length = span * this.#stride[i];
        if (span > 1) break;
      }
    }

    let bytes =
      length < size
        ? await this.#readElements(getter, start, length, size)
        : await getter.get();
    if (!bytes) return undefined;

    let { data } = this.decode(bytes);
    let origin = axes.reduce(
      (sum, { first }, i) => sum + first * this.#stride[i],
      -start,
    );
    if (origin > 0) {
      data = new this.#TypedArray(
        data.buffer,
        data.byteOffset + origin * this.#BYTES_PER_ELEMENT,
        data.length - origin,
      );
    }
    return { data, shape, stride };
  }

  /** Read `length` elements from `start`, of a chunk that has `size` elements. */
  async #readElements(
    getter: ByteGetter,
    start: number,
    length: number,
    size: number,
  ): Promise<Uint8Array | undefined> {
    let range = {
      offset: start * this.#BYTES_PER_ELEMENT,
      length: length * this.#BYTES_PER_ELEMENT,
    };
    let chunkBytes = size * this.#BYTES_PER_ELEMENT;
    let bytes = await getter.getRange?.(range);
    if (!bytes || bytes.length === range.length) return bytes;
    // A store may not honor the range it was given. The length of what it sent
    // tells which bytes those are: the whole chunk, or everything from the start
    // of the range to the end of the chunk.
    if (bytes.length === chunkBytes) {
      return bytes.subarray(range.offset, range.offset + range.length);
    }
    if (bytes.length === chunkBytes - range.offset) {
      return bytes.subarray(0, range.length);
    }
    throw new Error(
      `Requested ${range.length} bytes at offset ${range.offset} of a ${chunkBytes} byte chunk, but the store returned ${bytes.length} bytes.`,
    );
  }
}
