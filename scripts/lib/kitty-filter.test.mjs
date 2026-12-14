import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KITTY_APC_MAX_BYTES, KITTY_FILTER_MODE, createKittyFilter } from "./kitty-filter.mjs";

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

  // Unterminated APC exceeding maxApcBytes drops and resyncs cleanly
  const limit = 32;
  const unterminated = Buffer.concat([
    Buffer.from("PRE"),
    Buffer.from("\x1b_G"),
    Buffer.alloc(limit, 0x41), // exceeds maxApcBytes=32 (3 + 30 > 32)
    Buffer.from("RESYNCED\x1b[32mOK\x1b[0m"),
  ]);
  const res = runSlices(unterminated, [4, 5, 12], { maxApcBytes: limit });
  assert.equal(res.stats.droppedUnterminated, 1);
  assert.ok(res.out.toString("utf8").startsWith("PRE"));
  assert.ok(res.out.toString("utf8").includes("RESYNCED\x1b[32mOK\x1b[0m"));
  assert.equal(res.out.includes(APC_PREFIX), false);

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
