// Cliente multiplexado de `terminal.attach` sobre una única conexión enmarcada al herdr-core local.
// POSIX: conecta directo al socket Unix del core (sin procesos hijos ni autoarranque de core).
// Windows: fallback a `hc connect` hijo con guarda `locateCore`.
// Nunca envía FOCUS ni FACTS; RESIZE solo se envía si el visor interactivo abrió explícitamente con `fit:true`.
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { connect as netConnect } from "node:net";
import { addressOf, coreSocketCandidates, isHerdrId, locateHcCore, probeUnixSocket } from "./herdr.mjs";
import { KITTY_FILTER_MODE, createKittyFilter } from "./kitty-filter.mjs";

export const FRAME_HEADER_BYTES = 9;
export const FRAME_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB (PROTOCOL.md)
export const CONTROL_FRAME_MAX_BYTES = 1 * 1024 * 1024; // 1 MiB en canal 0 / hello
export const FRAME_KIND = Object.freeze({
  DATA: 0,
  CREDIT: 1,
  CLOSE: 2,
  RESIZE: 3,
  FOCUS: 4,
  FACTS: 5,
  AUTOMATIC_INPUT: 6,
  SIZE_CONTROL: 7,
});

export const ATTACH_HISTORY_LINES = 5000;
export const LIVE_MAX_VIEWERS = 12;
export const LIVE_MAX_SSE_BACKLOG_BYTES = 2 * 1024 * 1024; // 2 MiB por visor lento → drop
export const LIVE_COALESCE_MS = 4; // junta frames DATA cercanos en un solo evento SSE
export const LIVE_MAX_EVENT_BYTES = 64 * 1024; // bytes crudos máx. por evento SSE `data`
export const LIVE_INPUT_MAX_BYTES = 64 * 1024; // cuerpo máx. de POST /api/pane-live-input
export const LIVE_INPUT_RATE_WINDOW_MS = 1000;
export const LIVE_INPUT_RATE_MAX_REQUESTS = 120;
export const LIVE_INPUT_RATE_MAX_BYTES = 256 * 1024;
export const LIVE_WRITE_BACKLOG_MAX_BYTES = 2 * 1024 * 1024;
export const LIVE_RPC_TIMEOUT_MS = 5000;
export const LIVE_HELLO_TIMEOUT_MS = 3000;
export const LIVE_IDLE_MS = 30_000;
export const LIVE_BACKOFF_INITIAL_MS = 1000;
export const LIVE_BACKOFF_MAX_MS = 30_000;
export const LIVE_KEEPALIVE_MS = 25_000;
export const LIVE_GRID_MIN = 1;
export const LIVE_GRID_MAX = 65535;
export const LIVE_FIT_MIN_COLS = 20;
export const LIVE_FIT_MAX_COLS = 300;
export const LIVE_FIT_MIN_ROWS = 8;
export const LIVE_FIT_MAX_ROWS = 200;
export const LIVE_HEADLESS_COLS = 200;
export const LIVE_HEADLESS_ROWS = 120;
export const LIVE_AUTO_FIT_GRANT_TTL_MS = 60_000;
export const LIVE_AUTO_FIT_GRANTS_MAX = 256;
export const LIVE_AUTO_FIT_TOKEN_BYTES = 16;
export const LIVE_RESIZE_MIN_INTERVAL_MS = 150;
export const LIVE_RESIZE_MAX_BODY_BYTES = 1024;
export const LIVE_FIT_RESTORE_TIMEOUT_MS = 500;
export const LIVE_FIT_RESTORE_POLL_MS = 25;
export const LIVE_FIT_RESTORE_GRACE_MS = 2000;
export const LIVE_FIT_STREAK_MAX_SIZES = 256;
export const LIVE_STDERR_MAX_BYTES = 4096;
export const LIVE_TIMED_OUT_ATTACH_MAX = 256;
export const LIVE_TIMED_OUT_ATTACH_TTL_MS = 60_000;
export const LIVE_CLOSING_CHANNELS_MAX = 256;
export const LIVE_CLOSE_REASON_MAX_CHARS = 64;
export const LIVE_CLOSE_SIGNAL_MAX_CHARS = 32;

const ADDRESS_RE = /^t[0-9]{1,6}[a-z]?$/;
const AUTO_FIT_TOKEN_RE = /^[a-f0-9]{32}$/;
const ALLOWED_RPC_METHODS = new Set(["hello", "terminal.get", "terminal.attach"]);
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TERMINAL_ENDED_REASONS = new Set([
  "exited",
  "killed",
  "server_stop",
  "host_shutdown",
  "holder_lost",
  "stopped_by_restart",
]);

const clamp = (v, lo, hi, fallback) =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.trunc(v))) : fallback;

const isValidDim = (n) => Number.isInteger(n) && n >= LIVE_GRID_MIN && n <= LIVE_GRID_MAX;

export function isValidFitDims(cols, rows) {
  return (
    Number.isInteger(cols) &&
    Number.isInteger(rows) &&
    cols >= LIVE_FIT_MIN_COLS &&
    cols <= LIVE_FIT_MAX_COLS &&
    rows >= LIVE_FIT_MIN_ROWS &&
    rows <= LIVE_FIT_MAX_ROWS
  );
}

/** Tamaño "sin cabeza" de herdr-core cuando ningún visor interactivo controla la terminal. */
export function isHeadlessSize(cols, rows) {
  return cols === LIVE_HEADLESS_COLS && rows === LIVE_HEADLESS_ROWS;
}

/** Valida formato y longitud del token opaco de reconexión automática (`?fit=1&auto=<token>`). */
export function isValidAutoFitToken(token) {
  return typeof token === "string" && AUTO_FIT_TOKEN_RE.test(token);
}

export function encodeResizePayload(cols, rows) {
  if (!isValidFitDims(cols, rows)) {
    throw new Error("RESIZE dimensions out of range");
  }
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt16LE(cols, 0);
  buf.writeUInt16LE(rows, 2);
  return buf;
}

const sanitizeShortText = (s, maxLen) =>
  String(s)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim()
    .slice(0, maxLen);

/**
 * Acepta ÚNICAMENTE uno o más reportes de ratón concatenados y nada más:
 * - SGR: `ESC [ < Pb ; Px ; Py (M|m)` (Pb 0..255, Px 1..9999, Py 1..9999)
 * - X10: `ESC [ M` + 3 bytes en rango 0x20..0xff
 * Rechaza texto, teclas, controles, URXVT, secuencias truncadas o bytes sobrantes.
 */
export function isValidMouseInputBytes(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? "");
  if (buf.length === 0 || buf.length > LIVE_INPUT_MAX_BYTES) return false;
  let i = 0;
  while (i < buf.length) {
    if (i + 3 >= buf.length || buf[i] !== 0x1b || buf[i + 1] !== 0x5b) return false;
    const tag = buf[i + 2];
    if (tag === 0x4d) {
      // X10: ESC [ M + 3 bytes (0x20..0xff)
      if (i + 6 > buf.length) return false;
      const b1 = buf[i + 3];
      const b2 = buf[i + 4];
      const b3 = buf[i + 5];
      if (b1 < 0x20 || b2 < 0x20 || b3 < 0x20) return false;
      i += 6;
      continue;
    }
    if (tag === 0x3c) {
      // SGR: ESC [ < Pb ; Px ; Py (M|m)
      i += 3;
      const nums = [];
      for (let part = 0; part < 3; part++) {
        let val = 0;
        let digits = 0;
        while (i < buf.length && buf[i] >= 0x30 && buf[i] <= 0x39) {
          val = val * 10 + (buf[i] - 0x30);
          digits += 1;
          i += 1;
          if (digits > 4) return false;
        }
        if (digits === 0) return false;
        nums.push(val);
        if (part < 2) {
          if (i >= buf.length || buf[i] !== 0x3b) return false; // ';'
          i += 1;
        }
      }
      if (i >= buf.length || (buf[i] !== 0x4d && buf[i] !== 0x6d)) return false; // 'M' | 'm'
      i += 1;
      const [pb, px, py] = nums;
      if (pb > 255 || px < 1 || px > 9999 || py < 1 || py > 9999) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** Empaqueta un frame `[channel u32 LE][kind u8][len u32 LE][payload]`. */
export function encodeFrame(channel, kind, payload = Buffer.alloc(0)) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 0xffffffff) {
    throw new Error("invalid frame channel");
  }
  if (!Number.isInteger(kind) || kind < 0 || kind > 255) {
    throw new Error("invalid frame kind");
  }
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? "");
  if (body.length > FRAME_MAX_PAYLOAD_BYTES) {
    throw new Error("frame payload exceeds 16 MiB");
  }
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  out.writeUInt32LE(channel, 0);
  out[4] = kind;
  out.writeUInt32LE(body.length, 5);
  if (body.length > 0) body.copy(out, FRAME_HEADER_BYTES);
  return out;
}

export function encodeCredit(channel, byteCount) {
  if (!Number.isInteger(byteCount) || byteCount < 0 || byteCount > 0xffffffff) {
    throw new Error("invalid credit count");
  }
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32LE(byteCount, 0);
  return encodeFrame(channel, FRAME_KIND.CREDIT, buf);
}

export function encodeClose(channel) {
  return encodeFrame(channel, FRAME_KIND.CLOSE, Buffer.alloc(0));
}

/**
 * Única puerta de escritura hacia el core: prohíbe FOCUS (4), FACTS (5) y cualquier RPC
 * fuera de hello / terminal.get / terminal.attach. RESIZE (3) solo pasa con `interactive:true`
 * y `fit:true`, payload de 4 bytes y dimensiones dentro de rango.
 */
export function encodeAttachWrite(message, framed) {
  if (message.rpc) {
    const rpc = message.rpc;
    if (!ALLOWED_RPC_METHODS.has(rpc.method)) {
      throw new Error(`RPC not allowed: ${rpc.method}`);
    }
    if (rpc.method === "hello") {
      if (framed || rpc.params?.framed !== true) throw new Error("invalid hello");
    } else if (!framed) {
      throw new Error("RPC requires framed mode");
    }
    if (rpc.method === "terminal.attach" && !ADDRESS_RE.test(rpc.params?.terminal)) {
      throw new Error("invalid attach terminal");
    }
    if (rpc.method === "terminal.get" && !ADDRESS_RE.test(rpc.params?.terminal)) {
      throw new Error("invalid get terminal");
    }
    const payload = Buffer.from(JSON.stringify(rpc), "utf8");
    if (payload.length > CONTROL_FRAME_MAX_BYTES) {
      throw new Error("control RPC exceeds limit");
    }
    if (!framed) return Buffer.concat([payload, Buffer.from("\n")]);
    return encodeFrame(0, FRAME_KIND.DATA, payload);
  }

  const { channel, kind, payload = Buffer.alloc(0), interactive = false, fit = false } = message;
  if (typeof interactive !== "boolean" || typeof fit !== "boolean") {
    throw new Error("interactive and fit must be booleans");
  }
  if (!framed || !Number.isInteger(channel) || channel < 1 || channel > 0xffffffff) {
    throw new Error("invalid stream frame channel");
  }
  if (kind === FRAME_KIND.CREDIT) {
    if (!Buffer.isBuffer(payload) || payload.length !== 4) throw new Error("invalid CREDIT payload");
    return encodeFrame(channel, FRAME_KIND.CREDIT, payload);
  }
  if (kind === FRAME_KIND.CLOSE) {
    if (!Buffer.isBuffer(payload) || payload.length !== 0) throw new Error("invalid CLOSE payload");
    return encodeFrame(channel, FRAME_KIND.CLOSE, payload);
  }
  if (kind === FRAME_KIND.DATA) {
    if (interactive !== true) throw new Error("DATA not allowed on observe channel");
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (buf.length === 0 || buf.length > LIVE_INPUT_MAX_BYTES) throw new Error("invalid DATA input size");
    return encodeFrame(channel, FRAME_KIND.DATA, buf);
  }
  if (kind === FRAME_KIND.RESIZE) {
    if (interactive !== true || fit !== true) throw new Error("RESIZE not allowed without fit");
    if (!Buffer.isBuffer(payload) || payload.length !== 4) throw new Error("invalid RESIZE payload");
    const cols = payload.readUInt16LE(0);
    const rows = payload.readUInt16LE(2);
    if (!isValidFitDims(cols, rows)) throw new Error("RESIZE dimensions out of range");
    return encodeFrame(channel, FRAME_KIND.RESIZE, payload);
  }
  throw new Error(`stream frame kind not allowed: ${kind}`);
}

/**
 * Decodificador incremental de frames herdr-core (tolera cortes arbitrarios por byte
 * y exige el tope de payload al leer la cabecera de 9 bytes, sin acumular sin cota).
 */
export function createFrameDecoder({
  maxPayloadBytes = FRAME_MAX_PAYLOAD_BYTES,
  maxControlBytes = CONTROL_FRAME_MAX_BYTES,
} = {}) {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  let headerLen = 0;
  let channel = 0;
  let kind = 0;
  let payload = null;
  let payloadLen = 0;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const frames = [];
      let offset = 0;
      while (offset < buf.length) {
        if (!payload) {
          const take = Math.min(FRAME_HEADER_BYTES - headerLen, buf.length - offset);
          buf.copy(header, headerLen, offset, offset + take);
          offset += take;
          headerLen += take;
          if (headerLen < FRAME_HEADER_BYTES) break;
          channel = header.readUInt32LE(0);
          kind = header[4];
          const len = header.readUInt32LE(5);
          const limit = channel === 0 ? maxControlBytes : maxPayloadBytes;
          if (len > limit) {
            throw new Error(`frame payload ${len} exceeds limit ${limit}`);
          }
          if (len === 0) {
            frames.push({ channel, kind, payload: Buffer.alloc(0) });
            headerLen = 0;
            continue;
          }
          payload = Buffer.allocUnsafe(len);
          payloadLen = 0;
        }
        const take = Math.min(payload.length - payloadLen, buf.length - offset);
        buf.copy(payload, payloadLen, offset, offset + take);
        offset += take;
        payloadLen += take;
        if (payloadLen === payload.length) {
          frames.push({ channel, kind, payload });
          payload = null;
          payloadLen = 0;
          headerLen = 0;
        }
      }
      return frames;
    },
    reset() {
      headerLen = 0;
      payload = null;
      payloadLen = 0;
    },
  };
}

/** Valida base64 estricto y decodifica a Buffer acotado (devuelve null si es inválido o excede maxBytes). */
export function decodeBase64Strict(raw, maxBytes = LIVE_INPUT_MAX_BYTES) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  if (!BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, "base64");
  if (buf.length === 0 || buf.length > maxBytes) return null;
  return buf;
}

/** Formatea un evento SSE con nombre. */
export function formatSseEvent(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Busca el primer socket Unix vivo del core local (POSIX). Nunca arranca un core. */
export async function findLiveCoreSocket({
  env = process.env,
  platform = process.platform,
  uid = process.getuid?.(),
  probe = probeUnixSocket,
} = {}) {
  if (platform === "win32") return null;
  const candidates = coreSocketCandidates({ env, platform, uid });
  for (const sockPath of candidates) {
    if (await probe(sockPath)) return sockPath;
  }
  return null;
}

function openUnixSocketTransport(sockPath) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sock;
    try {
      sock = netConnect({ path: sockPath });
    } catch (err) {
      reject(err);
      return;
    }
    const onConnect = () => {
      if (settled) return;
      settled = true;
      sock.removeListener("error", onInitError);
      resolve({
        kind: "unix-socket",
        write: (buf) => sock.write(buf),
        writableLength: () => sock.writableLength ?? 0,
        destroy: () => {
          try { sock.destroy(); } catch { /* ya cerrado */ }
        },
        onData: (cb) => sock.on("data", cb),
        onError: (cb) => sock.on("error", cb),
        onClose: (cb) => sock.on("close", cb),
      });
    };
    const onInitError = (err) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ya cerrado */ }
      reject(err);
    };
    sock.once("connect", onConnect);
    sock.once("error", onInitError);
  });
}

async function openHcChildTransport({ hcPath, env, spawnFn, locateCore }) {
  if (!hcPath) throw new Error("hc not found");
  let extraEnv = null;
  try {
    extraEnv = await locateCore({ env });
  } catch {
    extraEnv = null;
  }
  if (extraEnv === null || extraEnv === undefined) throw new Error("no live herdr-core");
  const spawnEnv = Object.keys(extraEnv).length ? { ...env, ...extraEnv } : env;
  const child = spawnFn(hcPath, ["connect"], {
    env: spawnEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = Buffer.alloc(0);
  child.stderr?.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const keep = buf.subarray(Math.max(0, buf.length - LIVE_STDERR_MAX_BYTES));
    stderr = Buffer.concat([stderr, keep]).subarray(-LIVE_STDERR_MAX_BYTES);
  });
  child.stderr?.on("error", () => {});
  return {
    kind: "hc-connect",
    write: (buf) => child.stdin.write(buf),
    writableLength: () => child.stdin.writableLength ?? 0,
    destroy: () => {
      try { child.stdin?.end(); } catch { /* pipe cerrado */ }
      try { child.kill("SIGTERM"); } catch { /* ya murió */ }
    },
    onData: (cb) => child.stdout.on("data", cb),
    onError: (cb) => {
      child.on("error", cb);
      child.stdin.on("error", cb);
      child.stdout.on("error", cb);
    },
    onClose: (cb) => {
      child.on("exit", cb);
    },
  };
}

/** Parsea y acota los campos de un frame CLOSE del core para evitar eventos SSE sobredimensionados. */
function parseClosePayload(payload) {
  if (!payload || payload.length === 0) return { reason: "closed", terminalEnded: false };
  const raw = payload.subarray(0, 4096).toString("utf8").trim();
  if (!raw) return { reason: "closed", terminalEnded: false };
  try {
    const obj = JSON.parse(raw);
    const reason =
      typeof obj?.reason === "string" && sanitizeShortText(obj.reason, LIVE_CLOSE_REASON_MAX_CHARS)
        ? sanitizeShortText(obj.reason, LIVE_CLOSE_REASON_MAX_CHARS)
        : "closed";
    const terminalEnded = TERMINAL_ENDED_REASONS.has(reason);
    const out = { reason, terminalEnded };
    if (Number.isInteger(obj?.exit_code)) out.exitCode = obj.exit_code;
    if (Number.isInteger(obj?.signal)) out.signal = obj.signal;
    else if (typeof obj?.signal === "string") {
      const sig = sanitizeShortText(obj.signal, LIVE_CLOSE_SIGNAL_MAX_CHARS);
      if (sig) out.signal = sig;
    }
    return out;
  } catch {
    const fallback = sanitizeShortText(raw, LIVE_CLOSE_REASON_MAX_CHARS) || "closed";
    return { reason: fallback, terminalEnded: false };
  }
}

function rpcErrorStatus(errObj) {
  const kind = errObj?.data?.kind;
  if (kind === "not_found" || kind === "finished") return 404;
  if (kind === "unavailable") return 503;
  if (kind === "machine_unknown") return 400;
  return 502;
}

/**
 * Gestor multiplexado de visores en vivo para herdr-core local.
 * Mantiene UNA sola conexión enmarcada compartida entre todos los visores abiertos.
 */
export function createHerdrAttachManager({
  enabled = true,
  getHcPath = () => null,
  getTerminalSize = null,
  connect = null,
  env = process.env,
  platform = process.platform,
  uid = process.getuid?.(),
  now = Date.now,
  probe = probeUnixSocket,
  locateCore = locateHcCore,
  spawnFn = nodeSpawn,
  maxViewers = LIVE_MAX_VIEWERS,
  historyLines = ATTACH_HISTORY_LINES,
  coalesceMs = LIVE_COALESCE_MS,
  maxEventBytes = LIVE_MAX_EVENT_BYTES,
  idleMs = LIVE_IDLE_MS,
  keepaliveMs = LIVE_KEEPALIVE_MS,
  rpcTimeoutMs = LIVE_RPC_TIMEOUT_MS,
  helloTimeoutMs = LIVE_HELLO_TIMEOUT_MS,
  backoffInitialMs = LIVE_BACKOFF_INITIAL_MS,
  backoffMaxMs = LIVE_BACKOFF_MAX_MS,
  inputRateWindowMs = LIVE_INPUT_RATE_WINDOW_MS,
  inputRateMaxRequests = LIVE_INPUT_RATE_MAX_REQUESTS,
  inputRateMaxBytes = LIVE_INPUT_RATE_MAX_BYTES,
  resizeMinIntervalMs = LIVE_RESIZE_MIN_INTERVAL_MS,
  fitRestoreTimeoutMs = LIVE_FIT_RESTORE_TIMEOUT_MS,
  fitRestorePollMs = LIVE_FIT_RESTORE_POLL_MS,
  fitRestoreGraceMs = LIVE_FIT_RESTORE_GRACE_MS,
  autoFitGrantTtlMs = LIVE_AUTO_FIT_GRANT_TTL_MS,
  log = () => {},
} = {}) {
  let closed = false;
  let conn = null;
  let connecting = null;
  let nextRpcId = 1;
  let failures = 0;
  let retryAt = 0;
  let pendingViewers = 0;
  let idleTimer = null;
  let transportKind = null;
  let logErrors = 0;
  let callbackErrors = 0;
  const viewers = new Map(); // sid -> viewer
  const fitByTerminal = new Map(); // address -> { activeViewers: Map<viewer, {cols,rows}>, streakSizes: Set<string>, streakOverflowed: boolean, lastClosedAt }
  const autoFitGrants = new Map(); // address -> { token, holderSid, ownerKey, expiresAt }
  const timers = new Set();
  const sleepResolvers = new Set();

  function sleepTracked(ms) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        sleepResolvers.delete(done);
        clearTrackedTimer(timer);
        timer = null;
        resolve();
      };
      sleepResolvers.add(done);
      timer = trackTimer(setTimeout(done, Math.max(1, ms)));
    });
  }

  function wakePendingSleeps() {
    for (const done of [...sleepResolvers]) {
      done();
    }
    sleepResolvers.clear();
  }

  function fitSizeKey(cols, rows) {
    return `${cols}x${rows}`;
  }

  function hasOtherFitViewer(address, excludeSid = null) {
    for (const v of viewers.values()) {
      if (!v.closed && v.address === address && v.fit === true && v.sid !== excludeSid) {
        return true;
      }
    }
    return false;
  }

  function isGrantHolderAlive(rec) {
    if (!rec?.holderSid) return false;
    const holder = viewers.get(rec.holderSid);
    return Boolean(holder && !holder.closed);
  }

  /** Limpieza de memoria para concesiones huérfanas (su titular ya cerró y pasó el TTL). */
  function pruneExpiredAutoFitGrants() {
    const t = now();
    for (const [addr, rec] of autoFitGrants.entries()) {
      if (!isGrantHolderAlive(rec) && rec.expiresAt <= t) {
        autoFitGrants.delete(addr);
      }
    }
  }

  /**
   * Concesión atómica por terminal al otorgar `headless: true`:
   * - Si el titular vigente sigue conectado → null (el segundo visor recibe `headless: false`).
   * - Si el titular ya cerró sin reconectar → emite un token NUEVO que invalida el anterior.
   */
  function claimAutoFitGrant(address, holderSid, ownerKey) {
    pruneExpiredAutoFitGrants();
    const existing = autoFitGrants.get(address);
    if (existing && isGrantHolderAlive(existing)) {
      return null;
    }
    if (!existing && autoFitGrants.size >= LIVE_AUTO_FIT_GRANTS_MAX) {
      let evicted = false;
      for (const [addr, rec] of autoFitGrants.entries()) {
        if (!isGrantHolderAlive(rec)) {
          autoFitGrants.delete(addr);
          evicted = true;
          break;
        }
      }
      if (!evicted) return null;
    }
    const token = randomBytes(LIVE_AUTO_FIT_TOKEN_BYTES).toString("hex");
    const ttl = Math.max(1, autoFitGrantTtlMs);
    autoFitGrants.set(address, { token, holderSid, ownerKey, expiresAt: now() + ttl });
    return token;
  }

  function matchesAutoFitGrant(address, token, ownerKey) {
    pruneExpiredAutoFitGrants();
    const rec = autoFitGrants.get(address);
    if (!rec) return false;
    if (rec.token !== token || rec.ownerKey !== ownerKey) return false;
    return isGrantHolderAlive(rec) || rec.expiresAt > now();
  }

  function consumeAutoFitGrant(address, token, ownerKey) {
    if (!matchesAutoFitGrant(address, token, ownerKey)) return false;
    autoFitGrants.delete(address);
    return true;
  }

  function releaseAutoFitGrant(address, holderSid = null) {
    const rec = autoFitGrants.get(address);
    if (!rec) return;
    if (holderSid === null || rec.holderSid === holderSid) {
      autoFitGrants.delete(address);
    }
  }

  function pruneStaleFitEntries() {
    const t = now();
    for (const [addr, entry] of fitByTerminal.entries()) {
      if (entry.activeViewers.size === 0 && entry.lastClosedAt > 0 && t - entry.lastClosedAt > fitRestoreGraceMs) {
        fitByTerminal.delete(addr);
      }
    }
  }

  function addStreakSize(entry, cols, rows) {
    if (entry.streakOverflowed) return;
    const key = fitSizeKey(cols, rows);
    if (entry.streakSizes.has(key)) return;
    if (entry.streakSizes.size >= LIVE_FIT_STREAK_MAX_SIZES) {
      entry.streakOverflowed = true;
      return;
    }
    entry.streakSizes.add(key);
  }

  function recordFitResize(viewer, cols, rows) {
    viewer.fitResized = true;
    let entry = fitByTerminal.get(viewer.address);
    if (!entry) {
      entry = { activeViewers: new Map(), streakSizes: new Set(), streakOverflowed: false, lastClosedAt: 0 };
      fitByTerminal.set(viewer.address, entry);
    } else if (
      entry.activeViewers.size === 0 &&
      entry.lastClosedAt > 0 &&
      now() - entry.lastClosedAt > fitRestoreGraceMs
    ) {
      entry.streakSizes.clear();
      entry.streakOverflowed = false;
    }
    entry.activeViewers.set(viewer, { cols, rows });
    addStreakSize(entry, cols, rows);
    entry.lastClosedAt = 0;
  }

  function releaseFitViewer(viewer) {
    if (!viewer.fitResized) return;
    const entry = fitByTerminal.get(viewer.address);
    if (!entry) return;
    const lastSize = entry.activeViewers.get(viewer);
    if (lastSize) {
      addStreakSize(entry, lastSize.cols, lastSize.rows);
    }
    entry.activeViewers.delete(viewer);
    if (entry.activeViewers.size === 0) {
      entry.lastClosedAt = now();
    }
    pruneStaleFitEntries();
  }

  function safeLog(msg) {
    try {
      log(msg);
    } catch {
      logErrors += 1;
    }
  }

  function safeRun(fn) {
    try {
      return fn();
    } catch {
      callbackErrors += 1;
      return undefined;
    }
  }

  function armBackoff() {
    const delayMs = Math.min(backoffMaxMs, backoffInitialMs * 2 ** Math.min(failures++, 5));
    retryAt = now() + delayMs;
  }

  function trackTimer(t, { unref = false } = {}) {
    if (unref) t.unref?.();
    timers.add(t);
    return t;
  }

  function clearTrackedTimer(t) {
    if (!t) return;
    clearTimeout(t);
    clearInterval(t);
    timers.delete(t);
  }

  function scheduleIdle() {
    clearTrackedTimer(idleTimer);
    idleTimer = null;
    if (closed || viewers.size > 0 || pendingViewers > 0 || !conn) return;
    idleTimer = trackTimer(
      setTimeout(() => {
        timers.delete(idleTimer);
        idleTimer = null;
        safeRun(() => {
          if (conn && viewers.size === 0 && pendingViewers === 0) {
            failConn(conn, "idle", true);
          }
        });
      }, clamp(idleMs, 1, 2147483647, LIVE_IDLE_MS)),
      { unref: true },
    );
  }

  function writeToConn(c, message) {
    const bytes = encodeAttachWrite(message, c.framed);
    if (c.dead || closed) throw new Error("connection closed");
    if ((c.transport.writableLength?.() ?? 0) + bytes.length > LIVE_WRITE_BACKLOG_MAX_BYTES) {
      throw new Error("core write backlog");
    }
    c.transport.write(bytes);
  }

  function sendCoreChannelClose(c, channel) {
    if (!c || c.dead || closed) return;
    c.closingChannels.set(channel, now());
    if (c.closingChannels.size > LIVE_CLOSING_CHANNELS_MAX) {
      failConn(c, "closing_channels_overflow");
      return;
    }
    try {
      writeToConn(c, { channel, kind: FRAME_KIND.CLOSE, payload: Buffer.alloc(0) });
    } catch (err) {
      failConn(c, err?.message || "close_write_failed");
    }
  }

  function viewerIsSlow(viewer) {
    try {
      return Boolean(viewer.isSlow?.());
    } catch {
      callbackErrors += 1;
      return true;
    }
  }

  function dropSlowViewer(viewer) {
    safeLog(`herdr-live-slow-drop · ${viewer.id}`);
    cleanupViewer(viewer, { sendCoreClose: true, saturated: true });
  }

  /** Única puerta de escritura SSE hacia un visor: aplica siempre el tope de presión. */
  function writeViewerEvent(viewer, event, payload, { bypassSlow = false } = {}) {
    if (!bypassSlow && (viewer.closed || viewerIsSlow(viewer))) {
      if (!viewer.closed) dropSlowViewer(viewer);
      return false;
    }
    try {
      const ok = viewer.write(formatSseEvent(event, payload));
      if (ok === false && !bypassSlow && viewerIsSlow(viewer)) {
        dropSlowViewer(viewer);
        return false;
      }
      return true;
    } catch {
      if (!viewer.closed) {
        cleanupViewer(viewer, { sendCoreClose: true, saturated: true });
      }
      return false;
    }
  }

  function cleanupViewer(
    viewer,
    { notifyReason = null, terminalEnded = false, detail = null, sendCoreClose = false, saturated = false } = {},
  ) {
    if (viewer.closed) return;
    viewer.closed = true;
    clearTrackedTimer(viewer.flushTimer);
    viewer.flushTimer = null;
    clearTrackedTimer(viewer.keepaliveTimer);
    viewer.keepaliveTimer = null;
    clearTrackedTimer(viewer.resizeTimer);
    viewer.resizeTimer = null;
    viewer.pendingResize = null;
    releaseFitViewer(viewer);
    if (
      viewer.fit ||
      saturated ||
      terminalEnded ||
      notifyReason === "core_disconnected" ||
      notifyReason === "server_shutdown"
    ) {
      releaseAutoFitGrant(viewer.address, viewer.fit ? null : viewer.sid);
    } else {
      const rec = autoFitGrants.get(viewer.address);
      if (rec && rec.holderSid === viewer.sid) {
        rec.expiresAt = now() + Math.max(1, autoFitGrantTtlMs);
      }
    }
    viewers.delete(viewer.sid);
    if (viewer.conn && viewer.channel !== null) {
      viewer.conn.channels.delete(viewer.channel);
    }

    if (sendCoreClose && viewer.conn && !viewer.conn.dead && viewer.channel !== null && !closed) {
      sendCoreChannelClose(viewer.conn, viewer.channel);
    }

    if (notifyReason !== null && !saturated && !viewerIsSlow(viewer)) {
      if (viewer.kittyFilter) {
        try {
          const tail = viewer.kittyFilter.flush();
          if (tail.length > 0) {
            viewer.pendingChunks.push(tail);
            viewer.pendingBytes += tail.length;
          }
        } catch {
          callbackErrors += 1;
        }
      }
      flushViewerData(viewer, true);
      writeViewerEvent(
        viewer,
        "close",
        {
          reason: sanitizeShortText(notifyReason, LIVE_CLOSE_REASON_MAX_CHARS) || "closed",
          terminalEnded: Boolean(terminalEnded),
          ...(detail || {}),
        },
        { bypassSlow: true },
      );
    }
    viewer.pendingChunks = [];
    viewer.pendingBytes = 0;
    try {
      if (saturated && typeof viewer.destroy === "function") viewer.destroy();
      else viewer.end?.();
    } catch {
      /* ya cerrado */
    }
    scheduleIdle();
  }

  function flushViewerData(viewer, allowWhenClosed = false) {
    if ((!allowWhenClosed && viewer.closed) || viewer.pendingBytes === 0) return;
    clearTrackedTimer(viewer.flushTimer);
    viewer.flushTimer = null;
    const combined =
      viewer.pendingChunks.length === 1
        ? viewer.pendingChunks[0]
        : Buffer.concat(viewer.pendingChunks, viewer.pendingBytes);
    viewer.pendingChunks = [];
    viewer.pendingBytes = 0;

    let offset = 0;
    while (offset < combined.length) {
      const slice = combined.subarray(offset, offset + maxEventBytes);
      offset += slice.length;
      const wrote = writeViewerEvent(
        viewer,
        "data",
        { b64: slice.toString("base64") },
        { bypassSlow: allowWhenClosed },
      );
      if (!wrote) return;
    }
  }

  function enqueueViewerData(viewer, payload) {
    if (viewer.closed || payload.length === 0) return;
    if (viewerIsSlow(viewer)) {
      dropSlowViewer(viewer);
      return;
    }

    // Devuelve CREDIT al core por el tamaño ORIGINAL recibido (antes del filtro Kitty).
    if (viewer.conn && !viewer.conn.dead && viewer.channel !== null) {
      try {
        const credit = Buffer.allocUnsafe(4);
        credit.writeUInt32LE(payload.length, 0);
        writeToConn(viewer.conn, { channel: viewer.channel, kind: FRAME_KIND.CREDIT, payload: credit });
      } catch (err) {
        failConn(viewer.conn, err?.message || "credit_write_failed");
        return;
      }
    }

    let filtered = payload;
    if (viewer.kittyFilter) {
      try {
        filtered = viewer.kittyFilter.push(payload);
      } catch (err) {
        callbackErrors += 1;
        safeLog(`herdr-live-filter-error · ${viewer.id} · ${err?.message || "filter_error"}`);
        cleanupViewer(viewer, { notifyReason: "filter_error", sendCoreClose: true });
        return;
      }
    }
    if (viewer.closed || filtered.length === 0) return;

    viewer.pendingChunks.push(filtered);
    viewer.pendingBytes += filtered.length;

    if (viewer.pendingBytes >= maxEventBytes || coalesceMs <= 0) {
      flushViewerData(viewer);
      return;
    }
    if (!viewer.flushTimer) {
      viewer.flushTimer = trackTimer(
        setTimeout(() => {
          timers.delete(viewer.flushTimer);
          viewer.flushTimer = null;
          safeRun(() => flushViewerData(viewer));
        }, coalesceMs),
      );
    }
  }

  function failConn(c, reason, intentional = false) {
    if (c.dead) return;
    c.dead = true;
    if (conn === c) conn = null;
    clearTrackedTimer(c.helloTimer);
    c.helloTimer = null;

    if (!intentional && !closed) {
      armBackoff();
    }

    if (c.readyResolve) {
      const res = c.readyResolve;
      c.readyResolve = null;
      safeRun(() => res(null));
    }

    for (const pending of [...c.pendingRpc.values()]) {
      safeRun(() => pending.finish({ ok: false, status: 503, err: String(reason || "connection lost").slice(0, 200) }));
    }
    c.pendingRpc.clear();
    c.timedOutAttaches.clear();
    c.closingChannels.clear();

    for (const viewer of [...c.channels.values()]) {
      cleanupViewer(viewer, {
        notifyReason: intentional ? "server_shutdown" : "core_disconnected",
        terminalEnded: false,
        sendCoreClose: false,
      });
    }
    c.channels.clear();
    fitByTerminal.clear();
    autoFitGrants.clear();
    wakePendingSleeps();
    c.decoder.reset();
    try {
      c.transport.destroy();
    } catch {
      /* ya cerrado */
    }
  }

  function checkTimedOutAttachExpiry(c) {
    if (!c || c.dead || c.timedOutAttaches.size === 0) return false;
    const t = now();
    for (const exp of c.timedOutAttaches.values()) {
      if (exp <= t) {
        failConn(c, "timed_out_attach_unresolved");
        return true;
      }
    }
    return false;
  }

  function rememberTimedOutAttach(c, rpcId) {
    if (checkTimedOutAttachExpiry(c)) return;
    if (c.timedOutAttaches.size >= LIVE_TIMED_OUT_ATTACH_MAX) {
      failConn(c, "timed_out_attach_overflow");
      return;
    }
    c.timedOutAttaches.set(rpcId, now() + LIVE_TIMED_OUT_ATTACH_TTL_MS);
  }

  function rpcCall(c, method, params, onResult = null) {
    return new Promise((resolve) => {
      if (c.dead || closed) {
        resolve({ ok: false, status: 503, err: "herdr-core desconectado" });
        return;
      }
      const id = nextRpcId++;
      const timer = trackTimer(
        setTimeout(() => {
          timers.delete(timer);
          safeRun(() => {
            const entry = c.pendingRpc.get(id);
            if (entry) {
              c.pendingRpc.delete(id);
              if (method === "terminal.attach") rememberTimedOutAttach(c, id);
              entry.finish({ ok: false, status: 504, err: `timeout en ${method}` });
            }
          });
        }, rpcTimeoutMs),
      );
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTrackedTimer(timer);
        c.pendingRpc.delete(id);
        resolve(value);
      };
      c.pendingRpc.set(id, { finish, onResult });
      try {
        writeToConn(c, { rpc: { jsonrpc: "2.0", id, method, params } });
      } catch (err) {
        failConn(c, err?.message || "rpc write failed");
        finish({ ok: false, status: 503, err: "error escribiendo al core" });
      }
    });
  }

  function handleRpcMessage(c, msg) {
    if (!msg || typeof msg !== "object" || msg.id === undefined) return;
    const entry = c.pendingRpc.get(msg.id);
    if (!entry) {
      // Respuesta tardía de un terminal.attach que ya expiró: cerramos el canal en el core sin registrarlo.
      if (c.timedOutAttaches.has(msg.id)) {
        c.timedOutAttaches.delete(msg.id);
        const lateCh = msg.result?.channel;
        if (Number.isInteger(lateCh) && lateCh >= 1 && lateCh <= 0xffffffff) {
          if (c.channels.has(lateCh) || c.closingChannels.has(lateCh)) {
            failConn(c, "late_channel_collision");
            return;
          }
          sendCoreChannelClose(c, lateCh);
        }
      }
      return;
    }
    if (msg.error) {
      const errText = String(msg.error.message || msg.error.data?.kind || "rpc error").slice(0, 200);
      entry.finish({ ok: false, status: rpcErrorStatus(msg.error), err: errText, kind: msg.error.data?.kind });
      return;
    }
    try {
      entry.onResult?.(msg.result);
    } catch (err) {
      entry.finish({
        ok: false,
        status: Number.isInteger(err?.status) ? err.status : 502,
        err: String(err?.message || err).slice(0, 200),
      });
      return;
    }
    entry.finish({ ok: true, result: msg.result });
  }

  function handleFrame(c, fr) {
    if (fr.channel === 0) {
      if (fr.kind === FRAME_KIND.DATA) {
        let parsed;
        try {
          parsed = JSON.parse(fr.payload.toString("utf8"));
        } catch {
          throw new Error("invalid JSON on channel 0");
        }
        handleRpcMessage(c, parsed);
      }
      return;
    }

    // Canal retirado esperando acuse CLOSE del core: descartar bytes tardíos y liberar al recibir CLOSE.
    if (c.closingChannels.has(fr.channel)) {
      if (fr.kind === FRAME_KIND.CLOSE) {
        c.closingChannels.delete(fr.channel);
      }
      return;
    }

    const viewer = c.channels.get(fr.channel);
    if (!viewer || viewer.closed) return;

    if (fr.kind === FRAME_KIND.DATA) {
      enqueueViewerData(viewer, fr.payload);
      return;
    }

    if (fr.kind === FRAME_KIND.RESIZE || fr.kind === FRAME_KIND.SIZE_CONTROL) {
      // PROTOCOL.md: RESIZE = u16 cols + u16 rows (4 B); SIZE_CONTROL = u16 cols + u16 rows + u8 flags (5 B).
      const expectedLen = fr.kind === FRAME_KIND.RESIZE ? 4 : 5;
      if (fr.payload.length !== expectedLen) return;
      const rawCols = fr.payload.readUInt16LE(0);
      const rawRows = fr.payload.readUInt16LE(2);
      if (!isValidDim(rawCols) || !isValidDim(rawRows)) return;
      flushViewerData(viewer);
      if (viewer.closed) return;
      // No se resetea kittyFilter aquí: un SIZE_CONTROL/RESIZE sin repintado conserva la continuidad del flujo;
      // los repintados de recuperación cancelan secuencias incompletas con CAN/SUB (PROTOCOL.md §135-136).
      if (viewerIsSlow(viewer)) {
        dropSlowViewer(viewer);
        return;
      }
      if (rawCols !== viewer.cols || rawRows !== viewer.rows) {
        viewer.cols = rawCols;
        viewer.rows = rawRows;
        writeViewerEvent(viewer, "resize", { cols: rawCols, rows: rawRows });
      }
      return;
    }

    if (fr.kind === FRAME_KIND.CLOSE) {
      const info = parseClosePayload(fr.payload);
      const { reason, terminalEnded, ...rest } = info;
      cleanupViewer(viewer, {
        notifyReason: reason,
        terminalEnded,
        detail: Object.keys(rest).length ? rest : null,
        sendCoreClose: false,
      });
    }
  }

  function ingest(c, rawChunk) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    let offset = 0;
    while (offset < chunk.length && !c.dead) {
      if (!c.framed) {
        const nl = chunk.indexOf(0x0a, offset);
        const end = nl < 0 ? chunk.length : nl;
        if (c.helloLen + (end - offset) > CONTROL_FRAME_MAX_BYTES) {
          throw new Error("hello reply exceeds limit");
        }
        c.helloParts.push(chunk.subarray(offset, end));
        c.helloLen += end - offset;
        offset = end;
        if (nl < 0) return;
        offset += 1;
        const line = Buffer.concat(c.helloParts, c.helloLen).toString("utf8");
        c.helloParts = [];
        c.helloLen = 0;
        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          throw new Error("invalid hello JSON");
        }
        if (reply.id !== c.helloId || reply.result?.framed !== true) {
          throw new Error("core refused framed mode");
        }
        c.framed = true;
        c.features = new Set(Array.isArray(reply.result?.features) ? reply.result.features : []);
        clearTrackedTimer(c.helloTimer);
        c.helloTimer = null;
        failures = 0;
        retryAt = 0;
        const ready = c.readyResolve;
        c.readyResolve = null;
        ready?.(c);
        continue;
      }

      const frames = c.decoder.push(offset === 0 ? chunk : chunk.subarray(offset));
      offset = chunk.length;
      for (const fr of frames) {
        if (c.dead) break;
        handleFrame(c, fr);
      }
    }
  }

  async function openTransport() {
    if (connect) {
      const t = await connect();
      transportKind = t?.kind || "custom";
      return t;
    }
    if (platform !== "win32") {
      const sockPath = await findLiveCoreSocket({ env, platform, uid, probe });
      if (!sockPath) return null;
      const t = await openUnixSocketTransport(sockPath);
      transportKind = t.kind;
      return t;
    }
    const hcPath = getHcPath();
    if (!hcPath) return null;
    const t = await openHcChildTransport({ hcPath, env, spawnFn, locateCore });
    transportKind = t.kind;
    return t;
  }

  async function ensureConn() {
    if (closed) return null;
    if (conn && !conn.dead && conn.framed) return conn;
    if (connecting) return connecting;
    if (retryAt > now()) return null;

    connecting = (async () => {
      let transport = null;
      try {
        transport = await openTransport();
      } catch (err) {
        armBackoff();
        safeLog(`herdr-live-connect-fail · ${err?.message || "connect_error"}`);
        return null;
      }
      if (!transport || closed) {
        transport?.destroy?.();
        if (!closed) armBackoff();
        return null;
      }

      const c = {
        transport,
        framed: false,
        dead: false,
        features: new Set(),
        pendingRpc: new Map(),
        timedOutAttaches: new Map(),
        closingChannels: new Map(),
        channels: new Map(),
        decoder: createFrameDecoder(),
        helloParts: [],
        helloLen: 0,
        helloId: nextRpcId++,
        helloTimer: null,
        readyResolve: null,
      };
      conn = c;

      const readyPromise = new Promise((resolve) => {
        c.readyResolve = resolve;
      });

      transport.onData((chunk) => {
        if (c.dead) return;
        try {
          ingest(c, chunk);
        } catch (err) {
          failConn(c, err?.message || "protocol_error");
        }
      });
      transport.onError((err) => safeRun(() => failConn(c, err?.message || "transport_error")));
      transport.onClose(() => safeRun(() => failConn(c, "transport_closed")));

      c.helloTimer = trackTimer(
        setTimeout(() => {
          timers.delete(c.helloTimer);
          c.helloTimer = null;
          safeRun(() => failConn(c, "hello_timeout"));
        }, helloTimeoutMs),
      );

      try {
        writeToConn(c, {
          rpc: {
            jsonrpc: "2.0",
            id: c.helloId,
            method: "hello",
            params: { framed: true, generation: 1, features: ["resize_notifications"] },
          },
        });
      } catch (err) {
        failConn(c, err?.message || "hello_write_failed");
        return null;
      }

      return readyPromise;
    })();

    try {
      return await connecting;
    } finally {
      connecting = null;
    }
  }

  async function resolveSize(c, id, address) {
    if (typeof getTerminalSize === "function") {
      try {
        const info = await getTerminalSize(id);
        if (info?.ok && info.state === "live" && isValidDim(info.cols) && isValidDim(info.rows)) {
          return { ok: true, cols: info.cols, rows: info.rows };
        }
        if (info && info.ok === false && info.status === 404) {
          return { ok: false, status: 404, err: "ese terminal ya no existe" };
        }
      } catch {
        /* fallback a terminal.get por el socket */
      }
    }
    const r = await rpcCall(c, "terminal.get", { terminal: address });
    if (!r.ok) {
      return { ok: false, status: r.status || 502, err: r.status === 404 ? "ese terminal ya no existe" : r.err };
    }
    const t = r.result;
    if (!t || t.state !== "live") {
      return { ok: false, status: 404, err: "ese terminal ya no está vivo" };
    }
    if (!isValidDim(t.cols) || !isValidDim(t.rows)) {
      return { ok: false, status: 502, err: "tamaño de terminal inválido" };
    }
    return { ok: true, cols: t.cols, rows: t.rows };
  }

  function isAvailable() {
    if (!enabled || closed) return false;
    if (connect) return true;
    return Boolean(getHcPath());
  }

  async function openViewer({
    id,
    mode = "observe",
    kittyMode = KITTY_FILTER_MODE.STRIP,
    ownerKey = "owner",
    fit = false,
    autoFitToken = null,
    write,
    end,
    destroy = null,
    isSlow = () => false,
    isAborted = () => false,
    onOpen,
  }) {
    if (closed || !enabled) {
      return { ok: false, status: 503, err: "terminal en vivo no disponible" };
    }
    if (!isHerdrId(id)) {
      return { ok: false, status: 400, err: "terminal inválido (se requiere hc:<id>)" };
    }
    if (mode !== "observe" && mode !== "interactive") {
      return { ok: false, status: 400, err: "mode inválido (observe | interactive)" };
    }
    if (typeof fit !== "boolean") {
      return { ok: false, status: 400, err: "fit debe ser booleano" };
    }
    if (fit === true && mode !== "interactive") {
      return { ok: false, status: 400, err: "fit solo está disponible en modo interactive" };
    }
    const requestedAutoToken = autoFitToken === undefined ? null : autoFitToken;
    if (requestedAutoToken !== null) {
      if (!isValidAutoFitToken(requestedAutoToken)) {
        return { ok: false, status: 400, err: "auto inválido" };
      }
      if (fit !== true || mode !== "interactive") {
        return { ok: false, status: 400, err: "auto solo está disponible con fit=1 en modo interactive" };
      }
    }
    if (
      kittyMode !== KITTY_FILTER_MODE.STRIP &&
      kittyMode !== KITTY_FILTER_MODE.IMAGES &&
      kittyMode !== KITTY_FILTER_MODE.PASSTHROUGH
    ) {
      return { ok: false, status: 400, err: "kittyMode inválido (strip | images | passthrough)" };
    }
    const address = addressOf(id);
    if (!address || !ADDRESS_RE.test(address)) {
      return { ok: false, status: 400, err: "terminal inválido" };
    }
    if (viewers.size + pendingViewers >= maxViewers) {
      return { ok: false, status: 429, err: "demasiados visores en vivo abiertos" };
    }

    clearTrackedTimer(idleTimer);
    idleTimer = null;
    pendingViewers += 1;

    try {
      const c = await ensureConn();
      if (!c || c.dead || closed) {
        return { ok: false, status: 503, err: "herdr-core no disponible" };
      }

      let sz = await resolveSize(c, id, address);
      if (!sz.ok) return sz;
      if (c.dead || closed) {
        return { ok: false, status: 503, err: "herdr-core desconectado" };
      }
      if (isAborted()) {
        return { ok: false, status: 499, err: "cliente desconectado" };
      }

      // Coordinación por terminal: un attach normal (sin fit) nunca debe fijar una geometría temporal de fit.
      // Si llega un auto-fit con token obsoleto/inválido, degrada antes de coordinar para no pisar a nadie.
      pruneStaleFitEntries();
      const autoTokenPrecheckOk =
        requestedAutoToken === null
          ? true
          : !hasOtherFitViewer(address) &&
            isHeadlessSize(sz.cols, sz.rows) &&
            matchesAutoFitGrant(address, requestedAutoToken, ownerKey);
      const wantFit = fit === true && autoTokenPrecheckOk;
      let effectiveMode = mode;
      let observeReason = null;
      const fitEntry = fitByTerminal.get(address);
      if (wantFit === false && effectiveMode === "interactive" && fitEntry) {
        if (fitEntry.activeViewers.size > 0) {
          effectiveMode = "observe";
          observeReason = "fit_active";
        } else if ((fitEntry.streakOverflowed || fitEntry.streakSizes.size > 0) && fitEntry.lastClosedAt > 0) {
          const initialKey = fitSizeKey(sz.cols, sz.rows);
          const isTemporaryFitSize = (s) => {
            const k = fitSizeKey(s.cols, s.rows);
            return fitEntry.streakOverflowed ? k === initialKey || fitEntry.streakSizes.has(k) : fitEntry.streakSizes.has(k);
          };
          if (isTemporaryFitSize(sz)) {
            const deadline = now() + Math.max(0, fitRestoreTimeoutMs);
            while (now() < deadline && !closed && !c.dead && !isAborted()) {
              if (fitEntry.activeViewers.size > 0) break;
              const waitMs = Math.min(Math.max(1, fitRestorePollMs), Math.max(1, deadline - now()));
              await sleepTracked(waitMs);
              if (closed || c.dead || isAborted() || fitEntry.activeViewers.size > 0) break;
              const nextSz = await resolveSize(c, id, address);
              if (!nextSz.ok) return nextSz;
              sz = nextSz;
              if (!isTemporaryFitSize(sz)) break;
            }
          }
          if (c.dead || closed) {
            return { ok: false, status: 503, err: "herdr-core desconectado" };
          }
          if (isAborted()) {
            return { ok: false, status: 499, err: "cliente desconectado" };
          }
          if (fitEntry.activeViewers.size > 0) {
            effectiveMode = "observe";
            observeReason = "fit_active";
          } else if (isTemporaryFitSize(sz)) {
            effectiveMode = "observe";
            observeReason = "fit_restoring";
          } else {
            fitByTerminal.delete(address);
          }
        }
      }

      const observe = effectiveMode !== "interactive";
      const useFit = wantFit === true && !observe;
      // El GET nunca cambia geometría: siempre adjunta con el tamaño actual del terminal;
      // el tamaño de fit se aplica únicamente mediante POST /api/pane-live-resize.
      const attachCols = sz.cols;
      const attachRows = sz.rows;
      const attachParams = {
        terminal: address,
        cols: attachCols,
        rows: attachRows,
        observe,
        history: historyLines,
        resize_notifications: true,
        ...(observe ? {} : { resumed: true }),
      };

      let viewer = null;
      let abortedDuringAttach = false;
      const attached = await rpcCall(c, "terminal.attach", attachParams, (reply) => {
        const channel = reply?.channel;
        if (!Number.isInteger(channel) || channel < 1 || channel > 0xffffffff) {
          throw new Error("invalid attach channel");
        }
        // Colisión con un canal vivo o aún pendiente de acuse CLOSE: descartamos la conexión ambigua.
        if (c.channels.has(channel) || c.closingChannels.has(channel)) {
          failConn(c, "channel_collision");
          const err = new Error("channel_collision");
          err.status = 503;
          throw err;
        }
        if (isAborted()) {
          abortedDuringAttach = true;
          sendCoreChannelClose(c, channel);
          return;
        }
        // PROTOCOL.md §125-130: un observador que no recibe confirmación de resize_notifications debe volver a snapshot.
        if (observe && reply?.resize_notifications !== true) {
          sendCoreChannelClose(c, channel);
          const err = new Error("resize_notifications_unsupported");
          err.status = 503;
          throw err;
        }
        // Geometría atómica confirmada por el core; solo se usa el par de attach si ambos (cols y rows) son válidos,
        // de lo contrario el par completo confirmado por terminal.get (nunca pares híbridos).
        const hasAttachPair = isValidDim(reply?.terminal?.cols) && isValidDim(reply?.terminal?.rows);
        const cols = hasAttachPair ? reply.terminal.cols : attachCols;
        const rows = hasAttachPair ? reply.terminal.rows : attachRows;
        const sid = randomUUID();
        let grantedFit = false;
        let headless = false;
        let issuedAutoFitToken = null;
        if (useFit) {
          if (requestedAutoToken !== null) {
            // Reconexión automática: solo concede fit si el token sigue vigente y lo consume atómicamente.
            if (!hasOtherFitViewer(address, sid) && isHeadlessSize(cols, rows)) {
              grantedFit = consumeAutoFitGrant(address, requestedAutoToken, ownerKey);
            }
            headless = grantedFit;
          } else {
            // Ajuste manual (`fit=1` sin `auto`): igual que antes; invalida cualquier concesión automática pendiente.
            releaseAutoFitGrant(address);
            grantedFit = true;
            headless =
              effectiveMode === "interactive" &&
              !observeReason &&
              !hasOtherFitViewer(address, sid) &&
              isHeadlessSize(cols, rows);
          }
        } else if (
          requestedAutoToken === null &&
          effectiveMode === "interactive" &&
          !observeReason &&
          !hasOtherFitViewer(address, sid) &&
          isHeadlessSize(cols, rows)
        ) {
          issuedAutoFitToken = claimAutoFitGrant(address, sid, ownerKey);
          headless = issuedAutoFitToken !== null;
        }
        viewer = {
          sid,
          id,
          address,
          mode: effectiveMode,
          observeReason,
          fit: grantedFit,
          headless,
          autoFitToken: issuedAutoFitToken,
          fitResized: false,
          ownerKey,
          conn: c,
          channel,
          cols,
          rows,
          write,
          end,
          destroy,
          isSlow,
          pendingChunks: [],
          pendingBytes: 0,
          kittyMode,
          kittyFilter: null,
          flushTimer: null,
          keepaliveTimer: null,
          resizeTimer: null,
          pendingResize: null,
          lastResizeAt: -Infinity,
          closed: false,
          inputHits: [],
        };
        viewer.kittyFilter = createKittyFilter({
          mode: kittyMode,
          now,
          onError: (stage) => safeLog(`herdr-live-kitty-fallback · ${viewer.id} · ${stage}`),
          onImage:
            kittyMode === KITTY_FILTER_MODE.IMAGES
              ? (img) => {
                  if (!viewer || viewer.closed) return;
                  writeViewerEvent(viewer, "image", img);
                }
              : null,
        });
        viewers.set(sid, viewer);
        c.channels.set(channel, viewer);
        // Emite cabeceras SSE y evento `open` síncronamente antes del primer DATA del mismo chunk.
        const openPayload = {
          sid,
          cols,
          rows,
          mode: effectiveMode,
          images: kittyMode === KITTY_FILTER_MODE.IMAGES,
          fit: grantedFit,
          headless,
          ...(issuedAutoFitToken ? { autoFitToken: issuedAutoFitToken } : {}),
          ...(observeReason ? { observeReason } : {}),
        };
        onOpen?.(openPayload);
        if (keepaliveMs > 0) {
          viewer.keepaliveTimer = trackTimer(
            setInterval(() => {
              safeRun(() => {
                if (viewer.closed) return;
                if (checkTimedOutAttachExpiry(viewer.conn)) return;
                if (viewerIsSlow(viewer)) {
                  dropSlowViewer(viewer);
                  return;
                }
                try {
                  const ok = viewer.write(": keepalive\n\n");
                  if (ok === false && viewerIsSlow(viewer)) dropSlowViewer(viewer);
                } catch {
                  cleanupViewer(viewer, { sendCoreClose: true, saturated: true });
                }
              });
            }, keepaliveMs),
            { unref: true },
          );
        }
      });

      if (!attached.ok || !viewer) {
        if (viewer) {
          releaseAutoFitGrant(address, viewer.sid);
          if (!viewer.closed) cleanupViewer(viewer, { sendCoreClose: true });
        }
        if (abortedDuringAttach || isAborted()) {
          return { ok: false, status: 499, err: "cliente desconectado" };
        }
        return {
          ok: false,
          status: attached.status || 502,
          err: attached.err || "no se pudo adjuntar al terminal",
        };
      }

      const sid = viewer.sid;
      return {
        ok: true,
        sid,
        cols: viewer.cols,
        rows: viewer.rows,
        mode: viewer.mode,
        fit: viewer.fit,
        headless: viewer.headless,
        ...(viewer.autoFitToken ? { autoFitToken: viewer.autoFitToken } : {}),
        ...(viewer.observeReason ? { observeReason: viewer.observeReason } : {}),
        detach: () => detach(sid),
      };
    } finally {
      pendingViewers = Math.max(0, pendingViewers - 1);
      scheduleIdle();
    }
  }

  function sendInput(sid, bytes, { ownerKey } = {}) {
    if (typeof sid !== "string" || !sid) {
      return { ok: false, status: 400, err: "sid requerido" };
    }
    const viewer = viewers.get(sid);
    if (!viewer || viewer.closed) {
      return { ok: false, status: 404, err: "sesión en vivo no encontrada" };
    }
    if (ownerKey !== undefined && viewer.ownerKey !== ownerKey) {
      return { ok: false, status: 404, err: "sesión en vivo no encontrada" };
    }
    if (viewer.mode !== "interactive") {
      return { ok: false, status: 409, err: "stream en modo solo lectura" };
    }
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? "");
    if (!isValidMouseInputBytes(buf)) {
      return { ok: false, status: 400, err: "solo se permiten reportes de ratón" };
    }

    // Límite de ritmo por sid (ventana deslizante)
    const t = now();
    const cutoff = t - inputRateWindowMs;
    while (viewer.inputHits.length > 0 && viewer.inputHits[0].at <= cutoff) {
      viewer.inputHits.shift();
    }
    const bytesInWindow = viewer.inputHits.reduce((sum, h) => sum + h.bytes, 0);
    if (viewer.inputHits.length >= inputRateMaxRequests || bytesInWindow + buf.length > inputRateMaxBytes) {
      return { ok: false, status: 429, err: "demasiado tráfico de entrada" };
    }

    if (!viewer.conn || viewer.conn.dead || viewer.channel === null || closed) {
      return { ok: false, status: 410, err: "stream cerrado" };
    }

    try {
      writeToConn(viewer.conn, {
        channel: viewer.channel,
        kind: FRAME_KIND.DATA,
        payload: buf,
        interactive: true,
      });
    } catch (err) {
      failConn(viewer.conn, err?.message || "input_write_failed");
      return { ok: false, status: 410, err: "stream cerrado" };
    }

    viewer.inputHits.push({ at: t, bytes: buf.length });
    return { ok: true, bytes: buf.length };
  }

  function applyViewerResize(viewer, nextCols, nextRows) {
    const payload = encodeResizePayload(nextCols, nextRows);
    writeToConn(viewer.conn, {
      channel: viewer.channel,
      kind: FRAME_KIND.RESIZE,
      payload,
      interactive: true,
      fit: true,
    });
    recordFitResize(viewer, nextCols, nextRows);
    viewer.lastResizeAt = now();
    if (nextCols !== viewer.cols || nextRows !== viewer.rows) {
      flushViewerData(viewer);
      if (!viewer.closed) {
        viewer.cols = nextCols;
        viewer.rows = nextRows;
        writeViewerEvent(viewer, "resize", { cols: nextCols, rows: nextRows });
      }
    }
  }

  function sendResize(sid, cols, rows, { ownerKey } = {}) {
    if (typeof sid !== "string" || !sid) {
      return { ok: false, status: 400, err: "sid requerido" };
    }
    if (typeof ownerKey !== "string" || ownerKey.length === 0) {
      return { ok: false, status: 400, err: "ownerKey requerido" };
    }
    const viewer = viewers.get(sid);
    if (!viewer || viewer.closed) {
      return { ok: false, status: 404, err: "sesión en vivo no encontrada" };
    }
    if (viewer.ownerKey !== ownerKey) {
      return { ok: false, status: 404, err: "sesión en vivo no encontrada" };
    }
    if (viewer.mode !== "interactive" || viewer.fit !== true) {
      return { ok: false, status: 409, err: "stream sin ajuste de tamaño activo" };
    }
    if (!isValidFitDims(cols, rows)) {
      return {
        ok: false,
        status: 400,
        err: `dimensiones fuera de rango (cols ${LIVE_FIT_MIN_COLS}–${LIVE_FIT_MAX_COLS}, rows ${LIVE_FIT_MIN_ROWS}–${LIVE_FIT_MAX_ROWS})`,
      };
    }
    if (!viewer.conn || viewer.conn.dead || viewer.channel === null || closed) {
      return { ok: false, status: 410, err: "stream cerrado" };
    }

    const minGap = Math.max(0, resizeMinIntervalMs);
    const t = now();
    const elapsed = Number.isFinite(viewer.lastResizeAt) ? t - viewer.lastResizeAt : minGap;
    if (minGap === 0 || (elapsed >= minGap && !viewer.resizeTimer)) {
      try {
        applyViewerResize(viewer, cols, rows);
      } catch (err) {
        failConn(viewer.conn, err?.message || "resize_write_failed");
        return { ok: false, status: 410, err: "stream cerrado" };
      }
      return { ok: true, cols, rows, queued: false };
    }

    // Ventana activa: coalescencia «el último gana» hasta agotar resizeMinIntervalMs.
    viewer.pendingResize = { cols, rows };
    if (!viewer.resizeTimer) {
      const waitMs = Math.max(1, minGap - Math.max(0, elapsed));
      viewer.resizeTimer = trackTimer(
        setTimeout(() => {
          timers.delete(viewer.resizeTimer);
          viewer.resizeTimer = null;
          safeRun(() => {
            const pending = viewer.pendingResize;
            viewer.pendingResize = null;
            if (!pending || viewer.closed || closed || !viewer.conn || viewer.conn.dead || viewer.channel === null) {
              return;
            }
            try {
              applyViewerResize(viewer, pending.cols, pending.rows);
            } catch (err) {
              failConn(viewer.conn, err?.message || "resize_write_failed");
            }
          });
        }, waitMs),
      );
    }
    return { ok: true, cols, rows, queued: true };
  }

  function detach(sid) {
    const viewer = viewers.get(sid);
    if (!viewer) return false;
    cleanupViewer(viewer, { sendCoreClose: true });
    return true;
  }

  function closeAll() {
    if (closed) return;
    closed = true;
    clearTrackedTimer(idleTimer);
    idleTimer = null;
    for (const viewer of [...viewers.values()]) {
      cleanupViewer(viewer, { notifyReason: "server_shutdown", terminalEnded: false, sendCoreClose: true });
    }
    fitByTerminal.clear();
    autoFitGrants.clear();
    wakePendingSleeps();
    if (conn) {
      failConn(conn, "server_shutdown", true);
    }
    for (const t of [...timers]) {
      clearTimeout(t);
      clearInterval(t);
    }
    timers.clear();
  }

  function stats() {
    return {
      connected: Boolean(conn && conn.framed && !conn.dead),
      transport: transportKind,
      closed,
      viewers: viewers.size,
      pendingViewers,
      channels: conn?.channels.size ?? 0,
      closingChannels: conn?.closingChannels.size ?? 0,
      timedOutAttaches: conn?.timedOutAttaches.size ?? 0,
      autoFitGrants: [...autoFitGrants.values()].filter((r) => isGrantHolderAlive(r) || r.expiresAt > now()).length,
      failures,
      retryAt,
      timers: timers.size,
      logErrors,
      callbackErrors,
    };
  }

  return {
    isAvailable,
    openViewer,
    sendInput,
    sendResize,
    detach,
    closeAll,
    stats,
  };
}
