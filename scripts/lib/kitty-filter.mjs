// Filtro stateful por visor para gráficos Kitty (APC `ESC _ G ... ST/BEL` + placeholders U+10EEEE\p{M}*).
// En modo "strip" (default): elimina el payload APC antes de enviarlo al navegador (ahorro ~98 % con
// animaciones como la mascota de Claude Code) y reemplaza cada celda placeholder por un espacio ASCII
// (0x20) conservando colores SGR y posición del cursor.
// CAN (0x18) y SUB (0x1a) cancelan de inmediato cualquier APC o prefijo incompleto (repintado de
// recuperación tras RESIZE, PROTOCOL.md §133-136) y dejan pasar el repintado intacto.
// En modo "passthrough" deja pasar todo intacto (listo para dibujo real de imágenes en otra tarea).

/** Límite de bytes para un APC sin cerrar (los chunks reales del protocolo miden ~4 KiB + cabecera). */
export const KITTY_APC_MAX_BYTES = 16 * 1024;

export const KITTY_FILTER_MODE = Object.freeze({
  STRIP: "strip",
  PASSTHROUGH: "passthrough",
});

// U+10EEEE en UTF-8: F4 8E BB AE
const PLACEHOLDER_UTF8 = [0xf4, 0x8e, 0xbb, 0xae];
const COMBINING_RE = /\p{M}/u;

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

/**
 * Crea un filtro Kitty por visor, stateful entre frames DATA y cortes arbitrarios de chunks.
 * Usa un Buffer predimensionado en lugar de un array JS por byte para mantener el pico de heap ~1×.
 * @param {{ mode?: "strip" | "passthrough", maxApcBytes?: number, onApc?: ((apc: Buffer) => void) | null }} [opts]
 */
export function createKittyFilter({
  mode = KITTY_FILTER_MODE.STRIP,
  maxApcBytes = KITTY_APC_MAX_BYTES,
  onApc = null,
} = {}) {
  let inBytes = 0;
  let outBytes = 0;
  let apcStripped = 0;
  let placeholdersBlanked = 0;
  let droppedUnterminated = 0;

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
        return { inBytes, outBytes, apcStripped, placeholdersBlanked, droppedUnterminated };
      },
    };
  }

  // Estado entre chunks:
  // escState: 0 = nada, 1 = visto ESC (0x1b), 2 = visto ESC _ (0x1b 0x5f)
  let escState = 0;
  let inApc = false;
  let apcEsc = false; // visto 0x1b dentro de APC esperando '\\' (0x5c)
  let apcBytes = 0;
  let apcBuf = onApc ? [] : null;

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

  function processNormalByte(b) {
    // CAN (0x18) o SUB (0x1a) cancelan cualquier prefijo ESC / ESC _ pendiente y pasan al visor
    if (b === 0x18 || b === 0x1a) {
      escState = 0;
      flushHeldMatch();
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

    // 2. Detectar placeholder U+10EEEE (F4 8E BB AE)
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
    emitByte(b);
  }

  function processByte(b) {
    if (inApc) {
      // ECMA-48 / PROTOCOL.md §135-136: CAN (0x18) / SUB (0x1a) cancelan un APC incompleto
      // para no tragarse un repintado de recuperación tras RESIZE.
      if (b === 0x18 || b === 0x1a) {
        inApc = false;
        apcEsc = false;
        apcBytes = 0;
        if (apcBuf) apcBuf = [];
        droppedUnterminated += 1;
        emitByte(b);
        return;
      }

      apcBytes += 1;
      if (apcBuf) apcBuf.push(b);
      if (apcEsc) {
        if (b === 0x5c) {
          inApc = false;
          apcEsc = false;
          apcStripped += 1;
          if (apcBuf) {
            const payload = Buffer.from(apcBuf);
            apcBuf = [];
            onApc?.(payload);
          }
          apcBytes = 0;
          return;
        }
        apcEsc = b === 0x1b;
      } else if (b === 0x07) {
        inApc = false;
        apcEsc = false;
        apcStripped += 1;
        if (apcBuf) {
          const payload = Buffer.from(apcBuf);
          apcBuf = [];
          onApc?.(payload);
        }
        apcBytes = 0;
        return;
      } else if (b === 0x1b) {
        apcEsc = true;
      }

      if (apcBytes > maxApcBytes) {
        inApc = false;
        apcEsc = false;
        apcBytes = 0;
        if (apcBuf) apcBuf = [];
        droppedUnterminated += 1;
      }
      return;
    }

    if (!inPlaceholder) {
      processNormalByte(b);
      return;
    }

    // Consumiendo marcas combinantes \p{M}* tras U+10EEEE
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
    mode,
    push(raw) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      inBytes += buf.length;
      if (buf.length === 0) return buf;
      if (!inApc && escState === 0 && !inPlaceholder && matchLen === 0 && !buf.includes(0x1b) && !buf.includes(0xf4)) {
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
    },
    flush() {
      outBuf = Buffer.allocUnsafe(16);
      outLen = 0;
      if (escState === 1) emitByte(0x1b);
      else if (escState === 2) { emitByte(0x1b); emitByte(0x5f); }
      escState = 0;
      if (inApc) {
        inApc = false;
        apcEsc = false;
        apcBytes = 0;
        if (apcBuf) apcBuf = [];
        droppedUnterminated += 1;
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
    },
    reset() {
      escState = 0;
      inApc = false;
      apcEsc = false;
      apcBytes = 0;
      if (apcBuf) apcBuf = [];
      matchLen = 0;
      inPlaceholder = false;
      cpBuf = [];
      cpNeed = 0;
    },
    stats() {
      return { inBytes, outBytes, apcStripped, placeholdersBlanked, droppedUnterminated };
    },
  };
}
