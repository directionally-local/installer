import type { AnalyticsBucket } from "../src/analytics-outbox.js";

/**
 * In-memory R2 bucket for tests (ENG-1259): objects are gzip bytes, list sizes are byte lengths.
 * failPut throws before storing; throwAfterPut stores the object then throws once (an ambiguous
 * write: the object landed but the caller saw an error).
 */
export interface FakeBucket extends AnalyticsBucket {
  objects: Map<string, Uint8Array>;
  failPut: boolean;
  throwAfterPut: number;
  putCount: number;
}

export function fakeBucket(): FakeBucket {
  const objects = new Map<string, Uint8Array>();
  const bucket: FakeBucket = {
    objects,
    failPut: false,
    throwAfterPut: 0,
    putCount: 0,
    async put(key, value) {
      if (bucket.failPut) throw new Error("r2 down");
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);
      objects.set(key, bytes);
      bucket.putCount += 1;
      if (bucket.throwAfterPut > 0) {
        bucket.throwAfterPut -= 1;
        throw new Error("r2 ambiguous write");
      }
    },
    async get(key) {
      const bytes = objects.get(key);
      if (bytes === undefined) return null;
      return {
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        text: async () => new TextDecoder().decode(bytes),
      };
    },
    async list(options) {
      const all = [...objects.keys()].filter((k) => k.startsWith(options?.prefix ?? "")).sort();
      const start = options?.cursor ? all.indexOf(options.cursor) : 0;
      const limit = options?.limit ?? 1000;
      const page = all.slice(start, start + limit);
      const truncated = start + page.length < all.length;
      return { objects: page.map((key) => ({ key, size: objects.get(key)!.byteLength })), truncated, cursor: truncated ? all[start + page.length] : undefined };
    },
  };
  return bucket;
}
