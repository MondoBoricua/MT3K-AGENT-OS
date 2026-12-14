/**
 * Lógica pura del lado cliente para imágenes Kitty Graphics vía Unicode placeholders (U+10EEEE):
 * - tabla canónica de 297 diacríticos fila/columna (fuente: kovidgoyal/kitty gen/rowcolumn-diacritics.txt)
 * - validación estricta de cabecera PNG/IHDR y cotas de tamaño antes de decodificar
 * - caché LRU acotado hash → recurso decodificado (con callback de liberación/close al evictar o desmontar)
 * - escáner de celdas U+10EEEE en el buffer visible de xterm.js → colocaciones geométricas agrupadas
 */

export const KITTY_PLACEHOLDER_CHAR = 0x10eeee;
export const KITTY_PLACEHOLDER_STR = "\u{10EEEE}";
export const KITTY_CLIENT_IMAGE_MAX_BYTES = 256 * 1024;
export const KITTY_CLIENT_IMAGE_MAX_DIM = 512;
export const KITTY_CLIENT_PNG_MAX_CHUNKS = 256;
export const KITTY_CLIENT_IMAGE_CACHE_MAX = 64;
export const KITTY_CLIENT_IMAGE_META_MAX = 128;
export const KITTY_CLIENT_MAX_INFLIGHT_DECODES = 4;
export const KITTY_CLIENT_MAX_DECODE_QUEUE = KITTY_CLIENT_IMAGE_CACHE_MAX;

// Canonical 297 row/column diacritics from:
// https://raw.githubusercontent.com/kovidgoyal/kitty/master/gen/rowcolumn-diacritics.txt
export const KITTY_DIACRITICS: readonly number[] = [
  0x0305, 0x030D, 0x030E, 0x0310, 0x0312, 0x033D, 0x033E, 0x033F, 0x0346, 0x034A, 0x034B, 0x034C,
  0x0350, 0x0351, 0x0352, 0x0357, 0x035B, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369,
  0x036A, 0x036B, 0x036C, 0x036D, 0x036E, 0x036F, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592,
  0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059C, 0x059D, 0x059E, 0x059F, 0x05A0, 0x05A1,
  0x05A8, 0x05A9, 0x05AB, 0x05AC, 0x05AF, 0x05C4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065A, 0x065B, 0x065D, 0x065E, 0x06D6, 0x06D7, 0x06D8,
  0x06D9, 0x06DA, 0x06DB, 0x06DC, 0x06DF, 0x06E0, 0x06E1, 0x06E2, 0x06E4, 0x06E7, 0x06E8, 0x06EB,
  0x06EC, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736, 0x073A, 0x073D, 0x073F, 0x0740, 0x0741, 0x0743,
  0x0745, 0x0747, 0x0749, 0x074A, 0x07EB, 0x07EC, 0x07ED, 0x07EE, 0x07EF, 0x07F0, 0x07F1, 0x07F3,
  0x0816, 0x0817, 0x0818, 0x0819, 0x081B, 0x081C, 0x081D, 0x081E, 0x081F, 0x0820, 0x0821, 0x0822,
  0x0823, 0x0825, 0x0826, 0x0827, 0x0829, 0x082A, 0x082B, 0x082C, 0x082D, 0x0951, 0x0953, 0x0954,
  0x0F82, 0x0F83, 0x0F86, 0x0F87, 0x135D, 0x135E, 0x135F, 0x17DD, 0x193A, 0x1A17, 0x1A75, 0x1A76,
  0x1A77, 0x1A78, 0x1A79, 0x1A7A, 0x1A7B, 0x1A7C, 0x1B6B, 0x1B6D, 0x1B6E, 0x1B6F, 0x1B70, 0x1B71,
  0x1B72, 0x1B73, 0x1CD0, 0x1CD1, 0x1CD2, 0x1CDA, 0x1CDB, 0x1CE0, 0x1DC0, 0x1DC1, 0x1DC3, 0x1DC4,
  0x1DC5, 0x1DC6, 0x1DC7, 0x1DC8, 0x1DC9, 0x1DCB, 0x1DCC, 0x1DD1, 0x1DD2, 0x1DD3, 0x1DD4, 0x1DD5,
  0x1DD6, 0x1DD7, 0x1DD8, 0x1DD9, 0x1DDA, 0x1DDB, 0x1DDC, 0x1DDD, 0x1DDE, 0x1DDF, 0x1DE0, 0x1DE1,
  0x1DE2, 0x1DE3, 0x1DE4, 0x1DE5, 0x1DE6, 0x1DFE, 0x20D0, 0x20D1, 0x20D4, 0x20D5, 0x20D6, 0x20D7,
  0x20DB, 0x20DC, 0x20E1, 0x20E7, 0x20E9, 0x20F0, 0x2CEF, 0x2CF0, 0x2CF1, 0x2DE0, 0x2DE1, 0x2DE2,
  0x2DE3, 0x2DE4, 0x2DE5, 0x2DE6, 0x2DE7, 0x2DE8, 0x2DE9, 0x2DEA, 0x2DEB, 0x2DEC, 0x2DED, 0x2DEE,
  0x2DEF, 0x2DF0, 0x2DF1, 0x2DF2, 0x2DF3, 0x2DF4, 0x2DF5, 0x2DF6, 0x2DF7, 0x2DF8, 0x2DF9, 0x2DFA,
  0x2DFB, 0x2DFC, 0x2DFD, 0x2DFE, 0x2DFF, 0xA66F, 0xA67C, 0xA67D, 0xA6F0, 0xA6F1, 0xA8E0, 0xA8E1,
  0xA8E2, 0xA8E3, 0xA8E4, 0xA8E5, 0xA8E6, 0xA8E7, 0xA8E8, 0xA8E9, 0xA8EA, 0xA8EB, 0xA8EC, 0xA8ED,
  0xA8EE, 0xA8EF, 0xA8F0, 0xA8F1, 0xAAB0, 0xAAB2, 0xAAB3, 0xAAB7, 0xAAB8, 0xAABE, 0xAABF, 0xAAC1,
  0xFE20, 0xFE21, 0xFE22, 0xFE23, 0xFE24, 0xFE25, 0xFE26, 0x10A0F, 0x10A38, 0x1D185, 0x1D186, 0x1D187,
  0x1D188, 0x1D189, 0x1D1AA, 0x1D1AB, 0x1D1AC, 0x1D1AD, 0x1D242, 0x1D243, 0x1D244,
];

const DIACRITIC_TO_INDEX = new Map<number, number>(KITTY_DIACRITICS.map((cp, idx) => [cp, idx]));

export function diacriticToIndex(codePoint: number): number {
  return DIACRITIC_TO_INDEX.get(codePoint) ?? -1;
}

export type KittyImageEvent =
  | {
      paused?: false;
      clear?: false;
      id: number;
      hash: string;
      cols: number;
      rows: number;
      pngB64?: string;
    }
  | {
      paused?: false;
      clear: true;
      id: number;
    }
  | {
      paused: true;
    };

export type KittyImageMeta = {
  hash: string;
  cols: number;
  rows: number;
};

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

/** Valida firma PNG, cabecera IHDR, chunks IDAT/IEND y cotas de tamaño/dimensiones antes de decodificar en el cliente. */
export function validateClientPngBytes(
  bytes: Uint8Array,
  maxBytes = KITTY_CLIENT_IMAGE_MAX_BYTES,
  maxDim = KITTY_CLIENT_IMAGE_MAX_DIM,
): { ok: true; width: number; height: number } | { ok: false; reason: string } {
  if (!(bytes instanceof Uint8Array) || bytes.length < 45 || bytes.length > maxBytes) {
    return { ok: false, reason: "size_bounds" };
  }
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) return { ok: false, reason: "not_png" };
  }
  if (readU32BE(bytes, 8) !== 13) return { ok: false, reason: "bad_ihdr_len" };
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return { ok: false, reason: "missing_ihdr" };
  }
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (width < 1 || height < 1 || width > maxDim || height > maxDim) {
    return { ok: false, reason: "dim_bounds" };
  }
  let offset = 8;
  let chunks = 0;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    chunks += 1;
    if (chunks > KITTY_CLIENT_PNG_MAX_CHUNKS) return { ok: false, reason: "too_many_chunks" };
    const len = readU32BE(bytes, offset);
    if (len > maxBytes || offset + 12 + len > bytes.length) return { ok: false, reason: "truncated_chunk" };
    const t0 = bytes[offset + 4];
    const t1 = bytes[offset + 5];
    const t2 = bytes[offset + 6];
    const t3 = bytes[offset + 7];
    if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) {
      if (len > 0) sawIdat = true;
    } else if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) {
      if (len !== 0) return { ok: false, reason: "bad_iend" };
      sawIend = true;
      break;
    }
    offset += 12 + len;
  }
  if (!sawIdat || !sawIend) return { ok: false, reason: "incomplete_png" };
  return { ok: true, width, height };
}

/** Decodifica base64 de forma acotada antes de crear bytes PNG en memoria. */
export function decodeBoundedBase64(b64: string, maxBytes = KITTY_CLIENT_IMAGE_MAX_BYTES): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length === 0) return null;
  const maxB64 = Math.ceil(maxBytes / 3) * 4 + 4;
  if (b64.length > maxB64) return null;
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  if (bin.length === 0 || bin.length > maxBytes) return null;
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export type KittyLruCache<T> = {
  get: (key: string) => T | undefined;
  has: (key: string) => boolean;
  set: (key: string, value: T) => void;
  delete: (key: string) => boolean;
  clear: () => void;
  size: () => number;
};

/** Caché LRU acotado que invoca `onEvict` al desalojar, sobrescribir, borrar o vaciar (revoke/close seguro). */
export function createKittyLruCache<T>(opts?: {
  maxEntries?: number;
  onEvict?: (value: T, key: string) => void;
}): KittyLruCache<T> {
  const maxEntries = Math.max(1, opts?.maxEntries ?? KITTY_CLIENT_IMAGE_CACHE_MAX);
  const onEvict = opts?.onEvict;
  const map = new Map<string, T>();

  return {
    get(key: string): T | undefined {
      if (!map.has(key)) return undefined;
      const val = map.get(key)!;
      map.delete(key);
      map.set(key, val);
      return val;
    },
    has(key: string): boolean {
      return map.has(key);
    },
    set(key: string, value: T): void {
      if (map.has(key)) {
        const prev = map.get(key)!;
        map.delete(key);
        if (prev !== value) onEvict?.(prev, key);
      }
      map.set(key, value);
      while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value as string;
        const oldestVal = map.get(oldestKey)!;
        map.delete(oldestKey);
        onEvict?.(oldestVal, oldestKey);
      }
    },
    delete(key: string): boolean {
      if (!map.has(key)) return false;
      const prev = map.get(key)!;
      map.delete(key);
      onEvict?.(prev, key);
      return true;
    },
    clear(): void {
      for (const [k, v] of map.entries()) {
        onEvict?.(v, k);
      }
      map.clear();
    },
    size(): number {
      return map.size;
    },
  };
}

export type KittyClientStore<T> = {
  applyEvent: (ev: KittyImageEvent) => void;
  peekValue: (hash: string) => T | undefined;
  hasHash: (hash: string) => boolean;
  getMetaById: () => ReadonlyMap<number, KittyImageMeta>;
  isPaused: () => boolean;
  inflightCount: () => number;
  clear: () => void;
  dispose: () => void;
};

/**
 * Almacén sincronizado del cliente para imágenes Kitty:
 * - Reserva y refresca entradas LRU de forma SÍNCRONA en el orden exacto de llegada de eventos SSE
 *   (mismo orden lógico que `knownHashes` en el servidor, sin desincronización por pintado o promesas fuera de orden).
 * - `peekValue` lee para pintar SIN mutar la recencia LRU.
 * - Acota decodificaciones concurrentes (`maxInflight`) y cola pendiente (`maxQueue`).
 * - Limpia asociaciones en `clear`, `paused` y fallo de decodificación, notificando de inmediato (`onChange`).
 */
export function createKittyClientStore<T>(opts: {
  maxEntries?: number;
  maxMeta?: number;
  maxImageBytes?: number;
  maxImageDim?: number;
  maxInflight?: number;
  maxQueue?: number;
  decode: (bytes: Uint8Array) => Promise<T | null>;
  onEvict?: (value: T, hash: string) => void;
  onChange?: () => void;
}): KittyClientStore<T> {
  const maxEntries = Math.max(1, opts.maxEntries ?? KITTY_CLIENT_IMAGE_CACHE_MAX);
  const maxMeta = Math.max(1, opts.maxMeta ?? KITTY_CLIENT_IMAGE_META_MAX);
  const maxImageBytes = opts.maxImageBytes ?? KITTY_CLIENT_IMAGE_MAX_BYTES;
  const maxImageDim = opts.maxImageDim ?? KITTY_CLIENT_IMAGE_MAX_DIM;
  const maxInflight = Math.max(1, opts.maxInflight ?? KITTY_CLIENT_MAX_INFLIGHT_DECODES);
  const maxQueue = Math.max(maxEntries, opts.maxQueue ?? maxEntries);

  type Entry = { status: "pending" | "ready" | "failed"; value: T | null; seq: number };
  const entries = new Map<string, Entry>();
  const metaById = new Map<number, KittyImageMeta>();
  // Cola FIFO indexada por hash (máx. 1 trabajo por entrada residente en la LRU; nunca pierde un PNG residente)
  const decodeQueue = new Map<string, { seq: number; bytes: Uint8Array }>();
  let inflight = 0;
  let nextSeq = 0;
  let paused = false;
  let disposed = false;

  function evictOverflow() {
    while (entries.size > maxEntries) {
      const oldestHash = entries.keys().next().value as string;
      const oldest = entries.get(oldestHash)!;
      entries.delete(oldestHash);
      decodeQueue.delete(oldestHash);
      if (oldest.value !== null) {
        opts.onEvict?.(oldest.value, oldestHash);
      }
    }
  }

  function touchEntry(hash: string, entry: Entry) {
    if (entries.has(hash)) entries.delete(hash);
    entries.set(hash, entry);
    evictOverflow();
  }

  function touchMeta(id: number, meta: KittyImageMeta) {
    if (metaById.has(id)) metaById.delete(id);
    metaById.set(id, meta);
    while (metaById.size > maxMeta) {
      const oldestId = metaById.keys().next().value as number;
      metaById.delete(oldestId);
    }
  }

  function enqueueDecode(hash: string, seq: number, bytes: Uint8Array) {
    if (decodeQueue.has(hash)) decodeQueue.delete(hash);
    decodeQueue.set(hash, { seq, bytes });
    while (decodeQueue.size > maxQueue) {
      const oldestKey = decodeQueue.keys().next().value as string;
      decodeQueue.delete(oldestKey);
    }
    pumpDecodes();
  }

  function pumpDecodes() {
    while (!disposed && inflight < maxInflight && decodeQueue.size > 0) {
      const hash = decodeQueue.keys().next().value as string;
      const job = decodeQueue.get(hash)!;
      decodeQueue.delete(hash);
      const cur = entries.get(hash);
      if (!cur || cur.seq !== job.seq) continue;
      inflight += 1;
      void Promise.resolve()
        .then(() => opts.decode(job.bytes))
        .then(
          (val) => {
            inflight -= 1;
            const live = entries.get(hash);
            if (disposed || !live || live.seq !== job.seq) {
              if (val !== null && val !== undefined) opts.onEvict?.(val, hash);
            } else if (val === null || val === undefined) {
              live.status = "failed";
              live.value = null;
              opts.onChange?.();
            } else {
              // Actualiza en sitio SIN reordenar el LRU (mantiene sincronía con el servidor)
              if (live.value !== null && live.value !== val) opts.onEvict?.(live.value, hash);
              live.value = val;
              live.status = "ready";
              opts.onChange?.();
            }
            pumpDecodes();
          },
          () => {
            inflight -= 1;
            const live = entries.get(hash);
            if (!disposed && live && live.seq === job.seq) {
              live.status = "failed";
              live.value = null;
              opts.onChange?.();
            }
            pumpDecodes();
          },
        );
    }
  }

  function clear() {
    nextSeq += 1;
    decodeQueue.clear();
    for (const [hash, entry] of entries.entries()) {
      if (entry.value !== null) opts.onEvict?.(entry.value, hash);
    }
    entries.clear();
    metaById.clear();
    paused = false;
  }

  return {
    applyEvent(ev: KittyImageEvent) {
      if (disposed) return;
      if (ev.paused) {
        paused = true;
        metaById.clear();
        opts.onChange?.();
        return;
      }
      if ("clear" in ev && ev.clear) {
        metaById.delete(ev.id);
        opts.onChange?.();
        return;
      }
      paused = false;
      const prevMeta = metaById.get(ev.id);
      touchMeta(ev.id, {
        hash: ev.hash,
        cols: ev.cols || prevMeta?.cols || 0,
        rows: ev.rows || prevMeta?.rows || 0,
      });

      const existing = entries.get(ev.hash);
      if (existing) {
        // Refresco síncrono de recencia en ambos casos (full o ref deduplicada)
        touchEntry(ev.hash, existing);
        if (ev.pngB64 && existing.status === "failed") {
          const bytes = decodeBoundedBase64(ev.pngB64, maxImageBytes);
          if (bytes && validateClientPngBytes(bytes, maxImageBytes, maxImageDim).ok) {
            existing.status = "pending";
            existing.seq = ++nextSeq;
            enqueueDecode(ev.hash, existing.seq, bytes);
          }
        }
        opts.onChange?.();
        return;
      }

      if (ev.pngB64) {
        const bytes = decodeBoundedBase64(ev.pngB64, maxImageBytes);
        const valid = bytes ? validateClientPngBytes(bytes, maxImageBytes, maxImageDim) : null;
        if (!bytes || !valid?.ok) {
          const failedEntry: Entry = { status: "failed", value: null, seq: ++nextSeq };
          touchEntry(ev.hash, failedEntry);
          opts.onChange?.();
          return;
        }
        const seq = ++nextSeq;
        const pendingEntry: Entry = { status: "pending", value: null, seq };
        touchEntry(ev.hash, pendingEntry);
        enqueueDecode(ev.hash, seq, bytes);
        opts.onChange?.();
        return;
      }

      // Referencia deduplicada sin entrada local (solo ocurriría tras fallo/pérdida): pinta en blanco
      opts.onChange?.();
    },
    peekValue(hash: string): T | undefined {
      const e = entries.get(hash);
      return e && e.status === "ready" && e.value !== null ? e.value : undefined;
    },
    hasHash(hash: string): boolean {
      return entries.has(hash);
    },
    getMetaById(): ReadonlyMap<number, KittyImageMeta> {
      return metaById;
    },
    isPaused(): boolean {
      return paused;
    },
    inflightCount(): number {
      return inflight;
    },
    clear,
    dispose() {
      disposed = true;
      clear();
    },
  };
}

export type BufferCellLike = {
  getChars(): string;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  getFgColor(): number;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  isBgDefault?: () => boolean;
  getBgColor(): number;
  isUnderlineColorRGB?: () => boolean;
  isUnderlineColorPalette?: () => boolean;
  getUnderlineColor?: () => number;
};

export type BufferLineLike = {
  length: number;
  translateToString(trimRight?: boolean): string;
  getCell(x: number, cell?: BufferCellLike): BufferCellLike | undefined;
};

export type BufferLike = {
  viewportY: number;
  getLine(y: number): BufferLineLike | undefined;
  getNullCell?: () => BufferCellLike;
};

export type KittyPlacement = {
  key: string;
  imageId: number;
  placementId: number;
  originCol: number;
  originRow: number;
  minCol: number;
  maxCol: number;
  minRow: number;
  maxRow: number;
  totalCols: number;
  totalRows: number;
  bgColor: string;
  cellCount: number;
};

const ANSI_16 = [
  "#1c1c1c", "#cd3131", "#0dbc79", "#e5e510",
  "#2472c8", "#bc3fbc", "#11a8cd", "#cccccc",
  "#666666", "#f14c4c", "#23d18b", "#f5f543",
  "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
] as const;

export function paletteIndexToCss(idx: number): string {
  if (idx >= 0 && idx < 16) return ANSI_16[idx];
  if (idx >= 16 && idx <= 231) {
    const n = idx - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const lv = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${lv(r)}, ${lv(g)}, ${lv(b)})`;
  }
  if (idx >= 232 && idx <= 255) {
    const gray = 8 + (idx - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  return "#000000";
}

function cellBgCss(cell: BufferCellLike, defaultBg: string): string {
  if (cell.isBgRGB()) {
    const c = cell.getBgColor();
    return `rgb(${(c >> 16) & 0xff}, ${(c >> 8) & 0xff}, ${c & 0xff})`;
  }
  if (cell.isBgPalette()) {
    return paletteIndexToCss(cell.getBgColor() & 0xff);
  }
  return defaultBg;
}

/**
 * Escanea las filas visibles del buffer de xterm y agrupa las celdas placeholder U+10EEEE
 * en colocaciones geométricas alineadas a la rejilla (soporta scroll parcial, múltiples imágenes,
 * IDs de 8/24/32 bits y diacríticos implícitos por herencia horizontal).
 */
export function scanKittyPlaceholders(
  buffer: BufferLike,
  viewportY: number,
  rows: number,
  cols: number,
  metaById: ReadonlyMap<number, KittyImageMeta>,
  defaultBg = "#000000",
): KittyPlacement[] {
  if (rows <= 0 || cols <= 0) return [];
  const reusable = buffer.getNullCell?.();
  const groups = new Map<
    string,
    {
      imageId: number;
      placementId: number;
      originCol: number;
      originRow: number;
      minCol: number;
      maxCol: number;
      minRow: number;
      maxRow: number;
      maxImgCol: number;
      maxImgRow: number;
      bgColor: string;
      cellCount: number;
    }
  >();

  for (let screenRow = 0; screenRow < rows; screenRow++) {
    const line = buffer.getLine(viewportY + screenRow);
    if (!line) continue;
    // Camino rápido: evita iterar celda por celda si la fila no contiene U+10EEEE
    if (!line.translateToString(false).includes(KITTY_PLACEHOLDER_STR)) continue;

    let prev: {
      baseId: number;
      placementId: number;
      imgRow: number;
      imgCol: number;
      msb: number;
      screenCol: number;
    } | null = null;

    const limitCols = Math.min(cols, line.length);
    for (let screenCol = 0; screenCol < limitCols; screenCol++) {
      const cell = reusable ? line.getCell(screenCol, reusable) : line.getCell(screenCol);
      if (!cell) {
        prev = null;
        continue;
      }
      const chars = cell.getChars();
      if (!chars || chars.codePointAt(0) !== KITTY_PLACEHOLDER_CHAR) {
        prev = null;
        continue;
      }

      const cps: number[] = [];
      for (let off = 2; off < chars.length; ) {
        const cp = chars.codePointAt(off)!;
        cps.push(cp);
        off += cp > 0xffff ? 2 : 1;
      }

      const baseId = cell.isFgRGB()
        ? cell.getFgColor() & 0xffffff
        : cell.isFgPalette()
          ? cell.getFgColor() & 0xff
          : 0;

      // En xterm.js 6 los getters de underlineColor heredan el fgColor cuando no se fijó SGR 58 explícito
      const rawUl =
        cell.isUnderlineColorRGB?.()
          ? (cell.getUnderlineColor?.() ?? -1) & 0xffffff
          : cell.isUnderlineColorPalette?.()
            ? (cell.getUnderlineColor?.() ?? -1) & 0xff
            : -1;
      const placementId = rawUl >= 0 && rawUl !== baseId ? rawUl : 0;

      const d0 = cps.length > 0 ? diacriticToIndex(cps[0]) : -1;
      const d1 = cps.length > 1 ? diacriticToIndex(cps[1]) : -1;
      const d2 = cps.length > 2 ? diacriticToIndex(cps[2]) : -1;

      const canInherit =
        prev !== null &&
        prev.screenCol === screenCol - 1 &&
        prev.baseId === baseId &&
        prev.placementId === placementId;

      let imgRow = 0;
      let imgCol = 0;
      let msb = 0;
      if (d0 < 0 && d1 < 0) {
        if (canInherit) {
          imgRow = prev!.imgRow;
          imgCol = prev!.imgCol + 1;
          msb = prev!.msb;
        }
      } else if (d0 >= 0 && d1 < 0) {
        imgRow = d0;
        if (canInherit && d0 === prev!.imgRow) {
          imgCol = prev!.imgCol + 1;
          msb = prev!.msb;
        }
      } else if (d0 >= 0 && d1 >= 0) {
        imgRow = d0;
        imgCol = d1;
        msb = d2 >= 0 ? d2 : 0;
      }

      prev = { baseId, placementId, imgRow, imgCol, msb, screenCol };

      const imageId = ((msb & 0xff) * 0x1000000) + baseId;
      const originCol = screenCol - imgCol;
      const originRow = screenRow - imgRow;
      const key = `${imageId}:${placementId}:${originCol}:${originRow}`;

      const existing = groups.get(key);
      if (existing) {
        if (screenCol < existing.minCol) existing.minCol = screenCol;
        if (screenCol > existing.maxCol) existing.maxCol = screenCol;
        if (screenRow < existing.minRow) existing.minRow = screenRow;
        if (screenRow > existing.maxRow) existing.maxRow = screenRow;
        if (imgCol > existing.maxImgCol) existing.maxImgCol = imgCol;
        if (imgRow > existing.maxImgRow) existing.maxImgRow = imgRow;
        existing.cellCount += 1;
      } else {
        groups.set(key, {
          imageId,
          placementId,
          originCol,
          originRow,
          minCol: screenCol,
          maxCol: screenCol,
          minRow: screenRow,
          maxRow: screenRow,
          maxImgCol: imgCol,
          maxImgRow: imgRow,
          bgColor: cellBgCss(cell, defaultBg),
          cellCount: 1,
        });
      }
    }
  }

  const out: KittyPlacement[] = [];
  for (const [key, g] of groups.entries()) {
    const meta = metaById.get(g.imageId);
    const totalCols = Math.max(meta?.cols ?? 0, g.maxImgCol + 1);
    const totalRows = Math.max(meta?.rows ?? 0, g.maxImgRow + 1);
    out.push({
      key,
      imageId: g.imageId,
      placementId: g.placementId,
      originCol: g.originCol,
      originRow: g.originRow,
      minCol: g.minCol,
      maxCol: g.maxCol,
      minRow: g.minRow,
      maxRow: g.maxRow,
      totalCols,
      totalRows,
      bgColor: g.bgColor,
      cellCount: g.cellCount,
    });
  }
  return out;
}

/** True si el texto de un span de .xterm-rows está compuesto únicamente por placeholders Kitty (y espacios/NBSP contiguos). */
export function isPureKittyPlaceholderText(text: string): boolean {
  if (!text || !text.includes(KITTY_PLACEHOLDER_STR)) return false;
  return /^(?:[ \u00a0]|\u{10EEEE}\p{M}*)+$/u.test(text);
}
