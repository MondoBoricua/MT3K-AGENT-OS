// Filtro stateful por visor para gráficos Kitty (APC `ESC _ G ... ST/BEL` + placeholders U+10EEEE\p{M}*).
// En modo "strip" (default): elimina el payload APC antes de enviarlo al navegador (ahorro ~98 % con
// animaciones como la mascota de Claude Code) y reemplaza cada celda placeholder por un espacio ASCII
// (0x20) conservando colores SGR y posición del cursor.
// En modo "images": elimina igualmente las secuencias APC del flujo del terminal, conserva las celdas
// placeholder para que el cliente ubique la imagen, ensambla transmisiones PNG directas (f=100),
// valida firma/IHDR/chunks, deduplica por SHA-256 con LRU acotado por visor, invalida IDs cuyos
// reemplazos fallan y aplica presupuestos por visor (bytes SSE, eventos/s y trabajo de entrada/s)
// con pausa automática y salto de decodificación durante la pausa.
// CAN (0x18) y SUB (0x1a) cancelan de inmediato cualquier APC o transmisión pendiente (PROTOCOL.md §133-136).
// En modo "passthrough" deja pasar todo intacto.
import { createHash } from "node:crypto";

/** Límite de almacenamiento para un APC (los chunks reales del protocolo miden ~4 KiB + cabecera). */
export const KITTY_APC_MAX_BYTES = 16 * 1024;
/** Tamaño máximo decodificado (bytes) de una imagen PNG Kitty aceptada. */
export const KITTY_IMAGE_MAX_BYTES = 256 * 1024;
/** Ancho/alto máximo en píxeles leído de la cabecera IHDR del PNG. */
export const KITTY_IMAGE_MAX_DIM = 512;
/** Cantidad máxima de chunks PNG estructurales inspeccionados al validar. */
export const KITTY_PNG_MAX_CHUNKS = 256;
/** Cantidad máxima de fragmentos de continuación por transmisión Kitty. */
export const KITTY_IMAGE_MAX_CHUNKS = 256;
/** Antigüedad máxima (ms) de una transmisión multi-chunk abierta antes de descartarla. */
export const KITTY_IMAGE_ASSEMBLY_TTL_MS = 5000;
/** Cantidad máxima de hashes recordados por visor (LRU de deduplicación). */
export const KITTY_IMAGE_LRU_MAX = 64;
/** Cantidad máxima de metadatos id→imagen recordados por visor. */
export const KITTY_IMAGE_META_MAX = 128;
/** Tope de bytes SSE totales de eventos `image` emitidos por segundo y visor. */
export const KITTY_IMAGE_MAX_BYTES_PER_SEC = 512 * 1024;
/** Tope de eventos `image` (incluyendo referencias deduplicadas y colocaciones) por segundo y visor. */
export const KITTY_IMAGE_MAX_EVENTS_PER_SEC = 60;
/** Tope de bytes base64 ensamblados/procesados (trabajo CPU/hash) por segundo y visor. */
export const KITTY_IMAGE_MAX_WORK_BYTES_PER_SEC = 2 * 1024 * 1024;
/** Ventana temporal (ms) para los presupuestos de ritmo por visor. */
export const KITTY_IMAGE_RATE_WINDOW_MS = 1000;

export const KITTY_FILTER_MODE = Object.freeze({
  STRIP: "strip",
  IMAGES: "images",
  PASSTHROUGH: "passthrough",
});

// U+10EEEE en UTF-8: F4 8E BB AE
const PLACEHOLDER_UTF8 = [0xf4, 0x8e, 0xbb, 0xae];
const COMBINING_RE = /\p{M}/u;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// Claves que indican un comando nuevo (no una continuación m=0/m=1 de una transmisión abierta)
const NON_CONT_KEYS = new Set(["a", "f", "t", "c", "r", "p", "U", "s", "v", "o", "d", "x", "y", "w", "h", "X", "Y", "z", "I", "P", "Q", "H", "V"]);
const SSE_IMAGE_PREFIX_BYTES = Buffer.byteLength("event: image\ndata: \n\n");

/**
 * Valida que un Buffer sea un PNG completo con firma válida, primer chunk IHDR de 13 bytes,
 * dimensiones/tamaño acotados, al menos un IDAT no vacío y terminador IEND (sin inflar datos).
 * @param {Buffer} buf
 * @param {number} [maxBytes]
 * @param {number} [maxDim]
 */
export function validatePngBounds(buf, maxBytes = KITTY_IMAGE_MAX_BYTES, maxDim = KITTY_IMAGE_MAX_DIM) {
  if (!Buffer.isBuffer(buf) || buf.length < 45 || buf.length > maxBytes) {
    return { ok: false, reason: "size_bounds" };
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: "not_png" };
  }
  if (buf.readUInt32BE(8) !== 13) {
    return { ok: false, reason: "bad_ihdr_len" };
  }
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return { ok: false, reason: "missing_ihdr" };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || height < 1 || width > maxDim || height > maxDim) {
    return { ok: false, reason: "dim_bounds" };
  }

  let offset = 8;
  let chunks = 0;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= buf.length) {
    chunks += 1;
    if (chunks > KITTY_PNG_MAX_CHUNKS) {
      return { ok: false, reason: "too_many_chunks" };
    }
    const len = buf.readUInt32BE(offset);
    if (len > maxBytes || offset + 12 + len > buf.length) {
      return { ok: false, reason: "truncated_chunk" };
    }
    const t0 = buf[offset + 4];
    const t1 = buf[offset + 5];
    const t2 = buf[offset + 6];
    const t3 = buf[offset + 7];
    if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) {
      if (len > 0) sawIdat = true;
    } else if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) {
      if (len !== 0) return { ok: false, reason: "bad_iend" };
      sawIend = true;
      break;
    }
    offset += 12 + len;
  }
  if (!sawIdat || !sawIend) {
    return { ok: false, reason: "incomplete_png" };
  }
  return { ok: true, width, height };
}

function parsePositiveU32(raw) {
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) return null;
  return n;
}

function parseNonNegInt(raw, fallback, max) {
  if (raw === undefined || raw === "") return fallback;
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) return fallback;
  return n;
}

function parseApcHeader(headerStr) {
  const params = Object.create(null);
  if (!headerStr) return params;
  const parts = headerStr.split(",");
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i];
    const eq = kv.indexOf("=");
    if (eq <= 0) continue;
    params[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  return params;
}

function isContinuationHeader(params, pendingId) {
  if (params.m !== "0" && params.m !== "1") return false;
  for (const k in params) {
    if (NON_CONT_KEYS.has(k)) return false;
    if (k === "i" && pendingId !== null && params.i !== String(pendingId)) return false;
  }
  return true;
}

function isStandaloneContinuationOnly(params) {
  if (params.m !== "0" && params.m !== "1") return false;
  for (const k in params) {
    if (k !== "m" && k !== "q") return false;
  }
  return true;
}

function decodeUtf8CodePoint(bytes) {
  const len = bytes.length;
  if (len === 2) {
    const cp = ((bytes[0] & 0x1f) << 6) | (bytes[1] & 0x3f);
    return cp >= 0x80 ? cp : -1;
  }
  if (len === 3) {
    const cp = ((bytes[0] & 0x0f) << 12) | ((bytes[1] & 0x3f) << 6) | (bytes[2] & 0x3f);
    if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
    return cp;
  }
  if (len === 4) {
    const cp =
      ((bytes[0] & 0x07) << 18) |
      ((bytes[1] & 0x3f) << 12) |
      ((bytes[2] & 0x3f) << 6) |
      (bytes[3] & 0x3f);
    if (cp < 0x10000 || cp > 0x10ffff) return -1;
    return cp;
  }
  return -1;
}

function isCombiningCodePoint(cp) {
  if (cp < 0x300) return false;
  return COMBINING_RE.test(String.fromCodePoint(cp));
}

function estimateImageSseBytes(ev) {
  return SSE_IMAGE_PREFIX_BYTES + Buffer.byteLength(JSON.stringify(ev));
}

/**
 * Crea un filtro Kitty por visor, stateful entre frames DATA y cortes arbitrarios de chunks.
 * Usa un Buffer predimensionado en lugar de un array JS por byte para mantener el pico de heap ~1×.
 * @param {{
 *   mode?: "strip" | "images" | "passthrough",
 *   maxApcBytes?: number,
 *   onApc?: ((apc: Buffer) => void) | null,
 *   onImage?: ((ev: { id: number, hash: string, cols: number, rows: number, pngB64?: string } | { id: number, clear: true } | { paused: true }) => void) | null,
 *   onError?: ((stage: string) => void) | null,
 *   maxImageBytes?: number,
 *   maxImageDim?: number,
 *   maxImageChunks?: number,
 *   assemblyTtlMs?: number,
 *   maxKnownHashes?: number,
 *   maxImageBytesPerSec?: number,
 *   maxImageEventsPerSec?: number,
 *   maxImageWorkBytesPerSec?: number,
 *   rateWindowMs?: number,
 *   now?: () => number,
 * }} [opts]
 */
export function createKittyFilter({
  mode = KITTY_FILTER_MODE.STRIP,
  maxApcBytes = KITTY_APC_MAX_BYTES,
  onApc = null,
  onImage = null,
  onError = null,
  maxImageBytes = KITTY_IMAGE_MAX_BYTES,
  maxImageDim = KITTY_IMAGE_MAX_DIM,
  maxImageChunks = KITTY_IMAGE_MAX_CHUNKS,
  assemblyTtlMs = KITTY_IMAGE_ASSEMBLY_TTL_MS,
  maxKnownHashes = KITTY_IMAGE_LRU_MAX,
  maxImageBytesPerSec = KITTY_IMAGE_MAX_BYTES_PER_SEC,
  maxImageEventsPerSec = KITTY_IMAGE_MAX_EVENTS_PER_SEC,
  maxImageWorkBytesPerSec = KITTY_IMAGE_MAX_WORK_BYTES_PER_SEC,
  rateWindowMs = KITTY_IMAGE_RATE_WINDOW_MS,
  now = Date.now,
} = {}) {
  let inBytes = 0;
  let outBytes = 0;
  let apcStripped = 0;
  let placeholdersBlanked = 0;
  let droppedUnterminated = 0;
  let imagesEmitted = 0;
  let imagesDeduped = 0;
  let imagesDropped = 0;
  let imagesRatePaused = 0;
  let imagePayloadBytes = 0;
  let imageSseBytes = 0;
  let filterErrors = 0;

  if (mode === KITTY_FILTER_MODE.PASSTHROUGH) {
    return {
      mode,
      push(raw) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        inBytes += buf.length;
        outBytes += buf.length;
        return buf;
      },
      flush() {
        return Buffer.alloc(0);
      },
      reset() {},
      stats() {
        return {
          inBytes,
          outBytes,
          apcStripped,
          placeholdersBlanked,
          droppedUnterminated,
          imagesEmitted,
          imagesDeduped,
          imagesDropped,
          imagesRatePaused,
          imagePayloadBytes,
          imageSseBytes,
          filterErrors,
          knownHashes: 0,
          ratePaused: false,
        };
      },
    };
  }

  let imagesMode = mode === KITTY_FILTER_MODE.IMAGES;
  let blankPlaceholders = !imagesMode;
  let captureApc = Boolean(onApc) || imagesMode;
  const maxB64Len = Math.ceil(maxImageBytes / 3) * 4 + 4;

  // Estado de ensamblado/dedupe/rate-cap por visor (solo en modo "images")
  // pendingImg: { id, cols, rows, discard, buf, len, chunkCount, startedAt }
  let pendingImg = null;
  const knownHashes = new Map(); // hash -> true (orden LRU — misma secuencia lógica que el cliente)
  const imageMeta = new Map(); // id -> { hash, cols, rows } (acotado a KITTY_IMAGE_META_MAX)

  // Ventana deslizante O(1) amortizado con sumas incrementales
  const rateHits = []; // { at: number, sseBytes: number, workBytes: number, events: number }
  let rateHead = 0;
  let windowSseBytes = 0;
  let windowWorkBytes = 0;
  let windowEvents = 0;
  let pauseUntil = 0;
  let pauseNotified = false;

  function pruneRate(t) {
    const cutoff = t - rateWindowMs;
    while (rateHead < rateHits.length && rateHits[rateHead].at <= cutoff) {
      const expired = rateHits[rateHead++];
      windowSseBytes -= expired.sseBytes;
      windowWorkBytes -= expired.workBytes;
      windowEvents -= expired.events;
    }
    if (rateHead > 64 && rateHead * 2 >= rateHits.length) {
      rateHits.splice(0, rateHead);
      rateHead = 0;
    }
  }

  function recordRate(t, sseBytes, workBytes, events) {
    rateHits.push({ at: t, sseBytes, workBytes, events });
    windowSseBytes += sseBytes;
    windowWorkBytes += workBytes;
    windowEvents += events;
  }

  function isRatePausedAt(t) {
    pruneRate(t);
    if (pauseUntil > 0 && t < pauseUntil) return true;
    pauseUntil = 0;
    return false;
  }

  function touchLru(map, key, val, limit) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function triggerPause(t) {
    const oldestAt = rateHead < rateHits.length ? rateHits[rateHead].at : t;
    pauseUntil = Math.max(t + 1, oldestAt + rateWindowMs);
    imagesRatePaused += 1;
    imagesDropped += 1;
    // Al pausar, invalida asociaciones id→imagen en ambos extremos (evita revivir imágenes viejas al reanudar)
    imageMeta.clear();
    pendingImg = null;
    if (!pauseNotified) {
      pauseNotified = true;
      onImage?.({ paused: true });
    }
  }

  /** Cobra bytes de trabajo (ensamblado/decodificación) ANTES de reservar/copiar; nunca se devuelve al abortar. */
  function chargeWorkBytes(t, n) {
    if (n <= 0) return true;
    if (isRatePausedAt(t)) {
      imagesRatePaused += 1;
      imagesDropped += 1;
      return false;
    }
    if (windowWorkBytes + n > maxImageWorkBytesPerSec) {
      triggerPause(t);
      return false;
    }
    recordRate(t, 0, n, 0);
    return true;
  }

  function emitBudgetedImageEvent(t, ev, { isDeduped = false, payloadBytes = 0, hashToTouch = null } = {}) {
    if (isRatePausedAt(t)) {
      imagesRatePaused += 1;
      imagesDropped += 1;
      return false;
    }
    const sseBytes = estimateImageSseBytes(ev);
    if (windowSseBytes + sseBytes > maxImageBytesPerSec || windowEvents + 1 > maxImageEventsPerSec) {
      triggerPause(t);
      return false;
    }
    pauseNotified = false;
    recordRate(t, sseBytes, 0, 1);
    if (hashToTouch) {
      touchLru(knownHashes, hashToTouch, true, maxKnownHashes);
    }
    imagesEmitted += 1;
    if (isDeduped) imagesDeduped += 1;
    if (payloadBytes > 0) imagePayloadBytes += payloadBytes;
    imageSseBytes += sseBytes;
    onImage?.(ev);
    return true;
  }

  function invalidateImageId(id, t = now()) {
    if (id === null || id === undefined || !imageMeta.has(id)) return;
    imageMeta.delete(id);
    if (isRatePausedAt(t)) return;
    emitBudgetedImageEvent(t, { id, clear: true });
  }

  function abortPendingImg(countDrop = true) {
    if (pendingImg === null) return;
    const old = pendingImg;
    pendingImg = null;
    if (countDrop && !old.discard) imagesDropped += 1;
    if (old.id !== null) invalidateImageId(old.id);
  }

  function appendPendingBytes(entry, b64Buf) {
    if (entry.discard || b64Buf.length === 0) return;
    if (entry.len + b64Buf.length > maxB64Len) {
      entry.discard = true;
      entry.buf = null;
      entry.len = 0;
      imagesDropped += 1;
      if (entry.id !== null) invalidateImageId(entry.id);
      return;
    }
    if (!entry.buf) {
      const cap = Math.min(maxB64Len, Math.max(256, b64Buf.length));
      entry.buf = Buffer.allocUnsafe(cap);
    } else if (entry.len + b64Buf.length > entry.buf.length) {
      const nextCap = Math.min(maxB64Len, Math.max(entry.buf.length * 2, entry.len + b64Buf.length));
      const next = Buffer.allocUnsafe(nextCap);
      entry.buf.copy(next, 0, 0, entry.len);
      entry.buf = next;
    }
    b64Buf.copy(entry.buf, entry.len);
    entry.len += b64Buf.length;
  }

  function finalizeImage(entry) {
    const t = now();
    const rawBuf = entry.buf;
    const rawLen = entry.len;
    entry.buf = null;
    entry.len = 0;

    if (isRatePausedAt(t)) {
      imagesRatePaused += 1;
      imagesDropped += 1;
      return;
    }

    // Los bytes de trabajo ya se cobraron fragmento a fragmento antes de copiar (sin doble cobro).
    if (!rawBuf || rawLen === 0 || rawLen > maxB64Len || (rawLen & 3) !== 0) {
      imagesDropped += 1;
      invalidateImageId(entry.id, t);
      return;
    }
    const b64 = rawBuf.subarray(0, rawLen).toString("latin1");
    if (!BASE64_RE.test(b64)) {
      imagesDropped += 1;
      invalidateImageId(entry.id, t);
      return;
    }
    const pngBuf = Buffer.from(b64, "base64");
    const check = validatePngBounds(pngBuf, maxImageBytes, maxImageDim);
    if (!check.ok) {
      imagesDropped += 1;
      invalidateImageId(entry.id, t);
      return;
    }

    const hash = createHash("sha256").update(pngBuf).digest("hex").slice(0, 32);
    const prevMeta = imageMeta.get(entry.id);
    const cols = entry.cols || prevMeta?.cols || 0;
    const rows = entry.rows || prevMeta?.rows || 0;

    if (knownHashes.has(hash)) {
      const ok = emitBudgetedImageEvent(
        t,
        { id: entry.id, hash, cols, rows },
        { isDeduped: true, hashToTouch: hash },
      );
      if (ok) touchLru(imageMeta, entry.id, { hash, cols, rows }, KITTY_IMAGE_META_MAX);
      return;
    }

    const pngB64 = pngBuf.toString("base64");
    const ok = emitBudgetedImageEvent(
      t,
      { id: entry.id, hash, cols, rows, pngB64 },
      { payloadBytes: pngB64.length, hashToTouch: hash },
    );
    if (ok) touchLru(imageMeta, entry.id, { hash, cols, rows }, KITTY_IMAGE_META_MAX);
  }

  function handleApcForImages(payloadBuf) {
    // payloadBuf comienza con ESC _ G (3 bytes) y termina con ESC \ (2 bytes) o BEL (1 byte)
    if (payloadBuf.length < 4) return;
    let end = payloadBuf.length;
    if (payloadBuf[end - 1] === 0x07) end -= 1;
    else if (end >= 5 && payloadBuf[end - 2] === 0x1b && payloadBuf[end - 1] === 0x5c) end -= 2;
    const body = payloadBuf.subarray(3, end);
    const semi = body.indexOf(0x3b); // ';'
    const headerStr = (semi >= 0 ? body.subarray(0, semi) : body).toString("latin1");
    const b64Buf = semi >= 0 ? body.subarray(semi + 1) : Buffer.alloc(0);
    const params = parseApcHeader(headerStr);
    const t = now();

    // Durante pausa: omite por completo ensamblado, base64, PNG y SHA-256 (sigue eliminando APC)
    if (isRatePausedAt(t)) {
      if (pendingImg !== null) pendingImg = null;
      if (b64Buf.length > 0 || params.a === "T" || params.a === "t" || params.a === "p") {
        imagesRatePaused += 1;
        imagesDropped += 1;
      }
      return;
    }

    // Caducidad de transmisión abierta demasiado antigua
    if (pendingImg !== null && t - pendingImg.startedAt > assemblyTtlMs) {
      abortPendingImg(true);
    }

    if (pendingImg !== null) {
      if (isContinuationHeader(params, pendingImg.id)) {
        const cur = pendingImg;
        const more = params.m === "1";
        cur.chunkCount += 1;
        if (!chargeWorkBytes(t, b64Buf.length)) {
          return;
        }
        if (!cur.discard && cur.chunkCount > maxImageChunks) {
          cur.discard = true;
          cur.buf = null;
          cur.len = 0;
          imagesDropped += 1;
          if (cur.id !== null) invalidateImageId(cur.id, t);
        } else {
          appendPendingBytes(cur, b64Buf);
        }
        if (pendingImg !== cur) return;
        if (!more) {
          pendingImg = null;
          if (!cur.discard) finalizeImage(cur);
        }
        return;
      }
      // Cualquier APC que no sea continuación compatible descarta la transmisión pendiente y se procesa aparte
      abortPendingImg(true);
    }

    // Continuación huérfana (sin transmisión abierta, p. ej. tras CAN/SUB o caducidad): descartar
    if (isStandaloneContinuationOnly(params)) {
      if (b64Buf.length > 0 && !chargeWorkBytes(t, b64Buf.length)) return;
      imagesDropped += 1;
      return;
    }

    const action = params.a || "t";
    if (action === "T" || action === "t") {
      const more = params.m === "1";
      const format = params.f !== undefined ? Number(params.f) : 32;
      const medium = params.t || "d";
      const id = parsePositiveU32(params.i);
      const cols = parseNonNegInt(params.c, 0, 512);
      const rows = parseNonNegInt(params.r, 0, 512);
      // Cobrar bytes de trabajo de cada fragmento ANTES de reservar/copiar (incluso si falla o se aborta después)
      if (!chargeWorkBytes(t, b64Buf.length)) {
        return;
      }
      if (format !== 100 || medium !== "d" || id === null) {
        imagesDropped += 1;
        if (id !== null) invalidateImageId(id, t);
        if (more) {
          pendingImg = { id, cols: 0, rows: 0, discard: true, buf: null, len: 0, chunkCount: 1, startedAt: t };
        }
        return;
      }
      if (b64Buf.length > maxB64Len) {
        imagesDropped += 1;
        invalidateImageId(id, t);
        if (more) {
          pendingImg = { id, cols: 0, rows: 0, discard: true, buf: null, len: 0, chunkCount: 1, startedAt: t };
        }
        return;
      }
      const entry = {
        id,
        cols,
        rows,
        discard: false,
        buf: null,
        len: 0,
        chunkCount: 1,
        startedAt: t,
      };
      appendPendingBytes(entry, b64Buf);
      if (more) {
        pendingImg = entry;
      } else if (!entry.discard) {
        finalizeImage(entry);
      }
      return;
    }

    if (action === "p") {
      const id = parsePositiveU32(params.i);
      if (id === null) return;
      const meta = imageMeta.get(id);
      if (!meta) return;
      const cols = parseNonNegInt(params.c, 0, 512);
      const rows = parseNonNegInt(params.r, 0, 512);
      const nextCols = cols || meta.cols;
      const nextRows = rows || meta.rows;
      if (nextCols === meta.cols && nextRows === meta.rows) return;
      if (!knownHashes.has(meta.hash)) return;
      const ok = emitBudgetedImageEvent(
        t,
        { id, hash: meta.hash, cols: nextCols, rows: nextRows },
        { isDeduped: true, hashToTouch: meta.hash },
      );
      if (ok) {
        // Refresca también la recencia de imageMeta (igual que touchMeta en el cliente, frontera 128/129)
        touchLru(imageMeta, id, { hash: meta.hash, cols: nextCols, rows: nextRows }, KITTY_IMAGE_META_MAX);
      }
      return;
    }

    if (action === "d") {
      const d = params.d || "a";
      if (d === "i" || d === "I") {
        const id = parsePositiveU32(params.i);
        if (id !== null) invalidateImageId(id, t);
      } else if (d === "a" || d === "A") {
        for (const id of [...imageMeta.keys()]) {
          invalidateImageId(id, t);
        }
      }
    }
  }

  // Estado entre chunks:
  // escState: 0 = nada, 1 = visto ESC (0x1b), 2 = visto ESC _ (0x1b 0x5f)
  let escState = 0;
  let inApc = false;
  let apcEsc = false; // visto 0x1b dentro de APC esperando '\\' (0x5c)
  let apcBytes = 0;
  let apcOversized = false; // superó maxApcBytes: sigue descartando hasta ST/BEL/cancel/resync sin emitir texto
  let apcBuf = captureApc ? [] : null;

  // Placeholder U+10EEEE + marcas combinantes \p{M}*
  let matchLen = 0; // 0..3 bytes emparejados de F4 8E BB AE
  let inPlaceholder = false;
  let cpBuf = [];
  let cpNeed = 0;

  // Acumulador de salida en Buffer (crece si hiciera falta por bytes retenidos previos)
  let outBuf = Buffer.alloc(0);
  let outLen = 0;

  function ensureCap(extra) {
    if (outLen + extra <= outBuf.length) return;
    const next = Buffer.allocUnsafe(Math.max(outBuf.length * 2, outLen + extra, 64));
    if (outLen > 0) outBuf.copy(next, 0, 0, outLen);
    outBuf = next;
  }

  function emitByte(b) {
    ensureCap(1);
    outBuf[outLen++] = b;
  }

  function flushHeldMatch() {
    if (matchLen > 0) {
      ensureCap(matchLen);
      for (let k = 0; k < matchLen; k++) outBuf[outLen++] = PLACEHOLDER_UTF8[k];
      matchLen = 0;
    }
  }

  function degradeToStrip(stage) {
    filterErrors += 1;
    imagesMode = false;
    blankPlaceholders = true;
    captureApc = Boolean(onApc);
    pendingImg = null;
    imageMeta.clear();
    knownHashes.clear();
    if (!pauseNotified) {
      pauseNotified = true;
      try {
        onImage?.({ paused: true });
      } catch {
        /* nunca propagar error del callback */
      }
    }
    try {
      onError?.(stage);
    } catch {
      /* nunca propagar error del logger */
    }
  }

  function finishApc() {
    const wasOversized = apcOversized;
    inApc = false;
    apcEsc = false;
    apcBytes = 0;
    apcOversized = false;
    if (wasOversized) {
      if (apcBuf) apcBuf = [];
      return;
    }
    apcStripped += 1;
    if (apcBuf) {
      const payload = Buffer.from(apcBuf);
      apcBuf = [];
      try {
        onApc?.(payload);
      } catch {
        degradeToStrip("apc");
      }
      if (imagesMode) {
        try {
          handleApcForImages(payload);
        } catch {
          degradeToStrip("images");
        }
      }
    }
  }

  function abortApc() {
    const alreadyCounted = apcOversized;
    inApc = false;
    apcEsc = false;
    apcBytes = 0;
    apcOversized = false;
    if (apcBuf) apcBuf = [];
    if (!alreadyCounted) droppedUnterminated += 1;
    abortPendingImg(true);
  }

  function processNormalByte(b) {
    // CAN (0x18) o SUB (0x1a) cancelan cualquier prefijo ESC / ESC _ o transmisión multi-chunk pendiente
    if (b === 0x18 || b === 0x1a) {
      escState = 0;
      flushHeldMatch();
      abortPendingImg(true);
      emitByte(b);
      return;
    }

    // 1. Detectar prefijo ESC _ G
    if (escState === 1) {
      if (b === 0x5f) {
        escState = 2;
        return;
      }
      escState = 0;
      emitByte(0x1b);
    } else if (escState === 2) {
      if (b === 0x47) {
        escState = 0;
        inApc = true;
        apcEsc = false;
        apcBytes = 3;
        apcOversized = false;
        if (apcBuf) apcBuf = [0x1b, 0x5f, 0x47];
        return;
      }
      escState = 0;
      emitByte(0x1b);
      emitByte(0x5f);
    }

    if (b === 0x1b) {
      flushHeldMatch();
      escState = 1;
      return;
    }

    // 2. Detectar placeholder U+10EEEE (F4 8E BB AE) — solo en modo strip
    if (blankPlaceholders) {
      if (b === PLACEHOLDER_UTF8[matchLen]) {
        matchLen += 1;
        if (matchLen === PLACEHOLDER_UTF8.length) {
          matchLen = 0;
          emitByte(0x20);
          placeholdersBlanked += 1;
          inPlaceholder = true;
        }
        return;
      }
      if (matchLen > 0) {
        flushHeldMatch();
        if (b === PLACEHOLDER_UTF8[0]) {
          matchLen = 1;
          return;
        }
      }
    }
    emitByte(b);
  }

  function processByte(b) {
    if (inApc) {
      // ECMA-48 / PROTOCOL.md §135-136: CAN (0x18) / SUB (0x1a) cancelan un APC incompleto
      if (b === 0x18 || b === 0x1a) {
        abortApc();
        emitByte(b);
        return;
      }

      if (apcEsc) {
        if (b === 0x5c) {
          apcBytes += 1;
          if (apcBuf && !apcOversized) apcBuf.push(b);
          finishApc();
          return;
        }
        if (apcOversized) {
          // ESC seguido de algo distinto de '\' dentro de un APC sobredimensionado indica secuencia nueva (p. ej. CSI)
          abortApc();
          processNormalByte(0x1b);
          processNormalByte(b);
          return;
        }
        apcBytes += 1;
        if (apcBuf) apcBuf.push(b);
        apcEsc = b === 0x1b;
      } else if (b === 0x07) {
        apcBytes += 1;
        if (apcBuf && !apcOversized) apcBuf.push(b);
        finishApc();
        return;
      } else if (b === 0x1b) {
        apcBytes += 1;
        if (apcBuf && !apcOversized) apcBuf.push(b);
        apcEsc = true;
      } else if (apcOversized && (b < 0x20 || b === 0x7f)) {
        // Un APC Kitty solo contiene ASCII imprimible; un C0 (CR/LF/etc.) resincroniza de inmediato
        abortApc();
        processNormalByte(b);
        return;
      } else {
        apcBytes += 1;
        if (apcBuf && !apcOversized) apcBuf.push(b);
      }

      if (!apcOversized && apcBytes > maxApcBytes) {
        apcOversized = true;
        droppedUnterminated += 1;
        // Antes de liberar el buffer del APC sobredimensionado, buscar el delimitador ';' dentro de la
        // cabecera acotada: solo confiar en `i=` si la cabecera está completa antes de ';'; de lo contrario
        // invalidar conservadoramente todas las asociaciones activas del visor (Security 3A).
        if (imagesMode && apcBuf && apcBuf.length > 3) {
          try {
            const t = now();
            const semi = apcBuf.indexOf(0x3b, 3);
            let params = null;
            let targetId = null;
            if (semi >= 3) {
              const headerStr = Buffer.from(apcBuf.slice(3, semi)).toString("latin1");
              params = parseApcHeader(headerStr);
              targetId = parsePositiveU32(params.i);
            }
            abortPendingImg(false);
            if (chargeWorkBytes(t, apcBytes)) {
              imagesDropped += 1;
              if (targetId !== null) {
                invalidateImageId(targetId, t);
                if (params?.m === "1") {
                  pendingImg = { id: targetId, cols: 0, rows: 0, discard: true, buf: null, len: 0, chunkCount: 1, startedAt: t };
                }
              } else if (imageMeta.size > 0) {
                for (const id of [...imageMeta.keys()]) {
                  invalidateImageId(id, t);
                }
              }
            }
          } catch {
            degradeToStrip("oversized_apc");
          }
        } else {
          abortPendingImg(true);
        }
        if (apcBuf) apcBuf = [];
      }
      // En estado apcOversized se descarta en O(1) memoria hasta ST, BEL, CAN/SUB, ESC <no-\> o C0:
      // nunca se filtra parte del payload APC como texto aunque supere 64 KiB (Security 5).
      return;
    }

    if (!inPlaceholder) {
      processNormalByte(b);
      return;
    }

    // Consumiendo marcas combinantes \p{M}* tras U+10EEEE (solo alcanzable en modo strip)
    if (cpBuf.length === 0) {
      if (b < 0x80) {
        inPlaceholder = false;
        processNormalByte(b);
        return;
      }
      if (b >= 0xc2 && b <= 0xdf) {
        cpNeed = 2;
        cpBuf.push(b);
        return;
      }
      if (b >= 0xe0 && b <= 0xef) {
        cpNeed = 3;
        cpBuf.push(b);
        return;
      }
      if (b >= 0xf0 && b <= 0xf4) {
        cpNeed = 4;
        cpBuf.push(b);
        return;
      }
      inPlaceholder = false;
      emitByte(b);
      return;
    }

    if ((b & 0xc0) !== 0x80) {
      inPlaceholder = false;
      const saved = cpBuf;
      cpBuf = [];
      cpNeed = 0;
      for (const s of saved) processNormalByte(s);
      processNormalByte(b);
      return;
    }

    cpBuf.push(b);
    if (cpBuf.length < cpNeed) return;

    const saved = cpBuf;
    cpBuf = [];
    cpNeed = 0;
    const cp = decodeUtf8CodePoint(saved);
    if (cp >= 0 && isCombiningCodePoint(cp)) {
      return;
    }
    inPlaceholder = false;
    for (const s of saved) processNormalByte(s);
  }

  return {
    get mode() {
      return imagesMode ? KITTY_FILTER_MODE.IMAGES : KITTY_FILTER_MODE.STRIP;
    },
    push(raw) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      inBytes += buf.length;
      if (buf.length === 0) return buf;
      try {
        if (
          !inApc &&
          escState === 0 &&
          !inPlaceholder &&
          matchLen === 0 &&
          pendingImg === null &&
          !buf.includes(0x1b) &&
          (!blankPlaceholders || !buf.includes(0xf4))
        ) {
          outBytes += buf.length;
          return buf;
        }
        // Capacidad inicial = entrada + máx. 8 bytes retenidos entre chunks
        outBuf = Buffer.allocUnsafe(buf.length + 8);
        outLen = 0;
        for (let i = 0; i < buf.length; i++) {
          processByte(buf[i]);
        }
        const res = outLen === 0 ? Buffer.alloc(0) : outBuf.subarray(0, outLen);
        outBuf = Buffer.alloc(0);
        outLen = 0;
        outBytes += res.length;
        return res;
      } catch {
        const partial = outLen > 0 ? Buffer.from(outBuf.subarray(0, outLen)) : Buffer.alloc(0);
        outBuf = Buffer.alloc(0);
        outLen = 0;
        escState = 0;
        inApc = false;
        apcEsc = false;
        apcBytes = 0;
        apcOversized = false;
        apcBuf = onApc ? [] : null;
        matchLen = 0;
        inPlaceholder = false;
        cpBuf = [];
        cpNeed = 0;
        degradeToStrip("push");
        outBytes += partial.length;
        return partial;
      }
    },
    flush() {
      try {
        outBuf = Buffer.allocUnsafe(16);
        outLen = 0;
        if (escState === 1) emitByte(0x1b);
        else if (escState === 2) { emitByte(0x1b); emitByte(0x5f); }
        escState = 0;
        if (inApc) {
          abortApc();
        } else {
          abortPendingImg(true);
        }
        flushHeldMatch();
        if (cpBuf.length > 0) {
          for (const s of cpBuf) emitByte(s);
          cpBuf = [];
          cpNeed = 0;
        }
        inPlaceholder = false;
        const res = outLen === 0 ? Buffer.alloc(0) : Buffer.from(outBuf.subarray(0, outLen));
        outBuf = Buffer.alloc(0);
        outLen = 0;
        outBytes += res.length;
        return res;
      } catch {
        outBuf = Buffer.alloc(0);
        outLen = 0;
        escState = 0;
        inApc = false;
        apcEsc = false;
        apcBytes = 0;
        apcOversized = false;
        apcBuf = onApc ? [] : null;
        matchLen = 0;
        inPlaceholder = false;
        cpBuf = [];
        cpNeed = 0;
        degradeToStrip("flush");
        return Buffer.alloc(0);
      }
    },
    reset() {
      escState = 0;
      inApc = false;
      apcEsc = false;
      apcBytes = 0;
      apcOversized = false;
      if (apcBuf) apcBuf = [];
      matchLen = 0;
      inPlaceholder = false;
      cpBuf = [];
      cpNeed = 0;
      pendingImg = null;
    },
    stats() {
      const t = now();
      pruneRate(t);
      return {
        inBytes,
        outBytes,
        apcStripped,
        placeholdersBlanked,
        droppedUnterminated,
        imagesEmitted,
        imagesDeduped,
        imagesDropped,
        imagesRatePaused,
        imagePayloadBytes,
        imageSseBytes,
        filterErrors,
        knownHashes: knownHashes.size,
        ratePaused: pauseUntil > 0 && t < pauseUntil,
      };
    },
  };
}
