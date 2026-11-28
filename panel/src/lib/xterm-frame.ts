// Snapshots are screen text, not a PTY stream. Only SGR is meaningful here.
const CSI = "\x1b[";
const RESET = CSI + "0m";
const BEGIN = CSI + "?2026h";
const END = CSI + "?2026l";

export function snapshotLine(line: string): string {
  return line
    .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, seq =>
      /^\x1b\[[0-9;:]*m$/.test(seq) ? seq : "")
    // kitty image placeholders: one blank cell each (same rule as ansi.ts), the image itself is not in the snapshot
    .replace(/\u{10EEEE}\p{M}*/gu, " ")
    .replace(/\x1b(?!\[[0-9;:]*m)[ -/]*[@-~]?|[\x00-\x1a\x1c-\x1f\x7f-\x9f]/g, "");
}

export function snapshotText(line: string): string {
  return snapshotLine(line).replace(/\x1b\[[0-9;:]*m/g, "");
}

/** Fila vacía tras quitar SGR/espacios — útil para recortar padding de herdr. */
export function isSnapshotBlankLine(line: string): boolean {
  return snapshotText(line).trim() === "";
}

// Quita solo filas en blanco al final; las del medio se quedan (TUIs con huecos).
export function trimTrailingSnapshotBlankLines(lines: readonly string[]): string[] {
  let end = lines.length;
  while (end > 0 && isSnapshotBlankLine(lines[end - 1])) end--;
  return end === 0 ? [] : lines.slice(0, end);
}

// Conservative cell width: wide CJK and emoji count as two. Overestimating
// ambiguous/combining glyphs is preferable to wrapping a captured row again.
export function snapshotCols(lines: readonly string[]): number {
  let widest = 0;
  for (const line of lines) {
    let width = 0;
    for (const char of snapshotText(line)) {
      const cp = char.codePointAt(0)!;
      width += (cp >= 0x1100 && cp <= 0x115f) || cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x20000 && cp <= 0x3fffd) || /\p{Extended_Pictographic}/u.test(char) ? 2 : 1;
    }
    widest = Math.max(widest, width);
  }
  return widest;
}

const encode = (lines: readonly string[]) => lines.map(line => snapshotLine(line) + RESET).join("\r\n");

// The cursor always ends on the final snapshot row. A changed suffix can be
// rewritten only if its first row is still on the active screen, not scrollback.
// Shrinks must discard stale scrollback, as must changes before the active screen.
export function xtermFrame(previous: readonly string[] | null, next: readonly string[], rows: number): string {
  const prev = previous ? trimTrailingSnapshotBlankLines(previous) : null;
  const frame = trimTrailingSnapshotBlankLines(next);
  let same = 0;
  if (prev) {
    while (same < prev.length && same < frame.length && prev[same] === frame[same]) same++;
    if (same === prev.length && same === frame.length) return "";
    if (prev.length && same === prev.length) {
      return BEGIN + "\r\n" + encode(frame.slice(same)) + END;
    }
    if (prev.length && frame.length >= prev.length && same > 0 && prev.length - same <= rows) {
      const up = prev.length - same - 1;
      return BEGIN + "\r" + (up ? CSI + up + "A" : "") + CSI + "0J" + encode(frame.slice(same)) + END;
    }
  }
  const wipe = BEGIN + RESET + CSI + "?25l" + CSI + "H" + CSI + "2J" + CSI + "3J";
  if (!frame.length) return wipe + END;
  return wipe + encode(frame) + END;
}
