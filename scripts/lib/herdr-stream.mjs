// SSE de un terminal de Herdr (cualquier backend): lee la vista a >= 1 s y emite fotogramas con la misma forma que tmux.
// Recibe `has` (¿sigue en la lista?) y `view` (lectura) ya resueltos por el backend; no sabe nada de hc ni de herdr.

export const HERDR_STREAM_MIN_TICK_MS = 1000;
/** Tras tecla/texto: primera lectura pronto para que el TUI alcance a repintar. */
export const HERDR_STREAM_NUDGE_DELAY_MS = 60;
/** Segunda lectura: muchos TUIs repintan en dos pasos. */
export const HERDR_STREAM_NUDGE_FOLLOWUP_MS = 250;
/** Piso entre lecturas por nudge: evita que una tecla held dispare un bucle. */
export const HERDR_STREAM_NUDGE_MIN_GAP_MS = 120;
const STREAM_MISS_LIMIT = 2;

/** Un fotograma: misma forma que el SSE de tmux (cadena completa primero; con fmt=lines luego diffs). */
export function streamFrame(last, text, lineDiffs, tuiWheel = false) {
  const lines = text.split("\n");
  let from = 0;
  while (last !== null && from < last.length && from < lines.length && last[from] === lines[from]) from++;
  if (last !== null && from === last.length && from === lines.length) return { same: true, lines };
  const payload = last === null || !lineDiffs
    ? JSON.stringify(text)
    : JSON.stringify({ from, lines: lines.slice(from), alt: false, mouse_sgr: false, tui_wheel: tuiWheel === true });
  return { same: false, lines, payload };
}

/**
 * Registro de streams activos por id de terminal: `wrap` al abrir SSE, `nudge` tras keys/send exitosos.
 * Una instancia por backend de panes (hc y h9 no comparten mapa).
 */
export function createHerdrStreamRegistry() {
  /** @type {Map<string, Set<{ nudge: () => void, stop: () => void }>>} */
  const byId = new Map();
  /** `makeStream(onClose)` construye el SSE; onClose se llama al cerrar (stop o gone) para no dejar entradas huérfanas. */
  const wrap = (id, makeStream) => {
    let set = byId.get(id);
    if (!set) {
      set = new Set();
      byId.set(id, set);
    }
    let entry;
    const detach = () => {
      set.delete(entry);
      if (set.size === 0) byId.delete(id);
    };
    const stream = makeStream(detach);
    entry = { nudge: stream.nudge, stop: stream.stop };
    set.add(entry);
    return {
      nudge: stream.nudge,
      stop: () => {
        stream.stop();
      },
    };
  };
  const nudge = (id) => {
    for (const e of byId.get(id) || []) e.nudge();
  };
  const count = (id) => byId.get(id)?.size ?? 0;
  return { wrap, nudge, count };
}

/** `gone` si el terminal desaparece de la lista o la lectura falla dos veces seguidas. */
export function startHerdrStream({ id, tickMs, lineDiffs, write, end, has, view, onClose = null, minTickMs = HERDR_STREAM_MIN_TICK_MS }) {
  const interval = Math.max(minTickMs, tickMs || 0);
  let last = null;
  let closed = false;
  let sentWheel = null; // último `tui_wheel` avisado; null = aún no se envió el evento `alt`
  let misses = 0;
  let readFails = 0;
  let idleTimer = null;
  let nudgeDelayTimer = null;
  let nudgeFollowupTimer = null;
  let followupArmed = false;
  let reading = false;
  let rereadWhenDone = false;
  let lastNudgeReadAt = 0;

  const clearNudgeTimers = () => {
    if (nudgeDelayTimer) clearTimeout(nudgeDelayTimer);
    nudgeDelayTimer = null;
    if (nudgeFollowupTimer) clearTimeout(nudgeFollowupTimer);
    nudgeFollowupTimer = null;
    followupArmed = false;
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    clearNudgeTimers();
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    onClose?.();
  };

  const scheduleIdle = () => {
    if (closed || reading) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      runRead({ idle: true });
    }, interval);
  };

  const gone = () => {
    write("event: gone\ndata: {}\n\n");
    stop();
    end();
  };

  const emitFrame = async (r) => {
    const tuiWheel = r.tuiWheel === true;
    const frame = streamFrame(last, r.text, lineDiffs, tuiWheel);
    if (sentWheel !== tuiWheel) {
      sentWheel = tuiWheel;
      write(`event: alt\ndata: ${JSON.stringify({ alt: false, mouse_sgr: false, tui_wheel: tuiWheel })}\n\n`);
    }
    if (!frame.same) {
      write(`data: ${frame.payload}\n\n`);
      last = frame.lines;
    }
  };

  const runRead = async ({ idle = false, nudged = false } = {}) => {
    if (closed) return;
    if (reading) {
      if (nudged) rereadWhenDone = true;
      return;
    }
    if (nudged) {
      const gap = Date.now() - lastNudgeReadAt;
      if (lastNudgeReadAt > 0 && gap < HERDR_STREAM_NUDGE_MIN_GAP_MS) {
        const wait = HERDR_STREAM_NUDGE_MIN_GAP_MS - gap;
        if (nudgeDelayTimer) clearTimeout(nudgeDelayTimer);
        nudgeDelayTimer = setTimeout(() => {
          nudgeDelayTimer = null;
          runRead({ nudged: true });
        }, wait);
        return;
      }
      lastNudgeReadAt = Date.now();
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    reading = true;
    try {
      if (!(await has(id))) {
        if (closed) return;
        if (++misses >= STREAM_MISS_LIMIT) return gone();
        return;
      }
      misses = 0;
      const r = await view(id);
      if (closed) return;
      if (!r.ok) {
        if (++readFails >= STREAM_MISS_LIMIT) return gone();
        return;
      }
      readFails = 0;
      await emitFrame(r);
    } catch {
      if (closed) return;
      if (++readFails >= STREAM_MISS_LIMIT) return gone();
    } finally {
      reading = false;
      if (closed) return;
      if (rereadWhenDone) {
        rereadWhenDone = false;
        runRead({ nudged: true });
      } else {
        scheduleIdle();
      }
    }
  };

  const armFollowup = () => {
    if (followupArmed || closed) return;
    followupArmed = true;
    nudgeFollowupTimer = setTimeout(() => {
      nudgeFollowupTimer = null;
      followupArmed = false;
      runRead({ nudged: true });
    }, HERDR_STREAM_NUDGE_FOLLOWUP_MS);
  };

  const nudge = () => {
    if (closed) return;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (reading) {
      rereadWhenDone = true;
      armFollowup();
      return;
    }
    if (!nudgeDelayTimer) {
      nudgeDelayTimer = setTimeout(() => {
        nudgeDelayTimer = null;
        runRead({ nudged: true });
      }, HERDR_STREAM_NUDGE_DELAY_MS);
    }
    armFollowup();
  };

  runRead({ idle: true });
  return { stop, nudge };
}