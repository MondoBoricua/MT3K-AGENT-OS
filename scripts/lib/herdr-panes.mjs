// Terminales de Herdr (hc) como panes del panel. Solo lectura de la lista, leer pantalla, texto y teclas.
// Nunca toca el ledger, tombstones, notificaciones ni tmux: server.mjs solo llama a estas funciones.
import { PANEL_LABEL_KEY, addressOf, createHerdr as realCreateHerdr, findHc as realFindHc, isHerdrId } from "./herdr.mjs";
import { createHerdrConn as realCreateConn } from "./herdr-conn.mjs";
import { refineAgent } from "./herdr-agent.mjs";
import { paintToAnsiLines } from "./herdr-paint.mjs";
import { runWait } from "./wait-loop.mjs";
import { createHerdrStreamRegistry, startHerdrStream } from "./herdr-stream.mjs";

export { streamFrame, HERDR_STREAM_MIN_TICK_MS } from "./herdr-stream.mjs";

export const HERDR_UNAVAILABLE = "no disponible para sesiones de Herdr";
export const HERDR_BLOCKED = "bloqueado: requiere a la persona";
export const HERDR_LIST_TTL_MS = 2000;
const HERDR_FORCE_MIN_MS = 500;
const MAX_REPOLLS = 3; // repeticiones de la consulta cuando llegan invalidate() mientras corre
const HC_LOOKUP_MS = 30000;
const READ_HISTORY_LINES = 1000;
const TAIL_LINES = 12;
const DETAILS_TTL_MS = 30000; // carpeta actual: refresco máximo cada 30 s por terminal
const DETAILS_MAX_PER_POLL = 5; // `hc get` por ciclo de lista
const SIZE_MAX_AGE_MS = 5000; // el tamaño del snapshot nunca es más viejo que esto
const COLOR_FAIL_LIMIT = 3;
const PAINT_SLOW_MS = 150; // una conversión más lenta cuenta como fallo (bloquearía el servidor)
const COLOR_BACKOFF_MS = 60000;
const HEADLESS = { cols: 200, rows: 120 }; // tamaño al que un attach observer sin espectador mueve el terminal
const NO_VIEWER_PAUSE_MS = 10 * 60 * 1000;
// Una lectura en color fallida suelta (pintado lento, backoff corto) no debe hacer parpadear la rueda del visor.
const WHEEL_STATE_TTL_MS = 15000;

const CLIENT_ERRORS = new Set(["texto inválido", "texto vacío", "texto demasiado largo", "teclas inválidas", "terminal inválido"]);
/** Respuesta HTTP de un fallo de send/keys de Herdr (compartida por todos los backends). */
export const herdrFailure = (r) => {
  if (r.err === HERDR_BLOCKED) return { status: 409, body: { ok: false, err: HERDR_BLOCKED } };
  // un 4xx explícito del backend manda (p. ej. "tecla no permitida" de herdr 0.9)
  const explicit = Number.isInteger(r.status) && r.status >= 400 && r.status < 500 ? r.status : null;
  return { status: explicit ?? (CLIENT_ERRORS.has(r.err) ? 400 : 500), body: { ok: false, err: r.err } };
};

/** Cuerpo 400 uniforme de los endpoints que Herdr no soporta. */
export const herdrUnavailableBody = () => ({ ok: false, err: HERDR_UNAVAILABLE });

const MOUSE_MODES = new Set(["1000", "1002", "1003"]);
/**
 * ¿El programa del terminal tiene activado el reporte de ratón? Se lee del repintado de Herdr, que repone los modos
 * DEC del terminal (`CSI ? … h|l`, en orden). Con ratón activo la rueda es del programa (Grok mueve su conversación),
 * no del historial del terminal.
 */
export function mouseReportingOf(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString("latin1") : String(bytes ?? "");
  const on = new Set();
  for (const m of text.matchAll(/\x1b\[\?([0-9;]{1,64})([hl])/g)) {
    for (const mode of m[1].split(";")) {
      if (!MOUSE_MODES.has(mode)) continue;
      if (m[2] === "h") on.add(mode); else on.delete(mode);
    }
  }
  return on.size > 0;
}

/** Teclas del panel (lib/keys.mjs) → argumentos de `hc keys`; null = no soportada. */
const KEY_TABLE = {
  Up: ["up"], Down: ["down"], Left: ["left"], Right: ["right"],
  Enter: ["enter"], Escape: ["esc"], Tab: ["tab"], ShiftTab: ["shift+tab"],
  Space: ["space"], BSpace: ["backspace"],
  PageUp: ["pageup"], PageDown: ["pagedown"], Home: ["home"], End: ["end"],
  SendNow: ["ctrl+x", "ctrl+s"],
};
export function herdrKeyArgs(name) {
  if (typeof name !== "string" || !Object.hasOwn(KEY_TABLE, name)) return null;
  return [...KEY_TABLE[name]];
}

/** SOLO ids de hc (`hc:tN`). Para rechazar bodies de /api/restore usar `containsHerdrId` de herdr-multi.mjs (cubre también `h9:`). */
export function containsHcId(value, depth = 0) {
  if (typeof value === "string") return isHerdrId(value);
  if (depth > 4 || value === null || typeof value !== "object") return false;
  return Object.values(value).some((v) => containsHcId(v, depth + 1));
}

/**
 * ¿Hay un terminal de Herdr vivo de este agente en esta carpeta? (ocupación para decidir si reanudar una conversación).
 * `normalize` lleva ambas carpetas a la misma forma (realpath + tilde); una carpeta ilegible no cuenta como ocupada.
 */
export function herdrOccupies(rows, agentId, normalizedCwd, normalize) {
  return rows.some((r) => {
    if (r.agent !== agentId || !r.cwd) return false;
    try { return normalize(r.cwd) === normalizedCwd; } catch { return false; }
  });
}

/** Fila normalizada de `list()` → pane del panel. Los panes tmux no llevan `backend` (ausencia = tmux). */
export function toPane(row, tildify = (p) => p) {
  const status = row.status ?? "idle";
  return {
    paneId: row.id,
    label: row.where || row.name || row.address,
    window: row.address,
    cwd: tildify(row.cwd || ""),
    backend: "herdr",
    ...(row.title ? { title: row.title } : {}),
    ...(row.statusMs !== undefined ? { activeMs: row.statusMs } : {}),
    ...(Number.isInteger(row.turn) && row.turn >= 0 ? { turn: row.turn } : {}), // contador de turnos de hc: el panel detecta turnos cortos entre dos polls
  // delegación: mismo criterio que parseHcLs (ADDRESS_RE); si no cuadra, no se expone al panel
    ...(typeof row.parent === "string" && /^t[0-9a-z]{1,8}$/.test(row.parent)
      ? { parentPaneId: `hc:${row.parent}` }
      : {}),
    ...(row.killable ? { killable: true } : {}), // solo los terminales que abrió el panel (etiqueta mt3k.panel=1)
    status,
    waiting: status === "blocked",
    statusRule: "herdr",
    statusSource: "herdr",
  };
}

/** Copia de `agentRows` con los terminales de Herdr añadidos; nunca muta las filas de entrada. */
export function mergeHerdrPanes(agentRows, terminals, tildify) {
  if (!terminals.length) return agentRows;
  const known = new Set(agentRows.map((r) => r.id));
  const byAgent = new Map();
  for (const t of terminals) {
    const target = known.has(t.agent) ? t.agent : "shell";
    if (!known.has(target)) continue;
    byAgent.set(target, [...(byAgent.get(target) || []), toPane(t, tildify)]);
  }
  return agentRows.map((row) => {
    const extra = byAgent.get(row.id);
    if (!extra) return row;
    const panes = [...(row.panes || []), ...extra];
    return { ...row, panes, running: true, waiting: panes.some((p) => p.waiting) };
  });
}

export function createHerdrPanes({
  enabled = true,
  tildify = (p) => p,
  findHc = realFindHc,
  createHerdr = realCreateHerdr,
  now = Date.now,
  ttlMs = HERDR_LIST_TTL_MS,
  color = true,
  createConn = (hcPath, opts) => realCreateConn({ hcPath, ...opts }),
  paint = paintToAnsiLines,
  perfNow = () => performance.now(),
  log = (m) => console.warn(m),
  agentMatchers = [], // [{ id, proc }] o función que lo devuelve (se lee en cada get): los inyecta server.mjs
} = {}) {
  let conn = null;
  const matchersNow = () => (typeof agentMatchers === "function" ? agentMatchers() : agentMatchers);
  // argv del `hc get` → agente (solo se aplica si `hc ls` dice shell); se recalcula en CADA get correcto
  const argvAgentOf = (g) => refineAgent("shell", g.argv, g.fgArgv, matchersNow());
  const details = new Map(); // address → { at, where, status, cwd, cols, rows, labels, argvAgent, title, statusMs }
  const colorState = new Map(); // address → { fails, until }
  const wheelState = new Map(); // address → { on, at }: ¿ratón activo en el último snapshot en color?
  const resizeGuard = new Map(); // address → { verified, pausedUntil }
  let herdr = null;
  let hcPath = null;
  let hcCheckedAt = -Infinity;
  let cache = { at: -Infinity, rows: [] };
  let loop = null; // el ÚNICO ciclo de consulta en curso (una sola `hc ls` a la vez); lo comparten todos los refresh()
  let generation = 0; // sube con cada invalidate(): una consulta de una generación anterior no escribe nada compartido
  const streamRegistry = createHerdrStreamRegistry(); // SSE activos por id → nudge tras keys/send

  // Con MT3K_HERDR=0 ni se busca hc. Con hc ausente tampoco hay trabajo (se reintenta cada 30 s).
  function client() {
    if (!enabled) return null;
    const t = now();
    if (t - hcCheckedAt >= HC_LOOKUP_MS) {
      hcCheckedAt = t;
      const found = findHc();
      if (found !== hcPath) {
        hcPath = found;
        herdr = found ? createHerdr({ hcPath: found }) : null;
        cache = { at: -Infinity, rows: [] };
        dropState();
        details.clear();
      }
    }
    return herdr;
  }

  // `hc ls` solo trae la carpeta de LANZAMIENTO; la actual está en `hc get` (foreground.cwd). Se consulta
  // solo si cambió `where`/estado o pasaron 30 s, máx. 5 por ciclo; sin dato se queda la de lanzamiento.
  // `gen`: una consulta de una generación anterior (hubo invalidate()) no escribe NADA compartido en `details`.
  async function enrich(h, rows, gen = generation) {
    if (typeof h.get !== "function") return rows;
    const alive = new Set(rows.map((r) => r.address));
    const current = gen === generation; // lista de una generación anterior: no poda ni cuenta ausencias
    if (current) {
      for (const k of details.keys()) if (!alive.has(k)) details.delete(k);
      for (const k of colorState.keys()) if (!alive.has(k)) colorState.delete(k);
      for (const k of wheelState.keys()) if (!alive.has(k)) wheelState.delete(k);
    }
    if (current && rows.length > 0) { // solo listas con datos: una lista vacía por core caído no cuenta como ausencia
      for (const [k, g] of resizeGuard) {
        if (g.pausedUntil && g.pausedUntil <= now()) resizeGuard.delete(k);
        else if (alive.has(k)) g.misses = 0;
        else if ((g.misses = (g.misses || 0) + 1) >= 2) resizeGuard.delete(k);
      }
    }
    const t = now();
    const changed = rows.filter((r) => { const d = details.get(r.address); return !d || d.where !== r.where || d.status !== r.status; });
    const stale = rows.filter((r) => { const d = details.get(r.address); return d && !changed.includes(r) && t - d.at >= DETAILS_TTL_MS; });
    const local = new Map(); // lo leído por esta consulta; solo pasa a `details` si la generación sigue vigente
    await Promise.all([...changed, ...stale].slice(0, DETAILS_MAX_PER_POLL).map(async (r) => {
      const g = await h.get(r.id).catch(() => ({ ok: false }));
      const prev = details.get(r.address);
      const base = { at: now(), where: r.where, status: r.status };
      local.set(r.address, g.ok ? { ...base, cwd: g.cwd, cols: g.cols, rows: g.rows, labels: g.labels || {}, argvAgent: argvAgentOf(g), title: g.title, statusMs: g.statusMs } : { ...(prev || { cwd: null, cols: null, rows: null }), ...base, argvAgent: "shell" }); // get fallido: no conserva una atribución vieja
    }));
    if (gen === generation) for (const [k, v] of local) details.set(k, v);
    return rows.map((r) => {
      const d = local.get(r.address) ?? details.get(r.address);
      const killable = d?.labels?.[PANEL_LABEL_KEY] === "1";
      // `hc ls` manda: solo un terminal que reporta shell puede pasar a otro agente según su argv (nunca se degrada uno real)
      const agent = r.agent === "shell" && d?.argvAgent && d.argvAgent !== "shell" ? d.argvAgent : null;
      if (!d?.cwd && !killable && !agent && !d?.title && d?.statusMs === undefined) return r;
      return { ...r, ...(d.cwd ? { cwd: d.cwd } : {}), ...(killable ? { killable: true } : {}), ...(agent ? { agent } : {}), ...(d.title ? { title: d.title } : {}), ...(d.statusMs !== undefined ? { statusMs: d.statusMs } : {}) };
    });
  }

  // Core muerto o cambiado: se cierra el único `hc connect` y se olvida todo el estado derivado del core.
  function dropState() {
    conn?.close();
    conn = null;
    colorState.clear();
    wheelState.clear();
    // resizeGuard se conserva: una sonda fallida suelta no debe reiniciar la pausa de 10 min
  }

  // Una consulta: lee la lista y la enriquece. Cada escritura compartida (caché, `details`, estado del core) se hace
  // solo si no hubo invalidate() desde que empezó; la comprobación se repite después de cada espera.
  async function pollOnce(h, gen) {
    let rows = [];
    try { rows = await enrich(h, await h.list(), gen); } catch { rows = []; }
    if (gen === generation && rows.length === 0 && (conn || details.size) && typeof h.coreAlive === "function") {
      const alive = await h.coreAlive().catch(() => true); // sonda fallida = no se sabe: no se tira el estado
      if (!alive && gen === generation) {
        dropState();
        details.clear();
      }
    }
    if (gen === generation) cache = { at: now(), rows };
    return rows;
  }

  // Ciclo único: consulta y, si hubo invalidate() mientras corría, vuelve a consultar (hasta MAX_REPOLLS veces) para
  // entregar una lista posterior al invalidate. Nunca hay dos `hc ls` a la vez ni consultas encoladas.
  function startLoop(h) {
    const token = {};
    const p = (async () => {
      let rows = [];
      let settled = false;
      try {
        for (let i = 0; i <= MAX_REPOLLS && !settled; i++) {
          const gen = generation;
          rows = await pollOnce(h, gen);
          settled = gen === generation;
        }
        // Tope agotado (invalidate() en cada intento): se devuelven las últimas filas pero NO se guardan; la caché
        // queda vacía y el siguiente refresh() consulta de nuevo (una muestra anterior a un invalidate no decide nada).
        return rows;
      } finally {
        // Se suelta el ciclo en el MISMO turno que la última comprobación de generación (sin `await` en medio): un
        // invalidate() posterior nunca se une a un ciclo que ya no va a repetir la consulta.
        if (loop?.token === token) loop = null;
      }
    })();
    loop = { token, p };
    return p;
  }

  /** Lista cacheada ≤ ttlMs (500 ms si se fuerza). Máximo una consulta en curso, compartida por todos los llamadores. */
  async function refresh(force = false) {
    const h = client();
    if (!h) return [];
    if (now() - cache.at < (force ? HERDR_FORCE_MIN_MS : ttlMs)) return cache.rows;
    return loop ? loop.p : startLoop(h);
  }

  /** Olvida la lista cacheada (y las cachés del adaptador): tras crear o cerrar un terminal se lee de nuevo. */
  function invalidate() {
    generation++;
    cache = { at: -Infinity, rows: [] };
    herdr?.invalidate?.();
  }

  const find = (id) => cache.rows.find((r) => r.id === id) || null;
  const has = async (id, force = false) => {
    await refresh(force);
    return find(id) !== null;
  };

  async function read(id, lines = READ_HISTORY_LINES) {
    const h = client();
    if (!h) return { ok: false, err: "hc no disponible" };
    return h.read(id, { lines });
  }

  // Tamaño ACTUAL del terminal (≤ 5 s de antigüedad); sin él no se pide snapshot (nunca se adivina un tamaño).
  async function currentSize(h, id, address, fresh = false) {
    let d = details.get(address);
    if (fresh || !d || d.cols === null || now() - d.at > SIZE_MAX_AGE_MS) {
      const gen = generation; // un get de una generación anterior (hubo invalidate()) no escribe `details`
      const g = typeof h.get === "function" ? await h.get(id).catch(() => ({ ok: false })) : { ok: false };
      if (!g.ok) {
        if (gen === generation && d?.argvAgent && d.argvAgent !== "shell") details.set(address, { ...d, argvAgent: "shell" });
        return null;
      }
      d = { ...(d || { where: null, status: null }), at: now(), cwd: g.cwd, cols: g.cols, rows: g.rows, argvAgent: argvAgentOf(g), title: g.title, statusMs: g.statusMs };
      if (gen === generation) details.set(address, d);
    }
    return d.cols && d.rows ? { cols: d.cols, rows: d.rows } : null;
  }

  async function colored(h, id, address, visibleOnly = false) {
    if (typeof h.coreAlive === "function" && !(await h.coreAlive())) { dropState(); return null; }
    const st = colorState.get(address) || { fails: 0, until: 0 };
    if (now() < st.until) return null;
    let guard = resizeGuard.get(address);
    if (guard && guard.pausedUntil > now()) {
      // Pausado por "sin visor". Si el terminal ya NO está en el tamaño headless es que un visor lo acomodó (la app
      // abrió su pestaña después de nuestro attach): se levanta la pausa. `currentSize` cachea el `hc get` 5 s.
      // Como mucho UNA comprobación cada 5 s por terminal, también si `hc get` falla o llegan vistas a la vez
      // (la marca se pone antes de esperar).
      if (now() - (guard.checkedAt ?? -Infinity) < SIZE_MAX_AGE_MS) return null;
      guard.checkedAt = now();
      const sz = await currentSize(h, id, address);
      if (!sz || (sz.cols === HEADLESS.cols && sz.rows === HEADLESS.rows)) return null; // sigue sin visor: texto plano
      if (resizeGuard.get(address) !== guard) return null; // otra vista ya resolvió la pausa mientras se esperaba
      guard = null;
      resizeGuard.delete(address);
    }
    if (guard && guard.pausedUntil) { guard = null; resizeGuard.delete(address); }
    // S0: tamaño leído con `hc get` ANTES del primer snapshot de este terminal
    const size = await currentSize(h, id, address, !guard);
    if (!size) return null;
    // fuera de 20..500 x 5..300 el snapshot se pediría con otro tamaño (y movería/ensuciaría la comparación): texto plano
    if (size.cols < 20 || size.cols > 500 || size.rows < 5 || size.rows > 300) return null;
    const headless = size.cols === HEADLESS.cols && size.rows === HEADLESS.rows; // el attach no cambia nada
    conn ||= createConn(hcPath, { canSpawn: () => h.coreAlive() });
    let text = null;
    let resized = false;
    let after = null; // tamaño visto DESPUÉS del attach, cuando difiere del pedido
    try {
      // OJO: un attach observer SIN espectador humano mueve el terminal al tamaño headless (200x120) pase lo
      // que pase (spike PROTOCOL.md §6; SIGWINCH al programa, persiste tras el detach) e `hc get` no dice si hay
      // visor. Por eso: solo se pide el tamaño ACTUAL, se compara con el tamaño autoritativo de la respuesta del
      // attach (y con un `hc get` tras el primer snapshot) y, si cambió, se pausa la vista en color de ese
      // terminal 10 min. Peor caso aceptado: un resize por terminal sin visor cada 10 min; `MT3K_HERDR_COLOR=0`
      // lo evita por completo.
      const snap = await conn.snapshot(address, { cols: size.cols, rows: size.rows, history: visibleOnly ? 0 : READ_HISTORY_LINES });
      if (snap.ok) {
        if (!headless && (snap.cols !== size.cols || snap.rows !== size.rows)) { resized = true; after = { cols: snap.cols, rows: snap.rows }; }
        if (!headless && !resized && !guard?.verified) {
          const g = await h.get(id).catch(() => ({ ok: false }));
          if (g.ok && (g.cols !== size.cols || g.rows !== size.rows)) { resized = true; after = { cols: g.cols, rows: g.rows }; }
        }
        const t0 = perfNow();
        const p = paint(snap.bytes, { cols: snap.cols, rows: snap.rows, preserveCursorPadding: visibleOnly });
        if (p.complete && p.lines.length > 0 && perfNow() - t0 <= PAINT_SLOW_MS) {
          text = (visibleOnly ? p.lines.slice(-snap.rows) : p.lines).join("\n");
          wheelState.set(address, { on: mouseReportingOf(snap.bytes), at: now() });
        }
      }
    } catch { text = null; }
    // Solo cuenta como "sin visor" si el terminal acabó en el tamaño headless: eso es lo que hace NUESTRO attach.
    // Un cambio a cualquier otro tamaño lo hizo un visor (p. ej. la app acomodando una pestaña recién creada):
    // no se pausa; se olvida el tamaño leído y la siguiente vista vuelve a medir y a verificar.
    const wentHeadless = resized && after?.cols === HEADLESS.cols && after?.rows === HEADLESS.rows;
    if (wentHeadless) {
      resizeGuard.set(address, { verified: true, pausedUntil: now() + NO_VIEWER_PAUSE_MS });
      details.delete(address);
      log(`[mt3k] herdr: ${address} sin visor; vista en texto plano`);
    } else if (resized) {
      resizeGuard.delete(address);
      details.delete(address);
    } else if (!guard) resizeGuard.set(address, { verified: true, pausedUntil: 0 });
    if (text !== null) colorState.set(address, { fails: 0, until: 0 });
    else {
      const fails = st.fails + 1;
      colorState.set(address, fails >= COLOR_FAIL_LIMIT ? { fails: 0, until: now() + COLOR_BACKOFF_MS } : { fails, until: 0 });
    }
    return text;
  }

  /** Vista del terminal para /api/pane y SSE: SGR vía snapshot; texto plano de `hc read` si falla o está apagado. */
  async function view(id, { visibleOnly = false } = {}) {
    const h = client();
    if (!h) return { ok: false, err: "hc no disponible" };
    const address = addressOf(id);
    if (color && address) {
      const text = await colored(h, id, address, visibleOnly);
      if (text !== null) return { ok: true, text, colored: true, tuiWheel: wheelState.get(address)?.on === true };
    }
    // texto plano: no hay modos que leer. Se conserva el último valor medido unos segundos; después la rueda
    // vuelve al historial del visor.
    const known = address ? wheelState.get(address) : null;
    const recent = !!known && now() - known.at <= WHEEL_STATE_TTL_MS;
    if (known && !recent) wheelState.delete(address);
    const plain = await read(id, visibleOnly ? 0 : READ_HISTORY_LINES);
    return plain.ok && recent && known.on ? { ...plain, tuiWheel: true } : plain;
  }

  async function tailOf(id) {
    const r = await read(id, 0); // solo la pantalla: basta para las últimas 12 líneas
    if (!r.ok) return [];
    return r.text.trimEnd().split(/\r?\n/).filter((l) => l.trim().length > 0).slice(-TAIL_LINES);
  }

  return {
    enabled,
    refresh,
    invalidate,
    /** Lista ya cacheada, sin consultar hc (para decisiones que nunca deben tocar el core). */
    cachedRows: () => cache.rows,
    /** Adaptador hc (o null con MT3K_HERDR=0 / sin hc): lo usa el lanzador de lib/herdr-launch.mjs. */
    hc: client,
    has,
    read,
    view,
    /** Cierra el único `hc connect` (rutas de apagado del servidor). */
    close() { conn?.close(); conn = null; },
    connStats() { return conn ? conn.stats() : null; },
    tailOf,
    failure: herdrFailure,
    /** Terminales vivos de Herdr para añadir a /api/agents. */
    async applyTo(agentRows) {
      const terminals = await refresh();
      return mergeHerdrPanes(agentRows, terminals, tildify);
    },
    async send(id, text) {
      const h = client();
      const r = h ? await h.send(id, text) : { ok: false, err: "hc no disponible" };
      if (r.ok) streamRegistry.nudge(id);
      return r;
    },
    async keys(id, panelKey) {
      const args = herdrKeyArgs(panelKey);
      if (!args) return { ok: false, err: "tecla no permitida", status: 400 };
      const h = client();
      const r = h ? await h.keys(id, args) : { ok: false, err: "hc no disponible" };
      if (r.ok) streamRegistry.nudge(id);
      return r;
    },
    async explain(id) {
      const row = find(id);
      if (!row) return null;
      return {
        ok: true,
        paneId: id,
        agent: row.agent,
        source: "herdr",
        state: row.status ?? "idle",
        ruleId: "herdr",
        region: null,
        matched: null,
        title: row.where || row.name || row.address,
        tail: await tailOf(id),
      };
    },
    /** Espera por estado con la lista cacheada de Herdr (runWait compartido con tmux). */
    async wait({ id, until, timeoutSec, baseline = null, sawWorkingBefore = false, isPromptWait = false, sentAt = null, onAbort }) {
      await refresh(true); // la primera evaluación no debe leer una lista vieja
      return runWait({
        cond: until,
        timeoutMs: timeoutSec * 1000,
        baseline,
        sawWorkingBefore,
        isPromptWait,
        sentAt,
        refresh: () => refresh(true),
        // la detección propia de Herdr hace el papel de manifest en la compuerta de prompt-wait
        readStatus: () => {
          const row = find(id);
          return row ? { status: row.status ?? "idle", statusRule: "herdr", source: "manifest", sampledAt: cache.at } : null;
        },
        isAlive: () => find(id) !== null,
        onAbort,
        now,
      });
    },
      /** SSE: lee a ≥ 1 s; `gone` si el terminal desaparece de la lista o la lectura falla dos veces. */
    startStream: (opts) => streamRegistry.wrap(opts.id, (onClose) => startHerdrStream({ has, view, onClose, ...opts })),
  };
}
