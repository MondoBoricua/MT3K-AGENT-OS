import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  KITTY_APC_MAX_BYTES,
  KITTY_FILTER_MODE,
  KITTY_IMAGE_MAX_BYTES,
  KITTY_IMAGE_MAX_DIM,
  createKittyFilter,
  validatePngBounds,
} from "./kitty-filter.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(__dirname, "fixtures", "kitty-sample.bin"));
const PH_BYTES = Buffer.from([0xf4, 0x8e, 0xbb, 0xae]);
const APC_PREFIX = Buffer.from("\x1b_G");

function runSlices(buf, offsets, opts) {
  const filter = createKittyFilter(opts);
  const parts = [];
  let prev = 0;
  for (const cut of offsets) {
    if (cut > prev && cut < buf.length) {
      parts.push(filter.push(buf.subarray(prev, cut)));
      prev = cut;
    }
  }
  parts.push(filter.push(buf.subarray(prev)));
  parts.push(filter.flush());
  return { out: Buffer.concat(parts), stats: filter.stats() };
}

test("fixture: strips all Kitty APC sequences and blanks placeholders with >=95% reduction", () => {
  assert.ok(FIXTURE.includes(APC_PREFIX), "fixture must contain Kitty APC");
  assert.ok(FIXTURE.includes(PH_BYTES), "fixture must contain U+10EEEE placeholders");

  const unsliced = runSlices(FIXTURE, []);
  assert.equal(unsliced.out.includes(APC_PREFIX), false, "output must not contain ESC _ G");
  assert.equal(unsliced.out.includes(PH_BYTES), false, "output must not contain U+10EEEE");
  assert.equal(unsliced.stats.apcStripped, 3);
  assert.equal(unsliced.stats.placeholdersBlanked, 6);

  const reduction = 1 - unsliced.out.length / FIXTURE.length;
  assert.ok(reduction >= 0.95, `expected >=95% reduction, got ${(reduction * 100).toFixed(2)}%`);

  // Verify SGR color prefix before the 6 blanked placeholder spaces and trailing text survive intact
  const text = unsliced.out.toString("utf8");
  assert.ok(text.includes("\x1b[38;2;96;70;210m      "), "foreground SGR + 6 spaces preserved");
  assert.ok(text.includes("DONE\r\n"), "trailing bytes preserved");
});

test("fixture: awkward chunk splits (inside ESC _, base64, ST, placeholder & diacritics) match unsliced byte-for-byte", () => {
  const unsliced = runSlices(FIXTURE, []).out;

  // Locate exact tricky offsets in fixture
  const apcIdx = FIXTURE.indexOf(APC_PREFIX);
  const stIdx = FIXTURE.indexOf(Buffer.from("\x1b\\"), apcIdx);
  const phIdx = FIXTURE.indexOf(PH_BYTES);
  assert.ok(apcIdx > 0 && stIdx > apcIdx && phIdx > 0);

  const awkwardCuts = [
    phIdx + 1, // inside U+10EEEE byte 1/4
    phIdx + 2, // inside U+10EEEE byte 2/4
    phIdx + 3, // inside U+10EEEE byte 3/4
    phIdx + 4, // right between U+10EEEE and first combining diacritic
    phIdx + 5, // inside 2-byte combining diacritic
    apcIdx + 1, // right between ESC and _
    apcIdx + 2, // right between ESC _ and G
    apcIdx + 25, // inside header
    apcIdx + 200, // inside base64 payload
    stIdx + 1, // right between ESC and \ of ST terminator
  ].sort((a, b) => a - b);

  const awkward = runSlices(FIXTURE, awkwardCuts);
  assert.equal(awkward.out.equals(unsliced), true, "awkward cuts must match unsliced output");

  // Also verify 1-byte chunks over the entire fixture
  const oneByte = createKittyFilter();
  const oneParts = [];
  for (let i = 0; i < FIXTURE.length; i++) {
    oneParts.push(oneByte.push(FIXTURE.subarray(i, i + 1)));
  }
  oneParts.push(oneByte.flush());
  assert.equal(Buffer.concat(oneParts).equals(unsliced), true, "1-byte cuts must match unsliced output");
});

test("tolerates BEL terminator, bounds unterminated APC and resyncs, preserves non-Kitty escapes", () => {
  // BEL-terminated Kitty APC
  const belInput = Buffer.from("before\x1b_Ga=p,i=1;AAAA\x07after");
  assert.equal(runSlices(belInput, [7, 8, 9, 15]).out.toString("utf8"), "beforeafter");

  // Closed oversized APC exceeding maxApcBytes must be dropped whole with zero leaked content (Security 5)
  const limit = 32;
  const closedOversized = Buffer.from(`PRE\x1b_Ga=T,i=7,f=100;${"A".repeat(48)}\x1b\\END`);
  const closedRes = runSlices(closedOversized, [4, 5, 12, 30, 50], { maxApcBytes: limit });
  assert.equal(closedRes.stats.droppedUnterminated, 1);
  assert.equal(closedRes.out.toString("utf8"), "PREEND", "closed oversized APC must never leak tail bytes as text");

  // Unterminated APC exceeding maxApcBytes drops and resyncs cleanly on CSI / newline / maxApcDiscardBytes
  const unterminated = Buffer.concat([
    Buffer.from("PRE"),
    Buffer.from("\x1b_G"),
    Buffer.alloc(limit, 0x41), // exceeds maxApcBytes=32
    Buffer.from("\nRESYNCED\x1b[32mOK\x1b[0m"),
  ]);
  const res = runSlices(unterminated, [4, 5, 12], { maxApcBytes: limit });
  assert.equal(res.stats.droppedUnterminated, 1);
  assert.equal(res.out.toString("utf8"), "PRE\nRESYNCED\x1b[32mOK\x1b[0m");
  assert.equal(res.out.includes(APC_PREFIX), false);

  // Unterminated APC resyncs immediately on CSI without leaking payload bytes
  const csiResync = Buffer.from(`PRE\x1b_G${"B".repeat(200)}\x1b[32mAFTER\x1b[0m`);
  const csiRes = runSlices(csiResync, [10, 60], { maxApcBytes: 16 });
  assert.equal(csiRes.stats.droppedUnterminated, 1);
  assert.equal(csiRes.out.toString("utf8"), "PRE\x1b[32mAFTER\x1b[0m");

  // Non-Kitty APC (ESC _ X ...), CSI SGR, and OSC survive untouched
  const nonKitty = Buffer.from("\x1b[31mred\x1b]0;title\x07\x1b_Xother\x1b\\end");
  assert.equal(runSlices(nonKitty, [1, 2, 10, 18, 19]).out.toString("utf8"), nonKitty.toString("utf8"));
  assert.equal(KITTY_APC_MAX_BYTES, 16 * 1024);
});

test("passthrough mode and onApc side-channel hook work without rewriting the filter", () => {
  const pass = runSlices(FIXTURE, [100, 500], { mode: KITTY_FILTER_MODE.PASSTHROUGH });
  assert.equal(pass.out.equals(FIXTURE), true);

  const captured = [];
  const withHook = runSlices(FIXTURE, [50, 2000], { onApc: (buf) => captured.push(buf) });
  assert.equal(captured.length, 3);
  assert.ok(captured[0].toString("latin1").startsWith("\x1b_Ga=T"));
  assert.ok(captured[2].toString("latin1").startsWith("\x1b_Ga=p"));
  assert.equal(withHook.out.includes(APC_PREFIX), false);
});

test("CAN (0x18) and SUB (0x1a) cancel incomplete APC so recovery repaints are not swallowed", () => {
  const k = createKittyFilter();
  assert.equal(k.push("\x1b_Gpartial").length, 0);
  const recovered = k.push("\x18paint");
  assert.equal(recovered.toString("utf8"), "\x18paint");
  assert.equal(k.stats().droppedUnterminated, 1);

  const k2 = createKittyFilter();
  assert.equal(k2.push("\x1b_Gpartial2").length, 0);
  assert.equal(k2.push("\x1aok").toString("utf8"), "\x1aok");
});

// Helper: generates a minimal valid synthetic RGBA PNG using node:zlib
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeSyntheticPng(width, height, rgba = [255, 0, 128, 255]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const off = y * rowSize + 1 + x * 4;
      raw[off] = rgba[0];
      raw[off + 1] = rgba[1];
      raw[off + 2] = rgba[2];
      raw[off + 3] = rgba[3];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeKittyPng(png, { id = 42, cols = 6, rows = 4, chunkSize = 64 } = {}) {
  const b64 = png.toString("base64");
  const parts = [];
  for (let off = 0; off < b64.length; off += chunkSize) {
    const slice = b64.slice(off, off + chunkSize);
    const more = off + chunkSize < b64.length ? 1 : 0;
    if (off === 0) {
      parts.push(`\x1b_Ga=T,U=1,q=2,f=100,i=${id},c=${cols},r=${rows},p=1,m=${more};${slice}\x1b\\`);
    } else {
      parts.push(`\x1b_Gm=${more},q=2;${slice}\x1b\\`);
    }
  }
  return Buffer.from(parts.join(""), "latin1");
}

test("images mode: assembles chunked PNG cut at awkward offsets, strips APC, preserves placeholders", () => {
  const png = makeSyntheticPng(4, 3, [10, 200, 30, 255]);
  const placeholder = Buffer.from("\x1b[38;2;0;0;42m\u{10EEEE}\u0305\u0305\u{10EEEE}\u0305\u030d\x1b[39m", "utf8");
  const stream = Buffer.concat([
    Buffer.from("PRE"),
    encodeKittyPng(png, { id: 42, cols: 2, rows: 1, chunkSize: 28 }),
    placeholder,
    Buffer.from("POST"),
  ]);

  // Cut at awkward offsets across ESC _ G, header, base64, ST, and placeholder UTF-8 bytes
  const events = [];
  const cuts = [2, 4, 5, 6, 17, 45, 73, 110, stream.length - 12, stream.length - 9, stream.length - 6];
  const res = runSlices(stream, cuts, {
    mode: KITTY_FILTER_MODE.IMAGES,
    onImage: (ev) => events.push(ev),
  });

  assert.equal(res.out.includes(APC_PREFIX), false, "APC must still be stripped in images mode");
  assert.equal(res.out.includes(PH_BYTES), true, "placeholders must be preserved in images mode");
  assert.equal(res.out.equals(Buffer.concat([Buffer.from("PRE"), placeholder, Buffer.from("POST")])), true);
  assert.equal(res.stats.placeholdersBlanked, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 42);
  assert.equal(events[0].cols, 2);
  assert.equal(events[0].rows, 1);
  assert.equal(typeof events[0].hash, "string");
  assert.equal(events[0].pngB64, png.toString("base64"));
});

test("images mode: validates PNG signature and IHDR bounds, drops non-PNG and oversized images without breaking stream", () => {
  const valid = makeSyntheticPng(2, 2);
  assert.equal(validatePngBounds(valid).ok, true);
  assert.equal(validatePngBounds(Buffer.from("not a png at all 12345678901234567890")).ok, false);

  // Forge IHDR with width = 513 (> KITTY_IMAGE_MAX_DIM = 512)
  const tooWide = Buffer.from(valid);
  tooWide.writeUInt32BE(KITTY_IMAGE_MAX_DIM + 1, 16);
  assert.deepEqual(validatePngBounds(tooWide), { ok: false, reason: "dim_bounds" });

  // Forge IHDR with height = 0
  const zeroH = Buffer.from(valid);
  zeroH.writeUInt32BE(0, 20);
  assert.deepEqual(validatePngBounds(zeroH), { ok: false, reason: "dim_bounds" });

  // Oversized decoded PNG (> maxImageBytes)
  assert.equal(validatePngBounds(Buffer.alloc(KITTY_IMAGE_MAX_BYTES + 1), KITTY_IMAGE_MAX_BYTES).ok, false);

  const events = [];
  const filter = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    maxImageBytes: 256,
    onImage: (ev) => events.push(ev),
  });
  const notPngApc = Buffer.from(`\x1b_Ga=T,U=1,f=100,i=1,c=2,r=2;${Buffer.from("<html><script>alert(1)</script></html>").toString("base64")}\x1b\\`);
  const tooWideApc = encodeKittyPng(tooWide, { id: 2, cols: 2, rows: 2 });
  const nonDirectApc = Buffer.from(`\x1b_Ga=T,t=f,f=100,i=3,c=2,r=2;${Buffer.from("/etc/passwd").toString("base64")}\x1b\\`);
  const rawRgbaApc = Buffer.from(`\x1b_Ga=T,f=32,i=4,s=1,v=1;AAAA\x1b\\`);
  const oversizedBuf = Buffer.concat([valid, Buffer.alloc(400, 0)]);
  const oversizedApc = encodeKittyPng(oversizedBuf, { id: 5, cols: 2, rows: 2, chunkSize: 120 });
  const goodApc = encodeKittyPng(valid, { id: 6, cols: 2, rows: 2 });

  const out = filter.push(
    Buffer.concat([
      Buffer.from("A"),
      notPngApc,
      tooWideApc,
      nonDirectApc,
      rawRgbaApc,
      oversizedApc,
      Buffer.from("B"),
      goodApc,
      Buffer.from("C"),
    ]),
  );
  assert.equal(out.toString("utf8"), "ABC", "stream must continue cleanly after dropped images");
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 6);
  assert.equal(filter.stats().imagesDropped, 5);
});

test("images mode: deduplicates identical frames and re-sends pngB64 after LRU eviction", () => {
  const pngA = makeSyntheticPng(2, 2, [255, 0, 0, 255]);
  const pngB = makeSyntheticPng(2, 2, [0, 255, 0, 255]);
  const pngC = makeSyntheticPng(2, 2, [0, 0, 255, 255]);
  const events = [];
  const filter = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    maxKnownHashes: 2,
    onImage: (ev) => events.push(ev),
  });

  // 1) A -> sent with pngB64
  filter.push(encodeKittyPng(pngA, { id: 10, cols: 6, rows: 4 }));
  // 2) B -> sent with pngB64
  filter.push(encodeKittyPng(pngB, { id: 10, cols: 6, rows: 4 }));
  // 3) A again -> deduped (NO pngB64), A becomes MRU so B is LRU
  filter.push(encodeKittyPng(pngA, { id: 10, cols: 6, rows: 4 }));
  // 4) C -> evicts B, sent with pngB64
  filter.push(encodeKittyPng(pngC, { id: 10, cols: 6, rows: 4 }));
  // 5) A again -> still in LRU (NO pngB64)
  filter.push(encodeKittyPng(pngA, { id: 10, cols: 6, rows: 4 }));
  // 6) B again -> was evicted, so re-sent WITH pngB64
  filter.push(encodeKittyPng(pngB, { id: 10, cols: 6, rows: 4 }));

  assert.equal(events.length, 6);
  assert.equal(events[0].pngB64, pngA.toString("base64"));
  assert.equal(events[1].pngB64, pngB.toString("base64"));
  assert.equal("pngB64" in events[2], false, "second A must omit pngB64");
  assert.equal(events[2].hash, events[0].hash);
  assert.equal(events[3].pngB64, pngC.toString("base64"));
  assert.equal("pngB64" in events[4], false, "A must still be cached after C evicted B");
  assert.equal(events[5].pngB64, pngB.toString("base64"), "evicted B must re-send pngB64");
  assert.equal(filter.stats().imagesDeduped, 2);
  assert.equal(filter.stats().knownHashes, 2);
});

test("images mode: rate cap pauses viewer with { paused: true } and resumes once sliding window clears", () => {
  const png1 = makeSyntheticPng(4, 4, [1, 2, 3, 255]);
  const png2 = makeSyntheticPng(4, 4, [4, 5, 6, 255]);
  const png3 = makeSyntheticPng(4, 4, [7, 8, 9, 255]);
  const b64Len = png1.toString("base64").length;
  let clock = 1000;
  const events = [];
  const filter = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    maxImageBytesPerSec: b64Len + 140, // allows 1 full SSE image event per second, 2nd triggers cap
    rateWindowMs: 1000,
    now: () => clock,
    onImage: (ev) => events.push(ev),
  });

  // t=1000: png1 fits -> emitted with pngB64
  filter.push(encodeKittyPng(png1, { id: 1, cols: 4, rows: 4 }));
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 1);
  assert.ok(events[0].pngB64);

  // t=1100: png2 exceeds cap -> emits { paused: true }, png2 not cached
  clock = 1100;
  filter.push(encodeKittyPng(png2, { id: 1, cols: 4, rows: 4 }));
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { paused: true });
  assert.equal(filter.stats().ratePaused, true);

  // t=1500: still paused -> png3 dropped without spamming { paused: true }
  clock = 1500;
  filter.push(encodeKittyPng(png3, { id: 1, cols: 4, rows: 4 }));
  assert.equal(events.length, 2);

  // t=2001: window expired -> resumes and emits png2 with pngB64
  clock = 2001;
  assert.equal(filter.stats().ratePaused, false);
  filter.push(encodeKittyPng(png2, { id: 1, cols: 4, rows: 4 }));
  assert.equal(events.length, 3);
  assert.equal(events[2].id, 1);
  assert.equal(events[2].pngB64, png2.toString("base64"));
});

test("Round 2 Security 1: per-viewer budget covers SSE bytes of deduped placements, event count, and input work bytes while terminal text keeps flowing", () => {
  const png = makeSyntheticPng(1, 1, [10, 20, 30, 255]);
  const b64 = png.toString("base64");
  const frame = encodeKittyPng(png, { id: 42, cols: 6, rows: 4, chunkSize: 256 });
  const apc = (h, s = "") => `\x1b_G${h};${s}\x1b\\`;

  // 1) Placement / deduped ref flood hits SSE byte budget and pauses
  const evs = [];
  const f = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => 0,
    maxImageBytesPerSec: b64.length + 140,
    onImage: (e) => evs.push(e),
  });
  f.push(frame);
  let textOut = "";
  for (let i = 0; i < 10; i++) {
    textOut += f.push(apc(`a=p,i=42,c=${1 + (i % 2)}`) + "X").toString("utf8");
  }
  assert.equal(textOut, "XXXXXXXXXX", "terminal text must keep flowing while images are paused");
  assert.equal(evs.length, 2, "must emit initial image + single pause only");
  assert.deepEqual(evs[1], { paused: true });
  assert.equal(f.stats().ratePaused, true);

  // 2) Event count cap pauses rapid deduped re-transmissions even when bytes are small
  const evs2 = [];
  const f2 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => 0,
    maxImageEventsPerSec: 3,
    onImage: (e) => evs2.push(e),
  });
  for (let i = 0; i < 6; i++) f2.push(frame);
  assert.equal(evs2.length, 4); // 3 events + 1 pause
  assert.deepEqual(evs2[3], { paused: true });

  // 3) Input work bytes cap pauses BEFORE hashing repeated frames
  const evs3 = [];
  const f3 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => 0,
    maxImageWorkBytesPerSec: b64.length + 10,
    onImage: (e) => evs3.push(e),
  });
  f3.push(frame);
  f3.push(frame);
  assert.equal(evs3.length, 2);
  assert.deepEqual(evs3[1], { paused: true });
});

test("Round 2 Security 2: continuation chunks never mix IDs, CAN/SUB between APCs and flush/TTL/chunk-cap abort pending transmission", () => {
  const png = makeSyntheticPng(1, 1, [99, 100, 101, 255]);
  const b = png.toString("base64");
  const apc = (h, s = "") => `\x1b_G${h};${s}\x1b\\`;

  // 1) Implicit new transmission for id=8 discards pending id=7 and emits 8 cleanly (never mixes)
  const evs1 = [];
  const f1 = createKittyFilter({ mode: KITTY_FILTER_MODE.IMAGES, onImage: (e) => evs1.push(e) });
  const out1 = [apc("a=T,i=7,f=100,m=1", b.slice(0, 44)), "OK", apc("i=8,f=100", b)]
    .map((x) => f1.push(x).toString("utf8"))
    .join("");
  assert.equal(out1, "OK");
  assert.equal(evs1.length, 1);
  assert.equal(evs1[0].id, 8);
  assert.equal(f1.stats().imagesDropped, 1);

  // 2) CAN (0x18) between APCs cancels pending id=7 and orphan m=0 is dropped
  const evs2 = [];
  const f2 = createKittyFilter({ mode: KITTY_FILTER_MODE.IMAGES, onImage: (e) => evs2.push(e) });
  const out2 = [apc("a=T,i=7,f=100,m=1", b.slice(0, 44)), "\x18OK", apc("m=0", b.slice(44))]
    .map((x) => f2.push(x).toString("utf8"))
    .join("");
  assert.equal(out2, "\x18OK");
  assert.equal(evs2.length, 0);

  // 3) Assembly TTL expiry drops stale pending transmission
  let clock = 1000;
  const evs3 = [];
  const f3 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    assemblyTtlMs: 500,
    now: () => clock,
    onImage: (e) => evs3.push(e),
  });
  f3.push(apc("a=T,i=7,f=100,m=1", b.slice(0, 44)));
  clock = 1600;
  f3.push(apc("m=0", b.slice(44)));
  assert.equal(evs3.length, 0);

  // 4) Chunk count cap drops excessively fragmented transmission
  const evs4 = [];
  const f4 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    maxImageChunks: 3,
    onImage: (e) => evs4.push(e),
  });
  f4.push(apc("a=T,i=7,f=100,m=1", b.slice(0, 16)));
  f4.push(apc("m=1", b.slice(16, 32)));
  f4.push(apc("m=1", b.slice(32, 48)));
  f4.push(apc("m=0", b.slice(48)));
  assert.equal(evs4.length, 0);
});

test("Round 2 Security 3 & PNG structural check: rejected replacement invalidates old id, pause clears meta, truncated PNG rejected", () => {
  const png1 = makeSyntheticPng(1, 1, [10, 10, 10, 255]);
  const png2 = makeSyntheticPng(2, 2, [20, 20, 20, 255]);
  const apc = (h, s = "") => `\x1b_G${h};${s}\x1b\\`;

  // Truncated 33-byte PNG without IDAT/IEND must be rejected
  assert.equal(validatePngBounds(png1.subarray(0, 33)).ok, false);
  assert.equal(validatePngBounds(png1.subarray(0, png1.length - 12)).ok, false); // missing IEND

  // 1) Valid 42, then invalid replacement -> emits { id: 42, clear: true }; later a=p,i=42,c=7 emits nothing
  const evs1 = [];
  const f1 = createKittyFilter({ mode: KITTY_FILTER_MODE.IMAGES, onImage: (e) => evs1.push(e) });
  f1.push(encodeKittyPng(png1, { id: 42, cols: 6, rows: 4 }));
  f1.push(apc("a=T,f=100,i=42", "!!!!"));
  f1.push(apc("a=p,i=42,c=7"));
  assert.equal(evs1.length, 2);
  assert.equal(evs1[0].id, 42);
  assert.ok(evs1[0].pngB64);
  assert.deepEqual(evs1[1], { id: 42, clear: true });

  // 2) Valid 42, then replacement exceeds budget -> pauses & clears meta so 42 cannot be revived via a=p after unpause
  let clock = 0;
  const evs2 = [];
  const f2 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    maxImageBytesPerSec: png1.toString("base64").length + 140,
    rateWindowMs: 1000,
    now: () => clock,
    onImage: (e) => evs2.push(e),
  });
  f2.push(encodeKittyPng(png1, { id: 42, cols: 6, rows: 4 }));
  clock = 100;
  f2.push(encodeKittyPng(png2, { id: 42, cols: 6, rows: 4 }));
  clock = 1200;
  f2.push(apc("a=p,i=42,c=8")); // must NOT revive stale 42!
  assert.equal(evs2.length, 2);
  assert.deepEqual(evs2[1], { paused: true });
});

test("Round 3 Security 1: aborted multi-chunk starts charge work budget before copying and trigger pause", () => {
  const png = makeSyntheticPng(1, 1, [12, 34, 56, 255]);
  const b = png.toString("base64");
  const frame = encodeKittyPng(png, { id: 42, cols: 6, rows: 4, chunkSize: 256 });
  const start = `\x1b_Ga=T,i=7,f=100,m=1;${b.slice(0, 44)}\x1b\\`;
  const evs = [];
  const f = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => 0,
    maxImageWorkBytesPerSec: 100,
    onImage: (e) => evs.push(e),
  });
  let out = "";
  for (const x of [start, start, start, "OK", frame]) {
    out += f.push(x).toString("utf8");
  }
  assert.equal(out, "OK");
  assert.deepEqual(evs, [{ paused: true }]);
  assert.equal(f.stats().ratePaused, true);
  assert.ok(f.stats().imagesDropped >= 3);
});

test("Round 3 Security 3A: oversized single APC for existing id invalidates old image instead of reviving it on placement", () => {
  const png = makeSyntheticPng(1, 1, [77, 88, 99, 255]);
  const frame = encodeKittyPng(png, { id: 42, cols: 6, rows: 4, chunkSize: 256 });
  const bigApc = `\x1b_Ga=T,i=42,f=100;${"A".repeat(16384)}\x1b\\`;
  const place = `\x1b_Ga=p,i=42,c=1;\x1b\\`;
  const evs = [];
  const f = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => 0,
    onImage: (e) => evs.push(e),
  });
  const out = [frame, bigApc, place].map((x) => f.push(x).toString("utf8")).join("");
  assert.equal(out, "");
  assert.equal(evs.length, 2);
  assert.equal(evs[0].id, 42);
  assert.ok(evs[0].pngB64);
  assert.deepEqual(evs[1], { id: 42, clear: true });
  assert.equal(f.stats().imagesDropped, 1);
});

test("Round 3 Security 5: APCs larger than 64 KiB are dropped whole in strip and images modes even with split ST", () => {
  for (const mode of [KITTY_FILTER_MODE.STRIP, KITTY_FILTER_MODE.IMAGES]) {
    for (const n of [32, 16384, 65536, 200000]) {
      const f = createKittyFilter({ mode, ...(n === 32 ? { maxApcBytes: 32 } : {}) });
      const big = `PRE\x1b_Ga=T,i=42,f=100;${"A".repeat(n)}\x1b\\END`;
      // Split right inside ESC \ terminator (-5 splits before '\x1b\\END' or -4 splits between ESC and \)
      const out1 = f.push(big.slice(0, -4)).toString("utf8") + f.push(big.slice(-4)).toString("utf8");
      assert.equal(out1, "PREEND", `mode=${mode} n=${n} must never leak APC bytes`);
    }
  }
});

test("Round 4 Security 3A: oversized APC with id crossing 512-byte boundary or header > maxApcBytes still invalidates old image", () => {
  const png = makeSyntheticPng(1, 1, [33, 44, 55, 255]);
  const frame = encodeKittyPng(png, { id: 42, cols: 6, rows: 4, chunkSize: 256 });
  const apc = (h, s = "") => `\x1b_G${h};${s}\x1b\\`;

  // 1) id=42 straddling byte 512 of control data
  const header = "a=T,f=100,z=";
  const longHeader = header + "0".repeat(509 - header.length - 4) + ",i=42";
  const evs1 = [];
  const f1 = createKittyFilter({ mode: KITTY_FILTER_MODE.IMAGES, now: () => 0, onImage: (e) => evs1.push(e) });
  for (const x of [frame, apc(longHeader, "A".repeat(16384)), apc("a=p,i=42,c=1")]) f1.push(x);
  assert.equal(evs1.length, 2);
  assert.deepEqual(evs1[1], { id: 42, clear: true });

  // 2) control header itself exceeds maxApcBytes with no ';' before limit -> conservatively invalidates all active ids
  const hugeHeader = "a=T,f=100,z=" + "0".repeat(16380) + ",i=42";
  const evs2 = [];
  const f2 = createKittyFilter({ mode: KITTY_FILTER_MODE.IMAGES, now: () => 0, onImage: (e) => evs2.push(e) });
  for (const x of [frame, apc(hugeHeader, "AAAA"), apc("a=p,i=42,c=1")]) f2.push(x);
  assert.equal(evs2.length, 2);
  assert.deepEqual(evs2[1], { id: 42, clear: true });
});

test("Round 4 regression & exception safety: chunk-limit + pause never throws, and internal error degrades viewer to strip mode", () => {
  const png = makeSyntheticPng(1, 1, [66, 77, 88, 255]);
  const b = png.toString("base64");
  const frame = encodeKittyPng(png, { id: 42, cols: 6, rows: 4, chunkSize: 256 });
  const apc = (h, s = "") => `\x1b_G${h};${s}\x1b\\`;
  const first = apc("a=T,i=42,f=100,m=1", b.slice(0, 44));
  const last = apc("m=0", b.slice(44));

  // 1) combined: maxImageEventsPerSec=1 + maxImageChunks=1 on last fragment + OK in same stream + recovery after window
  let clock = 0;
  const evs1 = [];
  const f1 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => clock,
    maxImageEventsPerSec: 1,
    maxImageChunks: 1,
    onImage: (e) => evs1.push(e),
  });
  const out1 = f1.push(Buffer.from(frame.toString("latin1") + first + last + "OK", "latin1")).toString("utf8");
  assert.equal(out1, "OK");
  assert.equal(evs1.length, 2);
  assert.deepEqual(evs1[1], { paused: true });
  assert.equal(f1.stats().ratePaused, true);
  assert.equal(f1.stats().filterErrors, 0);
  // Recovery after window
  clock = 1001;
  f1.push(frame);
  assert.equal(evs1.length, 3);
  assert.equal(evs1[2].id, 42);
  assert.equal(f1.stats().ratePaused, false);

  // 2) defaults: 60 events + 257-chunk replacement + OK (previously threw TypeError at line 524)
  const evs2 = [];
  const f2 = createKittyFilter({ mode: KITTY_FILTER_MODE.IMAGES, now: () => 0, onImage: (e) => evs2.push(e) });
  let out2 = "";
  for (let i = 0; i < 60; i++) out2 += f2.push(frame).toString("utf8");
  out2 += f2.push(first).toString("utf8");
  for (let i = 0; i < 255; i++) out2 += f2.push(apc("m=1", "AAAA")).toString("utf8");
  out2 += f2.push(last + "OK").toString("utf8");
  assert.equal(out2, "OK");
  assert.equal(evs2.length, 61);
  assert.deepEqual(evs2[60], { paused: true });
  assert.equal(f2.stats().filterErrors, 0);

  // 3) Exception safety: internal error degrades viewer to strip mode (blanks placeholders, keeps text flowing, logs stage only)
  const stages = [];
  let boom = true;
  const f3 = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    onError: (stage) => stages.push(stage),
    onImage: () => {
      if (boom) {
        boom = false;
        throw new Error("simulated internal failure");
      }
    },
  });
  const afterErr = f3.push(Buffer.concat([frame, Buffer.from("A\u{10EEEE}\u0305\u0305B", "utf8")])).toString("utf8");
  assert.equal(afterErr, "A B", "degraded viewer must blank placeholders and keep terminal text flowing");
  assert.equal(f3.mode, KITTY_FILTER_MODE.STRIP);
  assert.equal(f3.stats().filterErrors, 1);
  assert.deepEqual(stages, ["images"]);
});
