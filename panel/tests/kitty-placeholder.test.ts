import assert from "node:assert/strict";
import test from "node:test";
import { KITTY_PLACEHOLDER_BLANK, createKittyPlaceholderFilter } from "../src/lib/kitty-placeholder.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function runChunked(input: Uint8Array, chunkSize: number, enabled = true): string {
  const filter = createKittyPlaceholderFilter({ enabled });
  const parts: Uint8Array[] = [];
  for (let i = 0; i < input.length; i += chunkSize) {
    parts.push(filter.push(input.subarray(i, i + chunkSize)));
  }
  parts.push(filter.flush());
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return dec.decode(out);
}

test("default flag is ON and enabled=false passes bytes untouched", () => {
  assert.equal(KITTY_PLACEHOLDER_BLANK, true);
  const raw = enc.encode("A\u{10EEEE}\u0305\u030dB");
  assert.equal(runChunked(raw, 100, false), "A\u{10EEEE}\u0305\u030dB");
});

test("replaces U+10EEEE + combining diacritics with single spaces while keeping SGR and cursor escapes", () => {
  const cell1 = "\u{10EEEE}\u0305\u030d";
  const cell2 = "\u{10EEEE}\u0305\u030e\u{1D167}";
  const raw = enc.encode(`\x1b[10;5H\x1b[38;2;255;0;0m${cell1}${cell2}\x1b[0mOK`);
  for (const chunkSize of [1, 2, 3, 5, raw.length]) {
    assert.equal(
      runChunked(raw, chunkSize, true),
      "\x1b[10;5H\x1b[38;2;255;0;0m  \x1b[0mOK",
      `chunkSize=${chunkSize}`,
    );
  }
});

test("preserves Nerd Font glyphs, CJK, emoji, and other supplementary plane characters", () => {
  const sample = " main 🚀 漢字 \u{10FFFD} \u{10EEEE}\u0305 end";
  const raw = enc.encode(sample);
  for (const chunkSize of [1, 2, 4, raw.length]) {
    assert.equal(
      runChunked(raw, chunkSize, true),
      " main 🚀 漢字 \u{10FFFD}   end",
      `chunkSize=${chunkSize}`,
    );
  }
});

test("handles adjacent placeholders with zero diacritics and invalid UTF-8 bytes without corruption", () => {
  const bare = enc.encode("X\u{10EEEE}\u{10EEEE}Y");
  assert.equal(runChunked(bare, 1, true), "X  Y");

  // Placeholder followed by invalid UTF-8 lead/non-continuation sequence preserves raw bytes after space
  const filter = createKittyPlaceholderFilter({ enabled: true });
  const weird = new Uint8Array([0xf4, 0x8e, 0xbb, 0xae, 0xcc, 0x41]); // U+10EEEE + incomplete 0xCC + 'A'
  const out = new Uint8Array([...filter.push(weird), ...filter.flush()]);
  assert.deepEqual(Array.from(out), [0x20, 0xcc, 0x41]);
});
