import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import {
  isSnapshotBlankLine,
  snapshotCols,
  snapshotLine,
  trimTrailingSnapshotBlankLines,
  xtermFrame,
} from "../src/lib/xterm-frame.ts";

const req = createRequire(import.meta.url);

const start = "\x1b[?2026h";
const end = "\x1b[?2026l";
const reset = "\x1b[0m";
const clear = reset + "\x1b[?25l\x1b[H\x1b[2J\x1b[3J";
test("identical frames write nothing", () => {
  assert.equal(xtermFrame(["a", "b"], ["a", "b"], 2), "");
});
test("visible tail change and append do not clear history", () => {
  assert.equal(xtermFrame(["a", "b", "c"], ["a", "d", "e"], 2),
    start + "\r\x1b[1A\x1b[0Jd" + reset + "\r\ne" + reset + end);
  assert.equal(xtermFrame(["a"], ["a", "b"], 2), start + "\r\nb" + reset + end);
});
test("shrink clears stale history", () => {
  assert.equal(xtermFrame(["a", "b"], ["a"], 2), start + clear + "a" + reset + end);
});
test("full replace and changes outside visible screen rebuild", () => {
  assert.equal(xtermFrame(["a"], ["b"], 2), start + clear + "b" + reset + end);
  assert.equal(xtermFrame(["a", "b", "c"], ["a", "d", "c"], 1),
    start + clear + ["a", "d", "c"].map(x => x + reset).join("\r\n") + end);
});
test("SGR resets per line and non-SGR controls are discarded", () => {
  assert.equal(xtermFrame(null, ["\x1b[31mred", "plain"], 2),
    start + clear + "\x1b[31mred" + reset + "\r\nplain" + reset + end);
  assert.equal(snapshotLine("\x1b]8;;https://example.com\x07url\x1b]8;;\x07\x1b[2J"), "url");
});
test("invalidated frame always repaints, even when empty", () => {
  assert.equal(xtermFrame(null, [], 2), start + clear + end);
  assert.equal(xtermFrame(null, [" ", "\x1b[0m"], 2), start + clear + end);
});
test("empty buffer clears once", () => {
  assert.equal(xtermFrame(["old"], [], 2), start + clear + end);
  assert.equal(xtermFrame([], [], 2), "");
});
test("column estimate ignores ANSI and counts wide characters", () => {
  assert.equal(snapshotCols(["\x1b[31m漢字\x1b[0m", "abc", "😀"]), 4);
  assert.equal(snapshotCols(["🚀✅🔥漢"]), 8);
});
test("trailing blank rows drop; interior blanks stay", () => {
  assert.equal(isSnapshotBlankLine("   "), true);
  assert.equal(isSnapshotBlankLine("\x1b[0m"), true);
  assert.deepEqual(trimTrailingSnapshotBlankLines(["line1", "", "  ", "\x1b[31m\x1b[0m"]),
    ["line1"]);
  assert.deepEqual(trimTrailingSnapshotBlankLines(["only"]), ["only"]);
  assert.deepEqual(trimTrailingSnapshotBlankLines(["a", "", "mid", ""]), ["a", "", "mid"]);
  assert.deepEqual(trimTrailingSnapshotBlankLines(["", "", ""]), []);
});
test("herdr padding shrink and grow keep xterm tail sane", () => {
  const rows = 50;
  const padded = ["out1", "out2", ...Array.from({ length: 48 }, () => "")];
  const trimmedOnly = xtermFrame(padded, padded, rows);
  assert.equal(trimmedOnly, "");
  const grow = xtermFrame(["out1", "out2"], ["out1", "out2", "out3"], rows);
  assert.ok(grow.includes("out3"));
  const shrink = xtermFrame(["out1", "out2", "out3"], ["out1", "out2"], rows);
  assert.ok(!shrink.includes("out3"));
  const allBlank = xtermFrame(["had content"], Array.from({ length: rows }, () => ""), rows);
  assert.equal(allBlank, start + clear + end);
});
test("unicode11 parser width matches snapshotCols for emoji + CJK", async () => {
  const { Terminal } = req("@xterm/headless");
  const { Unicode11Addon } = req("@xterm/addon-unicode11");
  const term = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  await new Promise<void>((resolve, reject) => {
    term.write("🚀✅🔥漢\r\n", () => {
      try {
        const line = term.buffer.active.getLine(0);
        let occupied = 0;
        for (let i = 0; i < 12; i++) {
          const cell = line.getCell(i);
          if (!cell?.getChars()) continue;
          occupied = Math.max(occupied, i + cell.getWidth());
        }
        assert.equal(occupied, snapshotCols(["🚀✅🔥漢"]));
        assert.equal(occupied, 8);
        resolve();
      } catch (e) { reject(e); }
    });
  });
});

test("kitty image placeholders become blank cells in both painters", async () => {
  const { ansiToHtml } = await import("../src/lib/ansi.ts");
  const cell = "\u{10EEEE}\u0305\u030d";
  assert.equal(snapshotLine(`a${cell}${cell}b`), "a  b");
  assert.equal(ansiToHtml(`a${cell}${cell}b`).replace(/<[^>]+>/g, ""), "a  b");
});
