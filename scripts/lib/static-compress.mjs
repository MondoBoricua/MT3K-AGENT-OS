// Compresses static responses (brotli or gzip) and remembers the result per file version,
// so a file is compressed once and every later request is a memory read.
import { brotliCompressSync, gzipSync, constants as zlib } from "node:zlib";

const COMPRESSIBLE_EXT = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".webmanifest", ".txt", ".map"]);
const MIN_BYTES = 1024; // below this the headers cost more than the saving
const DEFAULT_CACHE_BYTES = 48 * 1024 * 1024;
// quality 5: close to gzip -9 in time, clearly smaller output; the max quality blocks the event loop for seconds
const BROTLI_QUALITY = 5;
const GZIP_LEVEL = 6;

/** Encoding the client accepts, preferring brotli. `q=0` means "not acceptable". */
export function pickEncoding(acceptEncoding) {
  if (typeof acceptEncoding !== "string" || !acceptEncoding) return null;
  const accepted = new Map();
  for (const part of acceptEncoding.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    accepted.set(name.trim(), Number.isFinite(weight) ? weight : 0);
  }
  if ((accepted.get("br") ?? 0) > 0) return "br";
  if ((accepted.get("gzip") ?? 0) > 0) return "gzip";
  return null;
}

export function isCompressible(ext, byteLength) {
  return COMPRESSIBLE_EXT.has(String(ext).toLowerCase()) && byteLength >= MIN_BYTES;
}

function compress(raw, encoding) {
  if (encoding === "br") {
    return brotliCompressSync(raw, {
      params: { [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length },
    });
  }
  return gzipSync(raw, { level: GZIP_LEVEL });
}

/**
 * Cache of compressed bodies keyed by file, encoding and version (mtime + size).
 * Oldest entries are dropped once the total passes `maxBytes`.
 */
export function createStaticCompressor({ maxBytes = DEFAULT_CACHE_BYTES } = {}) {
  const cache = new Map(); // key → { version, body }
  let totalBytes = 0;

  const drop = (key) => {
    const entry = cache.get(key);
    if (!entry) return;
    totalBytes -= entry.body.length;
    cache.delete(key);
  };

  /**
   * @returns {{ body: Buffer, encoding: string } | null} null when the response should go out as is
   */
  function encode({ file, ext, raw, mtimeMs, acceptEncoding }) {
    const encoding = pickEncoding(acceptEncoding);
    if (!encoding || !isCompressible(ext, raw.length)) return null;
    const key = `${encoding}|${file}`;
    const version = `${mtimeMs}|${raw.length}`;
    const hit = cache.get(key);
    if (hit && hit.version === version) {
      cache.delete(key); // re-insert: Map order doubles as recency
      cache.set(key, hit);
      return { body: hit.body, encoding };
    }
    let body;
    try {
      body = compress(raw, encoding);
    } catch {
      return null; // never fail a response because compression did
    }
    if (body.length >= raw.length) return null;
    drop(key);
    if (body.length <= maxBytes) {
      cache.set(key, { version, body });
      totalBytes += body.length;
      for (const oldest of cache.keys()) {
        if (totalBytes <= maxBytes) break;
        if (oldest !== key) drop(oldest);
      }
    }
    return { body, encoding };
  }

  return { encode, stats: () => ({ entries: cache.size, bytes: totalBytes }) };
}
