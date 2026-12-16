// Detecta el fondo “lienzo” que pintan TUIs tipo Grok inline (truecolor 48;2;… en celdas),
// para igualar el visor y que no queden franjas negras entre runs con fondo explícito.

import { stripNonSgr } from "./ansi.ts";

/** Fondo por defecto del visor cuando no hay lienzo dominante medido (negro puro del panel). */
export const TERMINAL_DEFAULT_CANVAS_BG = "#000000";

/** Fracción mínima de celdas con fondo explícito que debe cubrir el color ganador. */
export const CANVAS_BG_DOMINANCE_FRACTION = 0.6;

/** Celdas con fondo explícito mínimas antes de confiar en la estadística (evita un highlight suelto). */
export const CANVAS_BG_MIN_EXPLICIT_CELLS = 24;

/**
 * Fracción mínima de filas con contenido que deben incluir el color ganador (≥1 celda con ese fondo).
 * Medido: Grok inline 9/9 filas con contenido; Claude ~3/40; Claude casi vacío 1/4 (25 %).
 */
export const CANVAS_BG_MIN_ROW_COVERAGE_FRACTION = 0.6;

/** Solo adoptamos fondos oscuros; luminancia relativa sRGB por encima de esto → null (diffs claros, selección). */
export const CANVAS_BG_MAX_LUMINANCE = 0.22;

/** Diffs con mucho rojo/verde oscuro: el lienzo debe ser casi gris (max-min de canales RGB). */
export const CANVAS_BG_MAX_CHANNEL_DELTA = 24;

/** Espera entre recálculos en xterm en vivo para no parpadear el tema en cada frame. */
export const CANVAS_BG_THROTTLE_MS = 180;

const C16 = [
  "#1c1c1c", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#cccccc",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
] as const;

const hexByte = (n: number) => Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, "0");

function color256(n: number): string {
  if (n < 16) return C16[n];
  if (n < 232) {
    const i = n - 16;
    const lvl = (x: number) => (x === 0 ? 0 : 55 + x * 40);
    return `#${hexByte(lvl(Math.floor(i / 36)))}${hexByte(lvl(Math.floor((i % 36) / 6)))}${hexByte(lvl(i % 6))}`;
  }
  const v = 8 + (n - 232) * 10;
  return `#${hexByte(v)}${hexByte(v)}${hexByte(v)}`;
}

function normalizeCssColor(input: string): string {
  const s = input.trim().toLowerCase();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (h.length === 3) {
      return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
    }
    if (h.length === 6) return `#${h}`;
  }
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
  if (rgb) {
    return `#${hexByte(Number(rgb[1]))}${hexByte(Number(rgb[2]))}${hexByte(Number(rgb[3]))}`;
  }
  return s;
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Luminancia relativa WCAG (0–1) a partir de #rrggbb. */
export function hexRelativeLuminance(hex: string): number {
  const h = normalizeCssColor(hex).slice(1);
  if (h.length !== 6) return 1;
  const r = srgbChannelToLinear(parseInt(h.slice(0, 2), 16) / 255);
  const g = srgbChannelToLinear(parseInt(h.slice(2, 4), 16) / 255);
  const b = srgbChannelToLinear(parseInt(h.slice(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function rgbChannelSpread(hex: string): number {
  const h = normalizeCssColor(hex).slice(1);
  if (h.length !== 6) return 255;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function isAdoptableDarkBg(hex: string): boolean {
  return hexRelativeLuminance(hex) <= CANVAS_BG_MAX_LUMINANCE && rgbChannelSpread(hex) <= CANVAS_BG_MAX_CHANNEL_DELTA;
}

type Style = { bg?: string };

function applyCodes(prev: Style, codes: number[]): Style {
  let s: Style = { ...prev };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c === 0) s = {};
    else if (c >= 40 && c <= 47) s = { ...s, bg: C16[c - 40] };
    else if (c === 48 && codes[i + 1] === 5) {
      if (i + 2 < codes.length) {
        s = { ...s, bg: color256(codes[i + 2]) };
        i += 2;
      }
    } else if (c === 48 && codes[i + 1] === 2) {
      if (i + 4 < codes.length) {
        s = { ...s, bg: `#${hexByte(codes[i + 2])}${hexByte(codes[i + 3])}${hexByte(codes[i + 4])}` };
        i += 4;
      }
    } else if (c === 49) s = { ...s, bg: undefined };
    else if (c >= 100 && c <= 107) s = { ...s, bg: C16[c - 100 + 8] };
  }
  return s;
}

// Cuenta solo caracteres “celda” visibles: sin saltos de línea ni controles.
function countVisibleCells(chunk: string): number {
  let n = 0;
  for (let i = 0; i < chunk.length; i++) {
    const code = chunk.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) continue;
    if (code < 0x20) continue;
    n += 1;
  }
  return n;
}

type CanvasBgRowStats = {
  counts: Map<string, number>;
  explicitTotal: number;
  contentRows: number;
  /** Filas con contenido que tienen ≥1 celda con ese fondo explícito. */
  rowsWithBg: Map<string, number>;
};

function isNonWhitespaceVisibleChar(chunk: string): boolean {
  for (let i = 0; i < chunk.length; i++) {
    const code = chunk.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) continue;
    if (code < 0x20) continue;
    if (code !== 0x20) return true;
  }
  return false;
}

// Una fila ANSI: SGR empieza limpio; acumula celdas explícitas y si la fila “existe”.
function scanAnsiLineRow(line: string): {
  counts: Map<string, number>;
  explicit: number;
  hasContent: boolean;
  bgColorsOnRow: Set<string>;
} {
  const counts = new Map<string, number>();
  let st: Style = {};
  const re = /\x1b\[([0-9;]*)m/g;
  let last = 0;
  let explicit = 0;
  let hasContent = false;
  const bgColorsOnRow = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m.index > last) {
      const chunk = line.slice(last, m.index);
      if (isNonWhitespaceVisibleChar(chunk)) hasContent = true;
      const visible = countVisibleCells(chunk);
      if (st.bg && visible > 0) {
        const key = normalizeCssColor(st.bg);
        counts.set(key, (counts.get(key) ?? 0) + visible);
        explicit += visible;
        bgColorsOnRow.add(key);
        hasContent = true;
      }
    }
    last = re.lastIndex;
    const codes = m[1] === "" ? [0] : m[1].split(";").map((x) => Number(x) || 0);
    st = applyCodes(st, codes);
  }
  if (last < line.length) {
    const chunk = line.slice(last);
    if (isNonWhitespaceVisibleChar(chunk)) hasContent = true;
    const visible = countVisibleCells(chunk);
    if (st.bg && visible > 0) {
      const key = normalizeCssColor(st.bg);
      counts.set(key, (counts.get(key) ?? 0) + visible);
      explicit += visible;
      bgColorsOnRow.add(key);
      hasContent = true;
    }
  }
  return { counts, explicit, hasContent, bgColorsOnRow };
}

function accumulateAnsiRowStats(stripped: string): CanvasBgRowStats {
  const counts = new Map<string, number>();
  const rowsWithBg = new Map<string, number>();
  let explicitTotal = 0;
  let contentRows = 0;
  for (const line of stripped.split("\n")) {
    const row = scanAnsiLineRow(line);
    explicitTotal += row.explicit;
    for (const [key, n] of row.counts) {
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
    if (!row.hasContent) continue;
    contentRows += 1;
    for (const key of row.bgColorsOnRow) {
      rowsWithBg.set(key, (rowsWithBg.get(key) ?? 0) + 1);
    }
  }
  return { counts, explicitTotal, contentRows, rowsWithBg };
}

// Gana un solo hex oscuro y neutro, o devolvemos null (duda = no tocar el tema).
function pickDominantCanvasBg(stats: CanvasBgRowStats): string | null {
  const { counts, explicitTotal, contentRows, rowsWithBg } = stats;
  if (explicitTotal < CANVAS_BG_MIN_EXPLICIT_CELLS) return null;
  if (contentRows <= 0) return null;
  let bestKey: string | null = null;
  let bestCount = 0;
  for (const [key, n] of counts) {
    if (n > bestCount) {
      bestCount = n;
      bestKey = key;
    }
  }
  if (!bestKey || bestCount / explicitTotal < CANVAS_BG_DOMINANCE_FRACTION) return null;
  const rowsWithBest = rowsWithBg.get(bestKey) ?? 0;
  if (rowsWithBest / contentRows < CANVAS_BG_MIN_ROW_COVERAGE_FRACTION) return null;
  if (!isAdoptableDarkBg(bestKey)) return null;
  return bestKey;
}

/**
 * A partir de texto con secuencias SGR (capture-pane, snapshot del panel), devuelve el hex del fondo
 * base dominante o null si no hay confianza (shell sin fondos, diffs, lienzo claro, pocos runs).
 */
export function detectTerminalCanvasBg(content: string): string | null {
  if (!content) return null;
  const stripped = stripNonSgr(content);
  return pickDominantCanvasBg(accumulateAnsiRowStats(stripped));
}

export function detectTerminalCanvasBgFromLines(lines: readonly string[]): string | null {
  if (!lines.length) return null;
  return detectTerminalCanvasBg(lines.join("\n"));
}

export type CanvasBgBufferCell = {
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  isBgDefault?: () => boolean;
  getBgColor(): number;
  /** xterm expone el carácter de la celda; en mocks basta para marcar filas con texto. */
  getChars?: () => string;
};

export type CanvasBgBufferLine = {
  length: number;
  getCell(x: number): CanvasBgBufferCell | undefined;
};

export type CanvasBgBuffer = {
  length: number;
  viewportY: number;
  getLine(y: number): CanvasBgBufferLine | undefined;
};

function cellHasVisibleContent(cell: CanvasBgBufferCell, explicitBg: string | null): boolean {
  if (explicitBg) return true;
  const chars = cell.getChars?.() ?? "";
  for (let i = 0; i < chars.length; i++) {
    const code = chars.charCodeAt(i);
    if (code > 0x20) return true;
  }
  return false;
}

function cellExplicitBgHex(cell: CanvasBgBufferCell): string | null {
  if (cell.isBgDefault?.()) return null;
  if (cell.isBgRGB()) {
    const c = cell.getBgColor();
    return `#${hexByte((c >> 16) & 0xff)}${hexByte((c >> 8) & 0xff)}${hexByte(c & 0xff)}`;
  }
  if (cell.isBgPalette()) return normalizeCssColor(color256(cell.getBgColor() & 0xff));
  return null;
}

/** Lee solo el viewport visible (viewportY … + rows), igual que lo que ve el usuario en xterm. */
export function detectTerminalCanvasBgFromBuffer(
  buffer: CanvasBgBuffer,
  opts: { rows: number; cols?: number },
): string | null {
  const { rows, cols } = opts;
  if (rows <= 0) return null;
  const start = buffer.viewportY;
  const end = Math.min(buffer.length, start + rows);
  const stats: CanvasBgRowStats = {
    counts: new Map(),
    explicitTotal: 0,
    contentRows: 0,
    rowsWithBg: new Map(),
  };
  for (let y = start; y < end; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const width = cols ?? line.length;
    const scanWidth = Math.min(width, line.length);
    let rowHasContent = false;
    const bgOnRow = new Set<string>();
    for (let x = 0; x < scanWidth; x++) {
      const cell = line.getCell(x);
      if (!cell) continue;
      const bg = cellExplicitBgHex(cell);
      if (cellHasVisibleContent(cell, bg)) rowHasContent = true;
      if (!bg) continue;
      stats.counts.set(bg, (stats.counts.get(bg) ?? 0) + 1);
      stats.explicitTotal += 1;
      bgOnRow.add(bg);
    }
    if (!rowHasContent) continue;
    stats.contentRows += 1;
    for (const key of bgOnRow) {
      stats.rowsWithBg.set(key, (stats.rowsWithBg.get(key) ?? 0) + 1);
    }
  }
  return pickDominantCanvasBg(stats);
}

export function resolvedTerminalCanvasBg(detected: string | null): string {
  return detected ?? TERMINAL_DEFAULT_CANVAS_BG;
}

export type CanvasBgThrottle = {
  schedule: (detect: () => string | null) => void;
  dispose: () => void;
};

/** Agrupa detecciones rápidas y solo notifica cuando el valor estable cambia. */
export function createCanvasBgThrottle(onChange: (detected: string | null) => void): CanvasBgThrottle {
  let lastSent: string | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingDetect: (() => string | null) | null = null;

  const flush = () => {
    timer = undefined;
    const detect = pendingDetect;
    pendingDetect = null;
    if (!detect) return;
    const next = detect();
    if (next === lastSent) return;
    lastSent = next;
    onChange(next);
  };

  return {
    schedule(detect) {
      pendingDetect = detect;
      if (timer) return;
      timer = setTimeout(flush, CANVAS_BG_THROTTLE_MS);
    },
    dispose() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      pendingDetect = null;
    },
  };
}