import { test } from "node:test";
import assert from "node:assert/strict";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createStaticCompressor, isCompressible, pickEncoding } from "./static-compress.mjs";

const BIG = Buffer.from("const value = 'panel';\n".repeat(400));

test("pickEncoding prefers brotli, falls back to gzip and honours q=0", () => {
  assert.equal(pickEncoding("gzip, deflate, br"), "br");
  assert.equal(pickEncoding("gzip, deflate"), "gzip");
  assert.equal(pickEncoding("br;q=0, gzip;q=0.5"), "gzip");
  assert.equal(pickEncoding("br;q=0, gzip;q=0"), null);
  assert.equal(pickEncoding("identity"), null);
  assert.equal(pickEncoding(""), null);
  assert.equal(pickEncoding(undefined), null);
  assert.equal(pickEncoding(["gzip"]), null);
});

test("isCompressible covers text assets above the minimum size only", () => {
  assert.equal(isCompressible(".js", 5000), true);
  assert.equal(isCompressible(".JSON", 5000), true);
  assert.equal(isCompressible(".js", 200), false);
  assert.equal(isCompressible(".woff2", 5_000_000), false);
  assert.equal(isCompressible(".png", 5_000_000), false);
});

test("encode round-trips with brotli and gzip", () => {
  const c = createStaticCompressor();
  const br = c.encode({ file: "/a.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "br" });
  assert.equal(br.encoding, "br");
  assert.ok(br.body.length < BIG.length);
  assert.deepEqual(brotliDecompressSync(br.body), BIG);
  const gz = c.encode({ file: "/a.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "gzip" });
  assert.equal(gz.encoding, "gzip");
  assert.deepEqual(gunzipSync(gz.body), BIG);
});

test("encode returns null when the client or the file does not qualify", () => {
  const c = createStaticCompressor();
  assert.equal(c.encode({ file: "/a.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "" }), null);
  assert.equal(c.encode({ file: "/a.png", ext: ".png", raw: BIG, mtimeMs: 1, acceptEncoding: "br" }), null);
  assert.equal(c.encode({ file: "/s.js", ext: ".js", raw: Buffer.from("tiny"), mtimeMs: 1, acceptEncoding: "br" }), null);
});

test("the cache is reused for the same version and replaced when the file changes", () => {
  const c = createStaticCompressor();
  const first = c.encode({ file: "/a.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "br" });
  const again = c.encode({ file: "/a.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "br" });
  assert.equal(again.body, first.body, "same buffer instance: served from the cache");
  assert.equal(c.stats().entries, 1);
  const changed = Buffer.concat([BIG, Buffer.from("// new build\n")]);
  const next = c.encode({ file: "/a.js", ext: ".js", raw: changed, mtimeMs: 2, acceptEncoding: "br" });
  assert.deepEqual(brotliDecompressSync(next.body), changed);
  assert.equal(c.stats().entries, 1);
  assert.equal(c.stats().bytes, next.body.length);
});

test("the cache drops the oldest entries past its byte limit", () => {
  const one = createStaticCompressor().encode({ file: "/x.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "br" });
  const c = createStaticCompressor({ maxBytes: one.body.length * 2 });
  for (const name of ["/a.js", "/b.js", "/c.js"]) {
    c.encode({ file: name, ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "br" });
  }
  assert.equal(c.stats().entries, 2);
  assert.ok(c.stats().bytes <= one.body.length * 2);
});

test("an entry larger than the whole cache is served but not stored", () => {
  const c = createStaticCompressor({ maxBytes: 8 });
  const out = c.encode({ file: "/a.js", ext: ".js", raw: BIG, mtimeMs: 1, acceptEncoding: "br" });
  assert.deepEqual(brotliDecompressSync(out.body), BIG);
  assert.equal(c.stats().entries, 0);
  assert.equal(c.stats().bytes, 0);
});
