import type { RangeQuery } from "@zarrita/storage";
import type { Codec as _Codec } from "numcodecs";

import { BitroundCodec } from "./codecs/bitround.js";
import { BytesCodec } from "./codecs/bytes.js";
import { CastValueCodec } from "./codecs/cast_value.js";
import { Crc32cCodec } from "./codecs/crc32c.js";
import { DeltaCodec } from "./codecs/delta.js";
import { GzipCodec } from "./codecs/gzip.js";
import { JsonCodec } from "./codecs/json2.js";
import { ScaleOffsetCodec } from "./codecs/scale_offset.js";
import { ShuffleCodec } from "./codecs/shuffle.js";
import { TransposeCodec } from "./codecs/transpose.js";
import { VLenUTF8 } from "./codecs/vlen-utf8.js";
import { ZlibCodec } from "./codecs/zlib.js";
import {
  CodecPipelineError,
  InvalidMetadataError,
  UnknownCodecError,
} from "./errors.js";
import type { Projection } from "./indexing/types.js";
import type { Chunk, CodecMetadata, DataType, Scalar } from "./metadata.js";

/**
 * Reads the encoded bytes of one chunk. Each method resolves to `undefined`
 * for a chunk that was never written.
 */
export interface ByteGetter {
  /** Read all of the bytes. */
  get(): Promise<Uint8Array | undefined>;
  /** Read a range of the bytes. Absent when the store cannot serve ranges. */
  getRange?(range: RangeQuery): Promise<Uint8Array | undefined>;
}

/**
 * Decode only the selected elements of a chunk.
 *
 * `selection` has one entry per axis of the chunk, and only `from` matters
 * here. The result has one axis per entry, with the selected elements in
 * order. An axis selected by an integer has length 1. Resolves to `undefined`
 * for a chunk that was never written.
 */
type DecodePartial<D extends DataType> = (
  getter: ByteGetter,
  selection: Projection[],
) => Promise<Chunk<D> | undefined>;

type ChunkMetadata<D extends DataType> = {
  dataType: D;
  shape: number[];
  codecs: CodecMetadata[];
  fillValue: Scalar<D> | null;
};

type CodecEntry = {
  fromConfig: (config: unknown, meta: ChunkMetadata<DataType>) => Codec;
  kind?: "array_to_array" | "array_to_bytes" | "bytes_to_bytes";
};

// oxlint-disable-next-line typescript/no-redundant-type-constituents -- numcodecs re-exports Codec via an extensionless path under NodeNext.
type Codec = _Codec & {
  kind: CodecEntry["kind"];
  // Array-to-array codecs that change the data type (e.g. cast_value) must
  // implement this to describe the metadata after encoding. The pipeline
  // calls it so that subsequent codecs (especially bytes) see the correct type.
  getEncodedMeta?: (meta: ChunkMetadata<DataType>) => ChunkMetadata<DataType>;
  // Maps a decoded byte size to the encoded byte size when that's a
  // deterministic function of the input. Used by sharding to compute the
  // shard-index suffix length without fetching the index first.
  computeEncodedSize?: (decodedSize: number) => number;
  // An array-to-bytes codec that knows where elements are in the encoded bytes
  // can implement this to read only the bytes a selection needs.
  decodePartial?: DecodePartial<DataType>;
};

function createDefaultRegistry(): Map<string, () => Promise<CodecEntry>> {
  let blosc = () => import("numcodecs/blosc").then((m) => m.default);
  let lz4 = () => import("numcodecs/lz4").then((m) => m.default);
  let zstd = () => import("numcodecs/zstd").then((m) => m.default);
  let gzip = () => GzipCodec;
  let zlib = () => ZlibCodec;
  return (
    new Map()
      // v3 codecs
      .set("blosc", blosc)
      .set("lz4", lz4)
      .set("zstd", zstd)
      .set("gzip", gzip)
      .set("zlib", zlib)
      .set("transpose", () => TransposeCodec)
      .set("bytes", () => BytesCodec)
      .set("crc32c", () => Crc32cCodec)
      .set("vlen-utf8", () => VLenUTF8)
      .set("json2", () => JsonCodec)
      .set("bitround", () => BitroundCodec)
      .set("cast_value", () => CastValueCodec)
      .set("scale_offset", () => ScaleOffsetCodec)
      // numcodecs (v2 compat)
      .set("numcodecs.blosc", blosc)
      .set("numcodecs.lz4", lz4)
      .set("numcodecs.zstd", zstd)
      .set("numcodecs.gzip", gzip)
      .set("numcodecs.zlib", zlib)
      .set("numcodecs.vlen-utf8", () => VLenUTF8)
      .set("numcodecs.shuffle", () => ShuffleCodec)
      .set("numcodecs.delta", () => DeltaCodec)
      .set("numcodecs.bitround", () => BitroundCodec)
      .set("numcodecs.json2", () => JsonCodec)
  );
}

export const registry: Map<string, () => Promise<CodecEntry>> = createDefaultRegistry();

export function createCodecPipeline<Dtype extends DataType>(
  chunkMetadata: ChunkMetadata<Dtype>,
): {
  encode(chunk: Chunk<Dtype>): Promise<Uint8Array>;
  decode(bytes: Uint8Array): Promise<Chunk<Dtype>>;
  computeEncodedSize(decodedSize: number): Promise<number>;
  /** Resolves to `undefined` when these codecs can only decode whole chunks. */
  getPartialDecoder(): Promise<DecodePartial<Dtype> | undefined>;
} {
  // Lazily load codecs on first use. The promise is shared by all methods.
  let codecsPromise: ReturnType<typeof loadCodecs<Dtype>> | undefined;
  function getCodecs() {
    if (!codecsPromise) codecsPromise = loadCodecs(chunkMetadata);
    return codecsPromise;
  }
  async function runStep<T>(
    direction: "encode" | "decode",
    codec: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    try {
      return await fn();
    } catch (cause) {
      throw new CodecPipelineError({ direction, codec, cause });
    }
  }
  return {
    async encode(chunk: Chunk<Dtype>): Promise<Uint8Array> {
      let codecs = await getCodecs();
      for (const { name, codec } of codecs.arrayToArray) {
        chunk = await runStep("encode", name, () => codec.encode(chunk));
      }
      let bytes = await runStep("encode", codecs.arrayToBytes.name, () =>
        codecs.arrayToBytes.codec.encode(chunk),
      );
      for (const { name, codec } of codecs.bytesToBytes) {
        bytes = await runStep("encode", name, () => codec.encode(bytes));
      }
      return bytes;
    },
    async decode(bytes: Uint8Array): Promise<Chunk<Dtype>> {
      let codecs = await getCodecs();
      for (let i = codecs.bytesToBytes.length - 1; i >= 0; i--) {
        const { name, codec } = codecs.bytesToBytes[i];
        bytes = await runStep("decode", name, () => codec.decode(bytes));
      }
      let chunk = await runStep("decode", codecs.arrayToBytes.name, () =>
        codecs.arrayToBytes.codec.decode(bytes),
      );
      for (let i = codecs.arrayToArray.length - 1; i >= 0; i--) {
        const { name, codec } = codecs.arrayToArray[i];
        chunk = await runStep("decode", name, () => codec.decode(chunk));
      }
      return chunk;
    },
    async computeEncodedSize(decodedSize: number): Promise<number> {
      let codecs = await getCodecs();
      let size = applyEncodedSize(
        codecs.arrayToBytes.name,
        codecs.arrayToBytes.codec,
        decodedSize,
      );
      for (const { name, codec } of codecs.bytesToBytes) {
        size = applyEncodedSize(name, codec, size);
      }
      return size;
    },
    async getPartialDecoder(): Promise<DecodePartial<Dtype> | undefined> {
      // Any codec around the array-to-bytes codec needs the whole chunk.
      if (chunkMetadata.codecs.length > 1) return undefined;
      // A codec that fails to load is reported when a chunk is decoded.
      let codecs = await getCodecs().catch(() => undefined);
      if (!codecs || codecs.arrayToArray.length > 0 || codecs.bytesToBytes.length > 0) {
        return undefined;
      }
      let { name, codec } = codecs.arrayToBytes;
      if (!codec.decodePartial) return undefined;
      return async (getter, selection) => {
        // A failed read is not a codec error, so it is rethrown as it is.
        let readError: { cause: unknown } | undefined;
        let read = async <T>(fn: () => Promise<T>): Promise<T> => {
          try {
            return await fn();
          } catch (cause) {
            readError = { cause };
            throw cause;
          }
        };
        try {
          return await codec.decodePartial?.(
            {
              get: () => read(() => getter.get()),
              getRange:
                getter.getRange && ((range) => read(() => getter.getRange!(range))),
            },
            selection,
          );
        } catch (cause) {
          if (readError?.cause === cause) throw cause;
          throw new CodecPipelineError({ direction: "decode", codec: name, cause });
        }
      };
    },
  };
}

function applyEncodedSize(
  name: string,
  codec: { computeEncodedSize?: (n: number) => number },
  size: number,
): number {
  if (!codec.computeEncodedSize) {
    throw new InvalidMetadataError(
      `Codec "${name}" cannot compute its encoded size; it is not a fixed-size codec and cannot be used in a sharding index pipeline`,
    );
  }
  return codec.computeEncodedSize(size);
}

type ArrayToArrayCodec<D extends DataType> = {
  encode: (data: Chunk<D>) => Promise<Chunk<D>> | Chunk<D>;
  decode: (data: Chunk<D>) => Promise<Chunk<D>> | Chunk<D>;
};

type ArrayToBytesCodec<D extends DataType> = {
  encode: (data: Chunk<D>) => Promise<Uint8Array> | Uint8Array;
  decode: (data: Uint8Array) => Promise<Chunk<D>> | Chunk<D>;
  computeEncodedSize?: (decodedSize: number) => number;
  decodePartial?: DecodePartial<D>;
};

type BytesToBytesCodec = {
  encode: (data: Uint8Array) => Promise<Uint8Array>;
  decode: (data: Uint8Array) => Promise<Uint8Array>;
  computeEncodedSize?: (decodedSize: number) => number;
};

type Named<T> = { name: string; codec: T };

async function loadCodecs<D extends DataType>(chunkMeta: ChunkMetadata<D>) {
  let promises = chunkMeta.codecs.map(async (meta) => {
    let Codec = await registry.get(meta.name)?.();
    if (!Codec) {
      throw new UnknownCodecError(meta.name);
    }
    return { Codec, meta };
  });
  let arrayToArray: Named<ArrayToArrayCodec<D>>[] = [];
  let arrayToBytes: Named<ArrayToBytesCodec<D>> | undefined;
  let bytesToBytes: Named<BytesToBytesCodec>[] = [];
  // Track the "current" data type through the codec chain. Array-to-array
  // codecs like cast_value may change the type, and subsequent codecs
  // (especially bytes) need to see the updated type.
  let currentMeta = { ...chunkMeta };
  for (let pending of promises) {
    let { Codec, meta } = await pending;
    let codec = Codec.fromConfig(meta.configuration, currentMeta);
    switch (codec.kind) {
      case "array_to_array":
        arrayToArray.push({
          name: meta.name,
          codec: codec as unknown as ArrayToArrayCodec<D>,
        });
        // Array-to-array codecs like cast_value may change the data type
        // (and derived metadata like fill_value) between the array's
        // declared type and what's stored on disk. We call getEncodedMeta
        // so that subsequent codecs in the chain — especially the bytes
        // codec — see the correct on-disk type and fill value.
        if (codec.getEncodedMeta) {
          currentMeta = codec.getEncodedMeta(currentMeta) as ChunkMetadata<D>;
        }
        break;
      case "array_to_bytes":
        arrayToBytes = {
          name: meta.name,
          codec: codec as unknown as ArrayToBytesCodec<D>,
        };
        break;
      default:
        bytesToBytes.push({
          name: meta.name,
          codec: codec as unknown as BytesToBytesCodec,
        });
    }
  }
  if (!arrayToBytes) {
    if (!isTypedArrayLikeMeta(currentMeta)) {
      throw new InvalidMetadataError(
        `Cannot encode ${currentMeta.dataType} to bytes without a codec`,
      );
    }
    arrayToBytes = {
      name: "bytes",
      codec: BytesCodec.fromConfig(
        { endian: "little" },
        currentMeta,
      ) as unknown as ArrayToBytesCodec<D>,
    };
  }
  return {
    arrayToArray,
    arrayToBytes,
    bytesToBytes,
  };
}

function isTypedArrayLikeMeta<D extends DataType>(
  meta: ChunkMetadata<D>,
): meta is ChunkMetadata<Exclude<D, "v2:object" | "string">> {
  return meta.dataType !== "v2:object" && meta.dataType !== "string";
}
