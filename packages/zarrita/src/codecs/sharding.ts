import type { GetOptions, Readable } from "@zarrita/storage";

import { createCodecPipeline } from "../codecs.js";
import { UnsupportedError } from "../errors.js";
import type { Location } from "../hierarchy.js";
import type { Chunk } from "../metadata.js";
import { SharedRequest } from "../shared-request.js";
import type { ShardingCodecMetadata } from "../util.js";

const MAX_BIG_UINT = 18446744073709551615n;

export function createShardedChunkGetter(
  location: Location<Readable>,
  shardShape: number[],
  encodeShardKey: (coord: number[]) => string,
  shardingConfig: ShardingCodecMetadata["configuration"],
) {
  if (!location.store.getRange) {
    throw new UnsupportedError("sharding requires a store with getRange");
  }
  let getRange = location.store.getRange.bind(location.store);
  let indexShape = shardShape.map((d, i) => d / shardingConfig.chunk_shape[i]);
  let indexCodec = createCodecPipeline({
    dataType: "uint64",
    shape: [...indexShape, 2],
    codecs: shardingConfig.index_codecs,
    fillValue: null,
  });

  // The shard index is a uint64 array with shape [...indexShape, 2]
  // (offset, length) per inner chunk. Its on-disk size depends on the
  // index_codecs pipeline — e.g. crc32c appends 4 bytes — so we ask the
  // pipeline rather than hardcoding any constant.
  let rawIndexSize = 16 * indexShape.reduce((a, b) => a * b, 1);
  // The index is appended to the shard by default, but writers may place it
  // first (`index_location: "start"`) to avoid rewriting the shard tail when
  // appending chunks. Offsets in the index are absolute either way.
  let indexLocation = shardingConfig.index_location ?? "end";
  let cache: Record<string, SharedRequest<Chunk<"uint64"> | null>> = {};
  return async (chunkCoord: number[], options?: GetOptions) => {
    let shardCoord = chunkCoord.map((d, i) => Math.floor(d / indexShape[i]));
    let shardPath = location.resolve(encodeShardKey(shardCoord)).path;

    // Reads in the same shard share one index fetch. It is cancelled only
    // once every read waiting on it has aborted, and a cancelled or failed
    // fetch is replaced so later reads start a fresh one.
    let request = cache[shardPath];
    if (!request || request.abandoned) {
      let created = new SharedRequest(async (signal) => {
        try {
          let indexLength = await indexCodec.computeEncodedSize(rawIndexSize);
          let bytes = await getRange(
            shardPath,
            indexLocation === "start"
              ? { offset: 0, length: indexLength }
              : { suffixLength: indexLength },
            { ...options, signal },
          );
          return bytes ? await indexCodec.decode(bytes) : null;
        } catch (err) {
          if (cache[shardPath] === created) delete cache[shardPath];
          throw err;
        }
      });
      request = cache[shardPath] = created;
    }
    let index = await request.join(options?.signal);

    if (index === null) {
      return undefined;
    }

    let { data, shape, stride } = index;
    let linearOffset = chunkCoord
      .map((d, i) => d % shape[i])
      .reduce((acc, sel, idx) => acc + sel * stride[idx], 0);

    let offset = data[linearOffset];
    let length = data[linearOffset + 1];
    // write null chunk when 2^64-1 indicates fill value
    if (offset === MAX_BIG_UINT && length === MAX_BIG_UINT) {
      return undefined;
    }
    return getRange(
      shardPath,
      {
        offset: Number(offset),
        length: Number(length),
      },
      options,
    );
  };
}
