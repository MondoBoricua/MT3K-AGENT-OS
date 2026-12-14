import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import xtermHeadless from "@xterm/headless";
import unicode11Pkg from "@xterm/addon-unicode11";
const { Terminal } = xtermHeadless;
const { Unicode11Addon } = unicode11Pkg;
import {
  KITTY_CLIENT_IMAGE_MAX_BYTES,
  KITTY_CLIENT_IMAGE_MAX_DIM,
  KITTY_DIACRITICS,
  createKittyClientStore,
  createKittyLruCache,
  decodeBoundedBase64,
  diacriticToIndex,
  isPureKittyPlaceholderText,
  paletteIndexToCss,
  scanKittyPlaceholders,
  validateClientPngBytes,
  type KittyImageEvent,
  type KittyImageMeta,
} from "../src/lib/kitty-images.ts";
import { KITTY_FILTER_MODE, createKittyFilter } from "../../scripts/lib/kitty-filter.mjs";

function makeSyntheticPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((1 + width * 4) * height);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

function writeSync(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

test("diacritics table has all 297 Kitty entries and matches observed row/col codepoints", () => {
  assert.equal(KITTY_DIACRITICS.length, 297);
  assert.equal(diacriticToIndex(0x0305), 0);
  assert.equal(diacriticToIndex(0x030d), 1);
  assert.equal(diacriticToIndex(0x030e), 2);
  assert.equal(diacriticToIndex(0x0310), 3);
  assert.equal(diacriticToIndex(0x0312), 4);
  assert.equal(diacriticToIndex(0x033d), 5);
  assert.equal(diacriticToIndex(0x1d244), 296);
  assert.equal(diacriticToIndex(0x0041), -1);
});

test("validateClientPngBytes & decodeBoundedBase64 enforce PNG magic, IHDR bounds and byte caps", () => {
  const okPng = makeSyntheticPng(16, 24);
  assert.deepEqual(validateClientPngBytes(okPng), { ok: true, width: 16, height: 24 });

  // Oversized dimension in IHDR (> 512)
  const widePng = okPng.slice();
  widePng[16] = 0; widePng[17] = 0; widePng[18] = 0x02; widePng[19] = 0x01; // 513
  assert.deepEqual(validateClientPngBytes(widePng), { ok: false, reason: "dim_bounds" });

  // Non-PNG bytes (>= 45 bytes) rejected
  assert.deepEqual(
    validateClientPngBytes(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><rect width='10' height='10'/></svg>")),
    { ok: false, reason: "not_png" },
  );

  // Oversized byte length rejected
  assert.equal(validateClientPngBytes(new Uint8Array(KITTY_CLIENT_IMAGE_MAX_BYTES + 1)).ok, false);
  assert.equal(KITTY_CLIENT_IMAGE_MAX_DIM, 512);

  // Bounded base64 decoder rejects oversized and malformed inputs
  const b64 = Buffer.from(okPng).toString("base64");
  const decoded = decodeBoundedBase64(b64, 1024);
  assert.ok(decoded);
  assert.equal(decoded.length, okPng.length);
  assert.equal(decodeBoundedBase64(b64, 8), null);
  assert.equal(decodeBoundedBase64("!!!not-base64!!!", 1024), null);
});

test("createKittyLruCache refreshes on get, evicts LRU with onEvict, and cleans up all on clear", () => {
  const closed: string[] = [];
  const cache = createKittyLruCache<{ name: string }>({
    maxEntries: 2,
    onEvict: (v) => closed.push(v.name),
  });

  cache.set("a", { name: "A" });
  cache.set("b", { name: "B" });
  assert.equal(cache.get("a")?.name, "A"); // A is now MRU, B is LRU
  cache.set("c", { name: "C" }); // evicts B
  assert.deepEqual(closed, ["B"]);
  assert.equal(cache.has("b"), false);
  assert.equal(cache.has("a"), true);
  assert.equal(cache.has("c"), true);
  assert.equal(cache.size(), 2);

  cache.clear();
  assert.deepEqual(closed, ["B", "A", "C"]);
  assert.equal(cache.size(), 0);
});

test("scanKittyPlaceholders locates 6x4 RGB-id placement in xterm headless buffer, handles partial scroll and implicit diacritics", async () => {
  const term = new Terminal({ cols: 40, rows: 10, scrollback: 50, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";

  const d = (i: number) => String.fromCodePoint(KITTY_DIACRITICS[i]);
  // Image ID 6309586 = rgb(96, 70, 210), 6 cols x 4 rows at rows 2..5, cols 10..15 (1-based: row 3..6, col 11)
  let seq = "";
  for (let r = 0; r < 4; r++) {
    seq += `\x1b[${r + 3};11H\x1b[38;2;96;70;210m`;
    for (let c = 0; c < 6; c++) {
      seq += `\u{10EEEE}${d(r)}${d(c)}`;
    }
    seq += "\x1b[39m";
  }
  await writeSync(term, seq);

  const meta = new Map<number, KittyImageMeta>([[6309586, { hash: "h1", cols: 6, rows: 4 }]]);
  const found = scanKittyPlaceholders(term.buffer.active, term.buffer.active.viewportY, term.rows, term.cols, meta);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0], {
    key: "6309586:0:10:2",
    imageId: 6309586,
    placementId: 0,
    originCol: 10,
    originRow: 2,
    minCol: 10,
    maxCol: 15,
    minRow: 2,
    maxRow: 5,
    totalCols: 6,
    totalRows: 4,
    bgColor: "#000000",
    cellCount: 24,
  });

  // Scroll 4 lines up so only bottom 2 rows (imgRow 2..3) remain visible at viewport rows 0..1
  await writeSync(term, "\x1b[10;1H\r\n\r\n\r\n\r\n");
  const scrolled = scanKittyPlaceholders(term.buffer.active, term.buffer.active.viewportY, term.rows, term.cols, meta);
  assert.equal(scrolled.length, 1);
  assert.equal(scrolled[0].originRow, -2);
  assert.equal(scrolled[0].minRow, 0);
  assert.equal(scrolled[0].maxRow, 1);
  assert.equal(scrolled[0].totalRows, 4);
  assert.equal(scrolled[0].cellCount, 12);

  // Overwrite remaining rows -> placement disappears completely
  await writeSync(term, "\x1b[1;1H" + " ".repeat(40) + "\x1b[2;1H" + " ".repeat(40));
  const cleared = scanKittyPlaceholders(term.buffer.active, term.buffer.active.viewportY, term.rows, term.cols, meta);
  assert.equal(cleared.length, 0);

  // Implicit diacritic inheritance (first cell has row+col, next two cells omit diacritics) + 8-bit palette ID 42
  await writeSync(term, `\x1b[1;1H\x1b[38;5;42m\u{10EEEE}${d(0)}${d(0)}\u{10EEEE}\u{10EEEE}\x1b[39m`);
  const inherited = scanKittyPlaceholders(term.buffer.active, term.buffer.active.viewportY, term.rows, term.cols, new Map());
  assert.equal(inherited.length, 1);
  assert.equal(inherited[0].imageId, 42);
  assert.equal(inherited[0].minCol, 0);
  assert.equal(inherited[0].maxCol, 2);
  assert.equal(inherited[0].totalCols, 3);
  assert.equal(inherited[0].cellCount, 3);

  term.dispose();
});

test("isPureKittyPlaceholderText and paletteIndexToCss helpers", () => {
  assert.equal(isPureKittyPlaceholderText("\u{10EEEE}\u0305\u0305\u{10EEEE}\u0305\u030d"), true);
  assert.equal(isPureKittyPlaceholderText("\u{10EEEE}\u0305\u0305     "), true);
  assert.equal(isPureKittyPlaceholderText("\u{10EEEE}\u0305\u00a0"), true);
  assert.equal(isPureKittyPlaceholderText("hello \u{10EEEE}\u0305\u0305"), false);
  assert.equal(isPureKittyPlaceholderText("plain text"), false);
  assert.equal(paletteIndexToCss(0), "#1c1c1c");
  assert.equal(paletteIndexToCss(196), "rgb(255, 0, 0)");
  assert.equal(paletteIndexToCss(232), "rgb(8, 8, 8)");
});

test("Round 2 Security 4: server and client LRUs stay in lockstep across [1,2,1,3,1] and out-of-order async decodes", async () => {
  const pngs = new Map<number, Uint8Array>();
  for (const id of [1, 2, 3]) pngs.set(id, makeSyntheticPng(id, 1));
  const encode = (id: number) => `\x1b_Ga=T,U=1,q=2,f=100,i=${id},c=2,r=2,m=0;${Buffer.from(pngs.get(id)!).toString("base64")}\x1b\\`;

  // Controllable out-of-order async decode resolvers
  const resolvers: Array<{ resolve: (v: { tag: string }) => void; reject: (e: Error) => void; tag: string }> = [];
  const evicted: string[] = [];
  let changes = 0;

  const store = createKittyClientStore<{ tag: string }>({
    maxEntries: 2,
    maxInflight: 2,
    decode: (bytes) =>
      new Promise((resolve, reject) => {
        const tag = `${bytes[19]}x${bytes[23]}`;
        resolvers.push({ resolve, reject, tag });
      }),
    onEvict: (v) => evicted.push(v.tag),
    onChange: () => { changes += 1; },
  });

  const observed: Array<{ id: number; hasPng: boolean; clientHasHash: boolean }> = [];
  const srv = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    maxKnownHashes: 2,
    onImage: (ev: KittyImageEvent) => {
      store.applyEvent(ev);
      if (!ev.paused && !("clear" in ev && ev.clear)) {
        observed.push({ id: ev.id, hasPng: Boolean(ev.pngB64), clientHasHash: store.hasHash(ev.hash) });
      }
    },
  });

  // Sequence from Security Review Finding 4: [1, 2, 1, 3, 1] with NO intermediate paints!
  for (const id of [1, 2, 1, 3, 1]) {
    srv.push(encode(id));
  }
  // Every single time the server omits pngB64, the client MUST have that hash reserved/cached!
  for (const row of observed) {
    assert.equal(row.clientHasHash, true, `LRU desync on id=${row.id} (hasPng=${row.hasPng})`);
  }
  assert.deepEqual(
    observed.map((r) => [r.id, r.hasPng]),
    [
      [1, true],
      [2, true],
      [1, false],
      [3, true],
      [1, false],
    ],
  );

  // Resolve decodes OUT OF ORDER: id=2 (already evicted!) resolves first -> MUST be evicted/closed immediately!
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(resolvers.length, 2); // maxInflight=2: id=1 and id=2 started; id=3 queued
  resolvers[1].resolve({ tag: "2x1" });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(evicted, ["2x1"], "late decode for evicted entry must be closed immediately");

  // Resolve id=1 and queued id=3
  resolvers[0].resolve({ tag: "1x1" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(resolvers.length, 3);
  resolvers[2].resolve({ tag: "3x1" });
  await new Promise((r) => setTimeout(r, 0));

  const meta1 = store.getMetaById().get(1);
  const meta3 = store.getMetaById().get(3);
  assert.ok(meta1 && meta3);
  assert.equal(store.peekValue(meta1.hash)?.tag, "1x1");
  assert.equal(store.peekValue(meta3.hash)?.tag, "3x1");
  assert.ok(changes > 0);
  store.dispose();
});

test("Round 2 Frontend 2 & Security 3: decode rejection, clear, and pause drop stale images immediately", async () => {
  const pngA = makeSyntheticPng(2, 2);
  const pngB = makeSyntheticPng(3, 3);
  let failNext = false;
  let changes = 0;

  const store = createKittyClientStore<{ ok: true }>({
    maxEntries: 4,
    decode: async () => {
      if (failNext) throw new Error("corrupt IDAT");
      return { ok: true };
    },
    onChange: () => { changes += 1; },
  });

  // 1) Valid image 42 loads
  store.applyEvent({ id: 42, hash: "hA", cols: 6, rows: 4, pngB64: Buffer.from(pngA).toString("base64") });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.peekValue("hA")?.ok, true);

  // 2) Replacement for 42 fails decode -> onChange fires and peekValue is undefined (blank cells at once!)
  failNext = true;
  const changesBefore = changes;
  store.applyEvent({ id: 42, hash: "hB", cols: 6, rows: 4, pngB64: Buffer.from(pngB).toString("base64") });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(changes > changesBefore + 1, "decode rejection must notify onChange immediately");
  assert.equal(store.peekValue("hB"), undefined);

  // 3) Valid image 7, then explicit clear drops meta for 7
  failNext = false;
  store.applyEvent({ id: 7, hash: "hA", cols: 6, rows: 4 });
  assert.equal(store.getMetaById().has(7), true);
  store.applyEvent({ id: 7, clear: true });
  assert.equal(store.getMetaById().has(7), false);

  // 4) Pause clears ALL meta so pre-pause 42 does not revive when id=9 arrives after pause
  store.applyEvent({ id: 42, hash: "hA", cols: 6, rows: 4 });
  assert.equal(store.getMetaById().has(42), true);
  store.applyEvent({ paused: true });
  assert.equal(store.isPaused(), true);
  assert.equal(store.getMetaById().size, 0);
  store.applyEvent({ id: 9, hash: "hA", cols: 2, rows: 2 });
  assert.equal(store.isPaused(), false);
  assert.equal(store.getMetaById().has(9), true);
  assert.equal(store.getMetaById().has(42), false, "pre-pause id=42 must stay blank after unpause");

  // 5) Truncated PNG (33 bytes, no IDAT/IEND) rejected by client validator too
  assert.equal(validateClientPngBytes(pngA.subarray(0, 33)).ok, false);
  store.dispose();
});

test("Round 3 Security 4: 21 distinct PNGs with default LRU=64 and inflight=4 decode all 21 without dropping #5", async () => {
  let decodedCount = 0;
  let maxObservedInflight = 0;
  let lastEv: KittyImageEvent | null = null;
  const store = createKittyClientStore<number>({
    maxEntries: 64,
    decode: async () => {
      maxObservedInflight = Math.max(maxObservedInflight, store.inflightCount());
      return ++decodedCount;
    },
  });
  const srv = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => 0,
    maxKnownHashes: 64,
    onImage: (ev: KittyImageEvent) => {
      lastEv = ev;
      store.applyEvent(ev);
    },
  });
  const send = (id: number) =>
    srv.push(`\x1b_Ga=T,U=1,q=2,f=100,i=${id},c=2,r=2,m=0;${Buffer.from(makeSyntheticPng(id, 1)).toString("base64")}\x1b\\`);

  for (let id = 1; id <= 21; id++) send(id);
  await new Promise((r) => setImmediate(r));
  send(5);
  await new Promise((r) => setImmediate(r));

  assert.equal(decodedCount, 21, "all 21 distinct PNGs must decode");
  assert.ok(maxObservedInflight <= 4, "concurrent decodes must stay capped at 4");
  assert.ok(lastEv && !lastEv.paused && !("clear" in lastEv && lastEv.clear));
  assert.equal(lastEv.id, 5);
  assert.equal(Boolean(lastEv.pngB64), false);
  assert.equal(store.hasHash(lastEv.hash), true);
  assert.ok(store.peekValue(lastEv.hash) !== undefined, "PNG #5 must have decoded value");
  assert.equal(store.inflightCount(), 0);
  store.dispose();
});

test("Round 3 Security 3B: placement refresh keeps server and client meta LRU synced at 128/129 boundary", async () => {
  const png = makeSyntheticPng(1, 1);
  const b64 = Buffer.from(png).toString("base64");
  const encode = (id: number) => `\x1b_Ga=T,U=1,q=2,f=100,i=${id},c=6,r=4,m=0;${b64}\x1b\\`;
  let t = 0;
  let lastEv: KittyImageEvent | null = null;
  const store = createKittyClientStore<number>({ decode: async () => 1 });
  const srv = createKittyFilter({
    mode: KITTY_FILTER_MODE.IMAGES,
    now: () => t,
    onImage: (ev: KittyImageEvent) => {
      lastEv = ev;
      store.applyEvent(ev);
    },
  });

  for (let id = 1; id <= 128; id++) {
    t += 25;
    srv.push(encode(id));
  }
  // Touch id=1 via placement resize, then push id=129 (evicts id=2 on BOTH sides, keeping id=1)
  srv.push("\x1b_Ga=p,i=1,c=7;\x1b\\");
  srv.push(encode(129));
  // Now reject replacement for id=1 -> server MUST emit { id: 1, clear: true } and client MUST drop id=1
  srv.push("\x1b_Ga=T,f=100,i=1;!!!!\x1b\\");
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(lastEv, { id: 1, clear: true });
  assert.equal(store.getMetaById().has(1), false, "id=1 must be cleared on client after rejected replacement");
  assert.equal(store.getMetaById().has(2), false, "id=2 was LRU-evicted on both sides");
  assert.equal(store.getMetaById().has(129), true);
  store.dispose();
});
