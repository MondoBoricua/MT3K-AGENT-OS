/**
 * Filtro stateful (a nivel de bytes UTF-8) para celdas placeholder del protocolo Kitty Graphics
 * (U+10EEEE seguido de marcas diacríticas combinantes \p{M}*).
 * Reemplaza cada celda placeholder por un espacio ASCII (0x20), conservando colores SGR y posición
 * del cursor intactos incluso cuando la secuencia llega partida entre chunks.
 */

/** Bandera por defecto (ON): en una tarea posterior se sustituirá por dibujo real de imágenes. */
export const KITTY_PLACEHOLDER_BLANK = true;

// U+10EEEE codificado en UTF-8: F4 8E BB AE
const PLACEHOLDER_UTF8 = [0xf4, 0x8e, 0xbb, 0xae] as const;
const COMBINING_RE = /\p{M}/u;

function decodeUtf8CodePoint(bytes: readonly number[]): number {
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

function isCombiningCodePoint(cp: number): boolean {
  if (cp < 0x300) return false;
  return COMBINING_RE.test(String.fromCodePoint(cp));
}

export type KittyPlaceholderFilter = {
  push: (chunk: Uint8Array) => Uint8Array;
  flush: () => Uint8Array;
  reset: () => void;
};

export function createKittyPlaceholderFilter(opts?: { enabled?: boolean }): KittyPlaceholderFilter {
  const enabled = opts?.enabled ?? KITTY_PLACEHOLDER_BLANK;
  if (!enabled) {
    return {
      push: (chunk) => chunk,
      flush: () => new Uint8Array(0),
      reset: () => {},
    };
  }

  let matchLen = 0; // 0..3 bytes ya emparejados del prefijo F4 8E BB AE
  let inPlaceholder = false;
  let cpBuf: number[] = [];
  let cpNeed = 0;

  function processNormalByte(b: number, out: number[]) {
    if (b === PLACEHOLDER_UTF8[matchLen]) {
      matchLen += 1;
      if (matchLen === PLACEHOLDER_UTF8.length) {
        matchLen = 0;
        out.push(0x20); // 1 celda en blanco (mantiene colores y posición del cursor)
        inPlaceholder = true;
      }
      return;
    }
    if (matchLen > 0) {
      for (let k = 0; k < matchLen; k++) out.push(PLACEHOLDER_UTF8[k]);
      matchLen = 0;
      if (b === PLACEHOLDER_UTF8[0]) {
        matchLen = 1;
        return;
      }
    }
    out.push(b);
  }

  function processByte(b: number, out: number[]) {
    if (!inPlaceholder) {
      processNormalByte(b, out);
      return;
    }

    if (cpBuf.length === 0) {
      if (b < 0x80) {
        inPlaceholder = false;
        processNormalByte(b, out);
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
      out.push(b);
      return;
    }

    if ((b & 0xc0) !== 0x80) {
      // Secuencia UTF-8 inválida tras el placeholder: conserva bytes y sale del modo diacrítico
      inPlaceholder = false;
      const saved = cpBuf;
      cpBuf = [];
      cpNeed = 0;
      for (const s of saved) processNormalByte(s, out);
      processNormalByte(b, out);
      return;
    }

    cpBuf.push(b);
    if (cpBuf.length < cpNeed) return;

    const saved = cpBuf;
    cpBuf = [];
    cpNeed = 0;
    const cp = decodeUtf8CodePoint(saved);
    if (cp >= 0 && isCombiningCodePoint(cp)) {
      // Diacrítico combinante del placeholder: se descarta y se sigue en inPlaceholder
      return;
    }

    // No es marca combinante (puede ser otro U+10EEEE u otro glifo): re-procesa normalmente
    inPlaceholder = false;
    for (const s of saved) processNormalByte(s, out);
  }

  return {
    push(chunk: Uint8Array): Uint8Array {
      if (chunk.length === 0) return chunk;
      // Camino rápido sin copias cuando no hay estado activo ni lead byte 0xF4
      if (!inPlaceholder && matchLen === 0 && !chunk.includes(0xf4)) {
        return chunk;
      }
      const out: number[] = [];
      for (let i = 0; i < chunk.length; i++) {
        processByte(chunk[i], out);
      }
      return new Uint8Array(out);
    },
    flush(): Uint8Array {
      const out: number[] = [];
      if (matchLen > 0) {
        for (let k = 0; k < matchLen; k++) out.push(PLACEHOLDER_UTF8[k]);
        matchLen = 0;
      }
      if (cpBuf.length > 0) {
        for (const s of cpBuf) out.push(s);
        cpBuf = [];
        cpNeed = 0;
      }
      inPlaceholder = false;
      return new Uint8Array(out);
    },
    reset() {
      matchLen = 0;
      inPlaceholder = false;
      cpBuf = [];
      cpNeed = 0;
    },
  };
}
