import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  CANVAS_BG_MIN_EXPLICIT_CELLS,
  CANVAS_BG_THROTTLE_MS,
  createCanvasBgThrottle,
  detectTerminalCanvasBg,
  detectTerminalCanvasBgFromBuffer,
  detectTerminalCanvasBgFromLines,
  type CanvasBgBuffer,
  type CanvasBgBufferCell,
} from "../src/lib/terminal-canvas-bg.ts";

const samplePath = join(import.meta.dirname, "fixtures/grok-inline-pane.json");

test("muestra Grok inline → fondo base #141414", () => {
  const raw = readFileSync(samplePath, "utf8");
  const content = JSON.parse(raw).content as string;
  assert.equal(detectTerminalCanvasBg(content), "#141414");
  assert.equal(detectTerminalCanvasBgFromLines(content.split("\n")), "#141414");
});

test("sin fondos explícitos → null", () => {
  assert.equal(detectTerminalCanvasBg("plain shell\nno ansi here\n"), null);
});

test("diff rojo/verde equilibrado → null", () => {
  const n = CANVAS_BG_MIN_EXPLICIT_CELLS;
  const red = `\x1b[48;2;80;20;20m${"x".repeat(n)}`;
  const green = `\x1b[48;2;20;80;20m${"y".repeat(n)}`;
  assert.equal(detectTerminalCanvasBg(red + green), null);
});

test("diff verde oscuro desbalanceado (80 %) → null", () => {
  const n = CANVAS_BG_MIN_EXPLICIT_CELLS;
  const green = `\x1b[48;2;20;80;20m${"y".repeat(Math.ceil(n * 0.8))}`;
  const red = `\x1b[48;2;80;20;20m${"x".repeat(Math.floor(n * 0.2))}`;
  assert.equal(detectTerminalCanvasBg(green + red), null);
});

test("gris neutro #14161a adoptable", () => {
  const pad = "\x1b[48;2;20;22;26m" + "z".repeat(CANVAS_BG_MIN_EXPLICIT_CELLS + 10);
  assert.equal(detectTerminalCanvasBg(pad), "#14161a");
});

test("fondo claro dominante → null", () => {
  const light = "\x1b[48;2;240;240;240m" + "z".repeat(CANVAS_BG_MIN_EXPLICIT_CELLS + 40);
  assert.equal(detectTerminalCanvasBg(light), null);
});

test("pocas celdas con fondo → null", () => {
  assert.equal(detectTerminalCanvasBg("\x1b[48;2;20;20;20mabc\x1b[0m"), null);
});

test("ANSI: stripNonSgr y saltos de línea no cuentan como celdas con fondo", () => {
  const osc = "\x1b]8;;https://x.test\x07";
  const withNl = `\x1b[48;2;20;20;20m${"a".repeat(CANVAS_BG_MIN_EXPLICIT_CELLS)}\n${osc}`;
  assert.equal(detectTerminalCanvasBg(withNl), "#141414");
  const inflate = `\x1b[48;2;20;20;20m${"a".repeat(5)}\n`.repeat(4);
  assert.equal(detectTerminalCanvasBg(inflate), null);
});

test("ANSI: parámetros de fondo incompletos se ignoran", () => {
  assert.equal(detectTerminalCanvasBg(`\x1b[48;5m${"x".repeat(40)}`), null);
  assert.equal(detectTerminalCanvasBg(`\x1b[48;2;20;20m${"x".repeat(40)}`), null);
});

function hexToRgbColor(hex: string): number {
  const h = hex.slice(1);
  return (parseInt(h.slice(0, 2), 16) << 16) | (parseInt(h.slice(2, 4), 16) << 8) | parseInt(h.slice(4, 6), 16);
}

function makeRgbCell(hex: string | null): CanvasBgBufferCell {
  return {
    isBgDefault: () => hex === null,
    isBgRGB: () => hex !== null,
    isBgPalette: () => false,
    getBgColor: () => (hex ? hexToRgbColor(hex) : 0),
  };
}

function makeMockBuffer(rows: (string | null)[][], viewportY: number): CanvasBgBuffer {
  return {
    viewportY,
    length: rows.length,
    getLine(y) {
      const row = rows[y];
      if (!row) return undefined;
      return {
        length: row.length,
        getCell(x) {
          return row[x] !== undefined ? makeRgbCell(row[x]) : undefined;
        },
      };
    },
  };
}

test("buffer: viewport sin fondo con historial Grok arriba → null", () => {
  const cols = 80;
  const historyRows = 120;
  const viewRows = 24;
  const rows: (string | null)[][] = [];
  for (let i = 0; i < historyRows; i++) {
    rows.push(Array.from({ length: cols }, () => "#141414"));
  }
  for (let i = 0; i < viewRows; i++) {
    rows.push(Array.from({ length: cols }, () => null));
  }
  const viewportY = historyRows;
  const buffer = makeMockBuffer(rows, viewportY);
  assert.equal(detectTerminalCanvasBgFromBuffer(buffer, { rows: viewRows, cols }), null);
});

test("buffer: solo inspecciona rows×cols del viewport", () => {
  const cols = 10;
  const viewRows = 3;
  let visits = 0;
  const rows: (string | null)[][] = [
    Array.from({ length: cols }, () => null),
    Array.from({ length: cols }, () => null),
    Array.from({ length: cols }, () => "#141414"),
    Array.from({ length: cols }, () => "#141414"),
    Array.from({ length: cols }, () => "#141414"),
  ];
  const buffer: CanvasBgBuffer = {
    viewportY: 2,
    length: rows.length,
    getLine(y) {
      const row = rows[y];
      if (!row) return undefined;
      return {
        length: row.length,
        getCell(x) {
          visits += 1;
          return makeRgbCell(row[x]);
        },
      };
    },
  };
  assert.equal(detectTerminalCanvasBgFromBuffer(buffer, { rows: viewRows, cols }), "#141414");
  assert.equal(visits, viewRows * cols);
});

test("throttle deduplica y dispose cancela flush pendiente", async () => {
  const changes: (string | null)[] = [];
  const throttle = createCanvasBgThrottle((v) => changes.push(v));
  throttle.schedule(() => "#141414");
  throttle.schedule(() => "#141414");
  throttle.dispose();
  await new Promise((r) => setTimeout(r, CANVAS_BG_THROTTLE_MS + 40));
  assert.deepEqual(changes, []);

  const throttle2 = createCanvasBgThrottle((v) => changes.push(v));
  throttle2.schedule(() => "#141414");
  await new Promise((r) => setTimeout(r, CANVAS_BG_THROTTLE_MS + 40));
  assert.deepEqual(changes, ["#141414"]);
  throttle2.schedule(() => "#141414");
  await new Promise((r) => setTimeout(r, CANVAS_BG_THROTTLE_MS + 40));
  assert.deepEqual(changes, ["#141414"]);
  throttle2.schedule(() => null);
  await new Promise((r) => setTimeout(r, CANVAS_BG_THROTTLE_MS + 40));
  assert.deepEqual(changes, ["#141414", null]);
  throttle2.dispose();
});