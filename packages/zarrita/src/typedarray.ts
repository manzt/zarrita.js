/**
 * Custom array-like views (i.e., TypedArrays) for Zarr binary data buffers.
 *
 * @module
 */

function isArrayBufferLike(x: unknown): x is ArrayBufferLike {
  return x instanceof ArrayBuffer || x instanceof SharedArrayBuffer;
}

/**
 * An array-like view of a fixed-length boolean buffer.
 *
 * Encoded as 1 byte per value.
 */
export class BoolArray<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
  #bytes: Uint8Array<TArrayBuffer>;

  constructor(size: number);
  constructor(arr: Iterable<boolean>);
  constructor(buffer: TArrayBuffer, byteOffset?: number, length?: number);
  constructor(
    x: number | Iterable<boolean> | TArrayBuffer,
    byteOffset?: number,
    length?: number,
  ) {
    if (typeof x === "number") {
      this.#bytes = new Uint8Array(x) as Uint8Array<TArrayBuffer>;
    } else if (isArrayBufferLike(x)) {
      this.#bytes = new Uint8Array(x, byteOffset, length) as Uint8Array<TArrayBuffer>;
    } else {
      this.#bytes = new Uint8Array(
        Array.from(x, (v) => (v ? 1 : 0)),
      ) as Uint8Array<TArrayBuffer>;
    }
  }

  get BYTES_PER_ELEMENT(): 1 {
    return 1;
  }

  get byteOffset(): number {
    return this.#bytes.byteOffset;
  }

  get byteLength(): number {
    return this.#bytes.byteLength;
  }

  get buffer(): TArrayBuffer {
    return this.#bytes.buffer;
  }

  get length(): number {
    return this.#bytes.length;
  }

  get(idx: number): boolean {
    let value = this.#bytes[idx];
    return typeof value === "number" ? value !== 0 : value;
  }

  set(idx: number, value: boolean): void {
    this.#bytes[idx] = value ? 1 : 0;
  }

  fill(value: boolean): void {
    this.#bytes.fill(value ? 1 : 0);
  }

  *[Symbol.iterator](): IterableIterator<boolean> {
    for (let i = 0; i < this.length; i++) {
      yield this.get(i);
    }
  }
}

/**
 * An array-like view of a fixed-length byte buffer.
 *
 * Encodes a raw byte sequences without enforced encoding.
 */
export class ByteStringArray<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
  _data: Uint8Array<TArrayBuffer>;
  chars: number;
  #encoder: TextEncoder;

  constructor(chars: number, size: number);
  constructor(
    chars: number,
    buffer: TArrayBuffer,
    byteOffset?: number,
    length?: number,
  );
  constructor(chars: number, arr: Iterable<string>);
  constructor(
    chars: number,
    x: number | TArrayBuffer | Iterable<string>,
    byteOffset?: number,
    length?: number,
  ) {
    this.chars = chars;
    this.#encoder = new TextEncoder();
    if (typeof x === "number") {
      this._data = new Uint8Array(x * chars) as Uint8Array<TArrayBuffer>;
    } else if (isArrayBufferLike(x)) {
      if (length) length = length * chars;
      this._data = new Uint8Array(x, byteOffset, length) as Uint8Array<TArrayBuffer>;
    } else {
      let values = Array.from(x);
      this._data = new Uint8Array(values.length * chars) as Uint8Array<TArrayBuffer>;
      for (let i = 0; i < values.length; i++) {
        this.set(i, values[i]);
      }
    }
  }

  get BYTES_PER_ELEMENT(): number {
    return this.chars;
  }

  get byteOffset(): number {
    return this._data.byteOffset;
  }

  get byteLength(): number {
    return this._data.byteLength;
  }

  get buffer(): TArrayBuffer {
    return this._data.buffer;
  }

  get length(): number {
    return this.byteLength / this.BYTES_PER_ELEMENT;
  }

  get(idx: number): string {
    const view = new Uint8Array(
      this.buffer,
      this.byteOffset + this.chars * idx,
      this.chars,
    );
    return new TextDecoder().decode(view).replaceAll("\0", "");
  }

  set(idx: number, value: string): void {
    const view = new Uint8Array(
      this.buffer,
      this.byteOffset + this.chars * idx,
      this.chars,
    );
    view.fill(0); // clear current
    view.set(this.#encoder.encode(value));
  }

  fill(value: string): void {
    const encoded = this.#encoder.encode(value);
    for (let i = 0; i < this.length; i++) {
      this._data.set(encoded, i * this.chars);
    }
  }

  *[Symbol.iterator](): IterableIterator<string> {
    for (let i = 0; i < this.length; i++) {
      yield this.get(i);
    }
  }
}

/**
 * An array-like view of a fixed-length Unicode string buffer.
 *
 * Encoded as UTF-32 code points.
 */
export class UnicodeStringArray<
  TArrayBuffer extends ArrayBufferLike = ArrayBufferLike,
> {
  #data: Int32Array<TArrayBuffer>;
  chars: number;

  constructor(chars: number, size: number);
  constructor(
    chars: number,
    buffer: TArrayBuffer,
    byteOffset?: number,
    length?: number,
  );
  constructor(chars: number, arr: Iterable<string>);
  constructor(
    chars: number,
    x: number | TArrayBuffer | Iterable<string>,
    byteOffset?: number,
    length?: number,
  ) {
    this.chars = chars;
    if (typeof x === "number") {
      this.#data = new Int32Array(x * chars) as Int32Array<TArrayBuffer>;
    } else if (isArrayBufferLike(x)) {
      if (length) length *= chars;
      this.#data = new Int32Array(x, byteOffset, length) as Int32Array<TArrayBuffer>;
    } else {
      const values = x as Iterable<string>;
      const d = new UnicodeStringArray(chars, 1);
      this.#data = new Int32Array(
        (function* () {
          for (let str of values) {
            d.set(0, str);
            yield* d.#data;
          }
        })(),
      ) as Int32Array<TArrayBuffer>;
    }
  }

  get BYTES_PER_ELEMENT(): number {
    return this.#data.BYTES_PER_ELEMENT * this.chars;
  }

  get byteLength(): number {
    return this.#data.byteLength;
  }

  get byteOffset(): number {
    return this.#data.byteOffset;
  }

  get buffer(): TArrayBuffer {
    return this.#data.buffer;
  }

  get length(): number {
    return this.#data.length / this.chars;
  }

  get(idx: number): string {
    const offset = this.chars * idx;
    let result = "";
    for (let i = 0; i < this.chars; i++) {
      result += String.fromCodePoint(this.#data[offset + i]);
    }
    return result.replaceAll("\0", "");
  }

  set(idx: number, value: string): void {
    const offset = this.chars * idx;
    const view = this.#data.subarray(offset, offset + this.chars);
    view.fill(0); // clear current
    for (let i = 0; i < this.chars; i++) {
      view[i] = value.codePointAt(i) ?? 0;
    }
  }

  fill(value: string): void {
    // encode once
    this.set(0, value);
    // copy the encoded values to all other elements
    let encoded = this.#data.subarray(0, this.chars);
    for (let i = 1; i < this.length; i++) {
      this.#data.set(encoded, i * this.chars);
    }
  }

  *[Symbol.iterator](): IterableIterator<string> {
    for (let i = 0; i < this.length; i++) {
      yield this.get(i);
    }
  }
}
