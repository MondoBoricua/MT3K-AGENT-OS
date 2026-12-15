/**
 * Manager de sesiones de chat ACP (Agent Client Protocol, JSON-RPC 2.0 sobre stdio) multi-agente.
 * Solo dependencias de Node; sin importaciones fuera de scripts/lib.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import {
  ACP_CHAT_AGENTS,
  ACP_CHAT_AGENT_IDS,
  DEFAULT_ACP_CHAT_AGENT,
  detectAcpChatAgents,
  findExecutableAbsBin,
  getAcpChatAgent,
  isExecutableAbsPath,
  resolveAcpChatAgent,
} from "./acp-chat-agents.mjs";

export {
  ACP_CHAT_AGENTS,
  ACP_CHAT_AGENT_IDS,
  DEFAULT_ACP_CHAT_AGENT,
  detectAcpChatAgents,
  findExecutableAbsBin,
  getAcpChatAgent,
  isExecutableAbsPath,
  resolveAcpChatAgent,
};

export const ACP_PANE_PREFIX = "acp:";
export const ACP_EVENT_LOG_CAP = 2000;
export const ACP_EVENT_LOG_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB de historial por chat vivo
export const ACP_ENDED_HISTORY_TAIL = 20;
export const ACP_ENDED_HISTORY_MAX_BYTES = 64 * 1024; // 64 KiB de cola retenida en chats terminados
export const ACP_MAX_PROMPT_BYTES = 64 * 1024;
export const ACP_MAX_LIVE_CHATS = 8;
export const ACP_MAX_LINE_BYTES = 8 * 1024 * 1024; // 8 MiB por línea del agente
export const ACP_MAX_TOOL_OUTPUT_BYTES = 256 * 1024; // 256 KiB por herramienta
export const ACP_MAX_TOOLS_PER_CHAT = 500;
export const ACP_MAX_OPEN_PERMISSIONS = 16;
export const ACP_MAX_EXPIRED_PERMISSIONS = 256;
export const ACP_MAX_PENDING_RPCS = 64;
export const ACP_MAX_PENDING_CONFIGS = 8;
export const ACP_MAX_SSE_BACKLOG_BYTES = 2 * 1024 * 1024; // 2 MiB por suscriptor lento
export const ACP_ALLOWED_CONFIG_IDS = Object.freeze(["model", "mode", "effort", "reasoning_effort"]);
const KEEPALIVE_MS = 25_000;
const INIT_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 1500;
const GROUP_POLL_MS = 150;
const TOOL_TRUNC_MARKER = "\n… [salida truncada a 256 KiB]";

export const isAcpPaneId = (id) => typeof id === "string" && id.startsWith(ACP_PANE_PREFIX) && id.length > ACP_PANE_PREFIX.length;

export const stripAcpPrefix = (id) => (isAcpPaneId(id) ? id.slice(ACP_PANE_PREFIX.length) : String(id || ""));

function makeHttpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Construye un entorno para el hijo sin variables del panel (`MT3K_*`). */
export function sanitizeChildEnv(baseEnv = process.env, pathValue = undefined) {
  const out = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    if (/^MT3K_/i.test(key)) continue;
    out[key] = val;
  }
  if (typeof pathValue === "string") {
    if (process.platform === "win32") {
      for (const k of Object.keys(out)) {
        if (k !== "PATH" && k.toUpperCase() === "PATH") delete out[k];
      }
    }
    out.PATH = pathValue;
  }
  return out;
}

/** Valida Origin exacto (esquema + host:puerto) para rutas de chat; peticiones sin Origin siguen permitidas. */
export function checkChatOrigin(req, res, send) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  const host = req.headers?.host;
  if (!host) {
    send(res, 403, { ok: false, err: "origen no permitido", code: "origin_denied" });
    return false;
  }
  const scheme = req.socket?.encrypted ? "https" : "http";
  const expected = `${scheme}://${host}`;
  if (origin !== expected) {
    send(res, 403, { ok: false, err: "origen no permitido", code: "origin_denied" });
    return false;
  }
  return true;
}

/**
 * Lee JSON estricto con tope de bytes y garantía de respuesta única:
 * - MIME exacto `application/json` (parámetros como `; charset=utf-8` permitidos; `application/json-extra` rechazado → 415)
 * - Cuerpo vacío → 400
 * - Cuerpo > maxBytes en varios fragmentos → una sola respuesta 413, drenando el resto
 * - JSON malformado o no-objeto → 400
 */
export function readStrictJsonBody(req, res, { maxBytes = 16 * 1024, send } = {}) {
  const rawCt = String(req.headers?.["content-type"] || "");
  const mime = rawCt.split(";")[0].trim().toLowerCase();
  if (mime !== "application/json") {
    send(res, 415, { ok: false, err: "content-type debe ser application/json" });
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (status, err) => {
      if (done) return;
      done = true;
      if (status !== null) send(res, status, { ok: false, err });
      resolve(null);
    };
    const succeed = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    req.on("data", (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        fail(413, "petición demasiado grande");
        if (typeof req.resume === "function") req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("error", () => fail(400, "cuerpo interrumpido"));
    req.on("aborted", () => fail(null, ""));
    req.on("end", () => {
      if (done) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return fail(400, "cuerpo vacío");
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return fail(400, "JSON debe ser un objeto");
        }
        succeed(parsed);
      } catch {
        fail(400, "JSON inválido");
      }
    });
  });
}

/** Trunca una cadena por límite de bytes UTF-8 añadiendo marcador si se recorta. */
export function truncateUtf8(text, maxBytes = ACP_MAX_TOOL_OUTPUT_BYTES, marker = TOOL_TRUNC_MARKER) {
  if (typeof text !== "string") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  const sliced = Buffer.from(text, "utf8").subarray(0, budget).toString("utf8").replace(/\uFFFD+$/, "");
  return sliced + marker;
}

/** Normaliza configOptions del protocolo ACP (acepta { value, name } o { id, label }). */
export function normalizeConfigOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const options = Array.isArray(item.options)
      ? item.options
          .map((o) => {
            if (!o || typeof o !== "object") return null;
            const value = o.value ?? o.id;
            if (typeof value !== "string" || !value) return null;
            const name = String(o.name ?? o.label ?? o.title ?? value);
            return {
              value,
              name,
              ...(typeof o.description === "string" && o.description ? { description: o.description } : {}),
            };
          })
          .filter(Boolean)
      : [];
    out.push({
      id: item.id,
      name: String(item.name ?? item.id),
      category: typeof item.category === "string" ? item.category : item.id,
      currentValue: item.currentValue != null ? String(item.currentValue) : "",
      options,
    });
  }
  return out;
}

/**
 * Extrae opciones de configuración desde una respuesta de `session/new` o `session/load`.
 * Usa `configOptions` estándar ACP cuando existe; si no, sintetiza la opción `model` a partir
 * de `models.availableModels` (compatibilidad con versiones de Grok que solo anuncian `models`).
 */
export function extractConfigOptions(resp) {
  if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
    return { options: normalizeConfigOptions(resp.configOptions), modelMethod: "set_config_option" };
  }
  const models = resp?.models;
  if (models && Array.isArray(models.availableModels) && models.availableModels.length > 0) {
    const modelChoices = models.availableModels
      .map((m) => {
        if (!m || typeof m !== "object") return null;
        const value = m.modelId ?? m.id ?? m.value;
        if (typeof value !== "string" || !value) return null;
        const name = String(m.name ?? m.label ?? value);
        return {
          value,
          name,
          ...(typeof m.description === "string" && m.description ? { description: m.description } : {}),
        };
      })
      .filter(Boolean);
    if (modelChoices.length > 0) {
      return {
        options: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: models.currentModelId != null ? String(models.currentModelId) : modelChoices[0].value,
            options: modelChoices,
          },
        ],
        modelMethod: "set_model",
      };
    }
  }
  return { options: [], modelMethod: "set_config_option" };
}

function readPersistedChats(file) {
  if (!file || !existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(raw?.chats) ? raw.chats : [];
    const out = [];
    for (const c of list) {
      if (
        !c ||
        typeof c !== "object" ||
        typeof c.id !== "string" ||
        !/^[a-z0-9-]+$/.test(c.id) ||
        typeof c.cwd !== "string" ||
        c.cwd.length === 0
      ) {
        continue;
      }
      // Registros antiguos sin campo `agent` pertenecen a OpenCode.
      const agentDef = resolveAcpChatAgent(c.agent);
      if (!agentDef) continue;
      out.push({ ...c, agent: agentDef.id });
    }
    return out;
  } catch {
    return [];
  }
}

function writePersistedChats(file, chats) {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.mt3k-tmp-${process.pid}-${Date.now()}`;
    const minimal = chats
      .filter((c) => c.phase === "ready" || c.phase === "ended" || c.phase === "loading")
      .map((c) => ({
        id: c.id,
        agent: c.agent || DEFAULT_ACP_CHAT_AGENT,
        cwd: c.cwd,
        ...(c.agentSessionId ? { agentSessionId: c.agentSessionId } : {}),
        ...(c.title ? { title: c.title } : {}),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        ...(c.endedAt ? { endedAt: c.endedAt } : {}),
      }));
    writeFileSync(tmp, JSON.stringify({ version: 1, chats: minimal }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    /* persistencia best-effort; el estado en memoria sigue sirviendo */
  }
}

/** Traduce un update ACP al vocabulario cerrado de la UI (merge de tool_call por toolCallId y tope de salida). */
export function translateAcpUpdate(update, ctx, emit) {
  const kind = update?.sessionUpdate;
  if (!kind) return;

  if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
    const title = update.title.trim();
    ctx.setTitle(title);
    emit({ type: "title", title });
    return;
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    const id = String(update.toolCallId || "");
    if (!id) return;
    const prev = ctx.toolState.get(id) || {};
    const maxToolOutputBytes = ctx.maxToolOutputBytes ?? ACP_MAX_TOOL_OUTPUT_BYTES;
    const maxTools = ctx.maxTools ?? ACP_MAX_TOOLS_PER_CHAT;
    const rawTextContent = Array.isArray(update.content)
      ? update.content
          .map((c) => {
            if (!c || typeof c !== "object") return undefined;
            if (typeof c.content?.text === "string" && c.content.text.length > 0) return c.content.text;
            if (typeof c.text === "string" && c.text.length > 0) return c.text;
            if (c.type === "diff") {
              const p = typeof c.path === "string" && c.path ? `${c.path}\n` : "";
              const oldText = typeof c.oldText === "string" ? c.oldText : "";
              const newText = typeof c.newText === "string" ? c.newText : "";
              if (oldText || newText) {
                return `${p}${oldText ? `--- before\n${oldText}\n` : ""}+++ after\n${newText}\n`;
              }
            }
            return undefined;
          })
          .filter((t) => typeof t === "string" && t.length > 0)
          .join("")
      : undefined;
    const textContent =
      rawTextContent !== undefined && rawTextContent !== ""
        ? truncateUtf8(rawTextContent, maxToolOutputBytes)
        : undefined;
    const command =
      update.rawInput?.command ??
      update.rawInput?.cmd ??
      (typeof update.rawInput?.filePath === "string" ? update.rawInput.filePath : undefined) ??
      (typeof update.rawInput?.path === "string" ? update.rawInput.path : undefined) ??
      (Array.isArray(update.locations) && typeof update.locations[0]?.path === "string"
        ? update.locations[0].path
        : undefined) ??
      prev.command;
    const merged = {
      title: update.title || update.name || prev.title || "herramienta",
      kind: update.kind || prev.kind || "other",
      status: update.status || prev.status || "pending",
      ...(command !== undefined ? { command: String(command) } : {}),
      ...(textContent !== undefined
        ? { output: textContent }
        : prev.output !== undefined
          ? { output: prev.output }
          : {}),
    };
    if (!ctx.toolState.has(id) && ctx.toolState.size >= maxTools) {
      const oldestKey = ctx.toolState.keys().next().value;
      if (oldestKey !== undefined) ctx.toolState.delete(oldestKey);
    }
    ctx.toolState.set(id, merged);
    emit({ type: "tool", id, ...merged });
    return;
  }

  if (kind === "user_message_chunk" && typeof update.content?.text === "string" && update.content.text.length > 0) {
    emit({
      type: "user",
      text: update.content.text,
      ...(update.messageId ? { messageId: String(update.messageId) } : {}),
    });
    return;
  }

  if (kind === "agent_thought_chunk" && typeof update.content?.text === "string" && update.content.text.length > 0) {
    emit({
      type: "thought-delta",
      text: update.content.text,
      ...(update.messageId ? { messageId: String(update.messageId) } : {}),
    });
    return;
  }

  if (kind === "agent_message_chunk" && typeof update.content?.text === "string" && update.content.text.length > 0) {
    const messageId = update.messageId ? String(update.messageId) : ctx.fallbackMessageId();
    emit({
      type: "message-delta",
      messageId,
      text: update.content.text,
    });
    return;
  }

  if (kind === "usage_update") {
    const used = Number(update.used);
    const size = Number(update.size);
    if (Number.isFinite(used) && Number.isFinite(size)) {
      ctx.setUsage({ used, size });
      emit({ type: "usage", used, size });
    }
    return;
  }

  if (kind === "config_option_update") {
    if (Array.isArray(update.configOptions)) {
      ctx.applyConfigOptions(update.configOptions);
    } else {
      const cid = update.configOptionId ?? update.id;
      if (typeof cid === "string" && update.currentValue != null) {
        ctx.applySingleConfigValue(cid, String(update.currentValue));
      }
    }
    emit(ctx.buildSessionEvent());
  }
}

/**
 * Lector acotado de líneas sobre un Readable stream (sin readline sin cota).
 * Si una línea supera maxLineBytes invoca onOverflow; si el stream llega a EOF definitivo invoca onEof.
 */
function attachBoundedLineReader(stream, { maxLineBytes, onLine, onOverflow, onError, onEof }) {
  let chunks = [];
  let lineBytes = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    chunks = [];
    lineBytes = 0;
  };

  const onData = (raw) => {
    if (stopped) return;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let offset = 0;
    while (offset < buf.length && !stopped) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const rem = buf.subarray(offset);
        lineBytes += rem.length;
        if (lineBytes > maxLineBytes) {
          stop();
          onOverflow(lineBytes);
          return;
        }
        chunks.push(rem);
        return;
      }
      const part = buf.subarray(offset, nl);
      if (lineBytes + part.length > maxLineBytes) {
        stop();
        onOverflow(lineBytes + part.length);
        return;
      }
      chunks.push(part);
      const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      chunks = [];
      lineBytes = 0;
      offset = nl + 1;
      onLine(line);
    }
  };

  const onEnd = () => {
    if (stopped) return;
    if (chunks.length > 0) {
      const tail = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      chunks = [];
      lineBytes = 0;
      if (tail) onLine(tail);
    }
    if (!stopped) {
      stop();
      onEof?.();
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("error", (err) => {
    if (stopped) return;
    stop();
    onError?.(err);
  });

  return stop;
}

function isExistingDir(dir) {
  try {
    return Boolean(dir) && existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function createAcpChatManager({
  findBin,
  getEnv = async () => sanitizeChildEnv(process.env),
  dataFile = null,
  maxEventsPerChat = ACP_EVENT_LOG_CAP,
  maxHistoryBytes = ACP_EVENT_LOG_MAX_BYTES,
  endedHistoryTail = ACP_ENDED_HISTORY_TAIL,
  endedHistoryMaxBytes = ACP_ENDED_HISTORY_MAX_BYTES,
  maxLiveChats = ACP_MAX_LIVE_CHATS,
  maxLineBytes = ACP_MAX_LINE_BYTES,
  maxToolOutputBytes = ACP_MAX_TOOL_OUTPUT_BYTES,
  maxToolsPerChat = ACP_MAX_TOOLS_PER_CHAT,
  maxOpenPermissions = ACP_MAX_OPEN_PERMISSIONS,
  maxExpiredPermissions = ACP_MAX_EXPIRED_PERMISSIONS,
  maxPendingRpcs = ACP_MAX_PENDING_RPCS,
  maxPendingConfigs = ACP_MAX_PENDING_CONFIGS,
  killGraceMs = KILL_GRACE_MS,
  tildify = (p) => p,
  log = () => {},
  spawnFn = spawn,
  killFn = (pid, sig) => process.kill(pid, sig),
  binArgs = undefined,
  agentArgs = null,
  initTimeoutMs = INIT_TIMEOUT_MS,
  idGenerator = () => `c-${randomBytes(4).toString("hex")}`,
} = {}) {
  const chats = new Map();
  // Registro independiente de grupos de procesos señalizados aún no confirmados muertos (sobrevive a close/resume)
  const pendingGroups = new Map(); // pgid -> { child, graceTimer, pollTimer }
  let permissionCounter = 0;

  const resolveAgentBin = (agentDef) => {
    if (!agentDef || !findBin) return null;
    const candidate = findBin(agentDef.bin, agentDef.id);
    if (typeof candidate !== "string" || !candidate || !isAbsolute(candidate)) return null;
    if (spawnFn === spawn && !isExecutableAbsPath(candidate)) return null;
    return candidate;
  };

  const resolveAgentArgs = (agentDef) => {
    if (agentArgs && Array.isArray(agentArgs[agentDef.id])) {
      return [...agentArgs[agentDef.id]];
    }
    if (Array.isArray(binArgs) && agentDef.id === DEFAULT_ACP_CHAT_AGENT) {
      return [...binArgs];
    }
    return [...agentDef.args];
  };

  const persist = () => {
    writePersistedChats(dataFile, [...chats.values()]);
  };

  function isGroupAlive(pgid) {
    if (!pgid || process.platform === "win32") return false;
    try {
      killFn(-pgid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  }

  function clearPendingGroup(pgid) {
    const entry = pendingGroups.get(pgid);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    if (entry.pollTimer) clearInterval(entry.pollTimer);
    pendingGroups.delete(pgid);
  }

  function sendGroupSignal(pgid, child, sig) {
    if (process.platform !== "win32" && pgid) {
      try {
        killFn(-pgid, sig);
        return true;
      } catch {
        /* fallback al hijo directo si ya no es líder */
      }
    }
    try {
      child?.kill?.(sig);
      return true;
    } catch {
      return false;
    }
  }

  function terminateGroup(pgid, child, { forceSyncKill = false } = {}) {
    const pid = pgid || child?.pid;
    if (!pid) return;
    if (forceSyncKill) {
      clearPendingGroup(pid);
      sendGroupSignal(pid, child, "SIGKILL");
      return;
    }
    sendGroupSignal(pid, child, "SIGTERM");
    if (process.platform === "win32") {
      if (child && child.exitCode === null && child.signalCode === null) {
        clearPendingGroup(pid);
        const graceTimer = setTimeout(() => {
          clearPendingGroup(pid);
          if (child.exitCode === null && child.signalCode === null) sendGroupSignal(pid, child, "SIGKILL");
        }, killGraceMs);
        graceTimer.unref?.();
        pendingGroups.set(pid, { child, graceTimer, pollTimer: null });
      }
      return;
    }
    if (!isGroupAlive(pid)) {
      clearPendingGroup(pid);
      return;
    }
    clearPendingGroup(pid);
    const pollMs = Math.min(GROUP_POLL_MS, Math.max(20, Math.floor(killGraceMs / 4)));
    const pollTimer = setInterval(() => {
      if (!isGroupAlive(pid)) clearPendingGroup(pid);
    }, pollMs);
    pollTimer.unref?.();
    const graceTimer = setTimeout(() => {
      if (isGroupAlive(pid)) sendGroupSignal(pid, child, "SIGKILL");
      clearPendingGroup(pid);
    }, killGraceMs);
    graceTimer.unref?.();
    pendingGroups.set(pid, { child, graceTimer, pollTimer });
  }

  function createChatRecord({
    id,
    agent = DEFAULT_ACP_CHAT_AGENT,
    cwd,
    agentSessionId = null,
    title = "",
    createdAt = Date.now(),
    updatedAt = Date.now(),
    phase = "starting",
    endedAt = null,
  }) {
    const agentDef = getAcpChatAgent(agent) || ACP_CHAT_AGENTS[DEFAULT_ACP_CHAT_AGENT];
    return {
      id,
      agent: agentDef.id,
      alwaysApprove: agentDef.alwaysApprove,
      cwd,
      agentSessionId,
      title,
      createdAt,
      updatedAt,
      phase, // "starting" | "loading" | "ready" | "closing" | "ended"
      endedAt,
      resumingPromise: null,
      configQueue: Promise.resolve(),
      configPendingCount: 0,
      child: null,
      childGen: 0,
      pgid: null,
      stopReader: null,
      rpcId: 0,
      pendingRpc: new Map(),
      turnInProgress: false,
      turnSeq: 0,
      permissionWaiters: new Map(), // publicId -> { rpcId, title, options, child, childGen }
      expiredPermissionIds: new Set(),
      toolState: new Map(),
      meta: {
        name: agentDef.label,
        version: "",
        model: "—",
        mode: "—",
        effort: "—",
        cwd,
        configOptions: [],
        modelMethod: "set_config_option",
      },
      usage: null,
      history: [], // array de { entry, bytes }
      historyBytes: 0,
      evicted: false,
      subscribers: new Set(),
    };
  }

  function recordExpiredPermission(rec, publicId) {
    if (rec.expiredPermissionIds.has(publicId)) return;
    if (rec.expiredPermissionIds.size >= maxExpiredPermissions) {
      const oldest = rec.expiredPermissionIds.values().next().value;
      if (oldest !== undefined) rec.expiredPermissionIds.delete(oldest);
    }
    rec.expiredPermissionIds.add(publicId);
  }

  function trimHistoryToBudget(rec, maxCount, maxBytes) {
    while (rec.history.length > maxCount || (rec.historyBytes > maxBytes && rec.history.length > 0)) {
      const dropped = rec.history.shift();
      if (dropped) {
        rec.historyBytes = Math.max(0, rec.historyBytes - dropped.bytes);
        rec.evicted = true;
      }
    }
  }

  /** Libera estado pesado cuando una sesión pasa a `ended` (outputs de herramientas e historial largo). */
  function pruneEndedState(rec) {
    rec.toolState.clear();
    if (rec.history.length > endedHistoryTail || rec.historyBytes > endedHistoryMaxBytes) {
      // Quitar salidas largas de herramientas en la cola retenida
      for (let i = 0; i < rec.history.length; i++) {
        const cur = rec.history[i];
        if (cur.entry.type === "tool" && typeof cur.entry.output === "string" && cur.entry.output.length > 256) {
          const slim = { ...cur.entry, output: undefined };
          delete slim.output;
          const bytes = Buffer.byteLength(JSON.stringify(slim), "utf8");
          rec.historyBytes += bytes - cur.bytes;
          rec.history[i] = { entry: slim, bytes };
        }
      }
      trimHistoryToBudget(rec, endedHistoryTail, endedHistoryMaxBytes);
    }
  }

  function countLiveChats() {
    let n = 0;
    for (const rec of chats.values()) {
      if (rec.phase === "starting" || rec.phase === "loading" || rec.phase === "ready") n += 1;
    }
    return n;
  }

  function chatStatus(rec) {
    if (rec.phase === "ended" || rec.phase === "closing") return "done";
    if (rec.permissionWaiters.size > 0) return "blocked";
    if (rec.turnInProgress || rec.phase === "starting" || rec.phase === "loading") return "working";
    return "idle";
  }

  function buildSessionEvent(rec) {
    const ended = rec.phase === "ended" || rec.phase === "closing";
    return {
      type: "session",
      id: rec.id,
      agent: rec.agent,
      alwaysApprove: rec.alwaysApprove,
      name: rec.meta.name,
      version: rec.meta.version,
      model: rec.meta.model,
      mode: rec.meta.mode,
      effort: rec.meta.effort,
      cwd: tildify(rec.cwd),
      configOptions: rec.meta.configOptions,
      ended,
      resumable: ended && Boolean(rec.agentSessionId),
      turnInProgress: rec.turnInProgress,
      openPermissions: rec.permissionWaiters.size,
    };
  }

  function applyConfigOptions(rec, rawOptions, modelMethod = "set_config_option") {
    const normalized = normalizeConfigOptions(rawOptions);
    rec.meta.configOptions = normalized;
    rec.meta.modelMethod = modelMethod;
    for (const opt of normalized) {
      if (opt.id === "model" && opt.currentValue) rec.meta.model = opt.currentValue;
      if (opt.id === "mode" && opt.currentValue) rec.meta.mode = opt.currentValue;
      if ((opt.id === "effort" || opt.id === "reasoning_effort") && opt.currentValue) {
        rec.meta.effort = opt.currentValue;
      }
    }
  }

  function applySingleConfigValue(rec, configId, value) {
    if (configId === "model") rec.meta.model = value;
    if (configId === "mode") rec.meta.mode = value;
    if (configId === "effort" || configId === "reasoning_effort") rec.meta.effort = value;
    rec.meta.configOptions = rec.meta.configOptions.map((opt) =>
      opt.id === configId ? { ...opt, currentValue: value } : opt,
    );
  }

  function dropSubscriber(rec, sub) {
    rec.subscribers.delete(sub);
    sub.cleanup?.();
    try {
      sub.end?.();
    } catch {
      /* ya cerrado */
    }
  }

  function pushEvent(rec, event) {
    const entry = { ...event, ts: Date.now() };
    const serialized = JSON.stringify(entry);
    const bytes = Buffer.byteLength(serialized, "utf8");
    rec.history.push({ entry, bytes });
    rec.historyBytes += bytes;
    const isEnded = rec.phase === "ended" || rec.phase === "closing";
    trimHistoryToBudget(
      rec,
      isEnded ? endedHistoryTail : maxEventsPerChat,
      isEnded ? endedHistoryMaxBytes : maxHistoryBytes,
    );
    const frame = `data: ${serialized}\n\n`;
    for (const sub of [...rec.subscribers]) {
      if (sub.isSlow?.()) {
        log(`acp-sse-slow-drop · ${rec.id}`);
        dropSubscriber(rec, sub);
        continue;
      }
      try {
        const ok = sub.write(frame);
        if (ok === false && sub.isSlow?.()) {
          log(`acp-sse-slow-drop · ${rec.id}`);
          dropSubscriber(rec, sub);
        }
      } catch {
        dropSubscriber(rec, sub);
      }
    }
  }

  function expirePermissions(rec, { sendCancel = false } = {}) {
    for (const [publicId, waiter] of [...rec.permissionWaiters.entries()]) {
      rec.permissionWaiters.delete(publicId);
      recordExpiredPermission(rec, publicId);
      if (sendCancel) {
        try {
          if (rec.child?.stdin?.writable) {
            rec.child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: waiter.rpcId,
                result: { outcome: { outcome: "cancelled" } },
              })}\n`,
            );
          }
        } catch {
          /* stdin ya cerrado */
        }
      }
      pushEvent(rec, { type: "ask-closed", id: publicId, cancelled: true });
    }
  }

  function rejectPendingRpc(rec, reason) {
    for (const [id, p] of [...rec.pendingRpc.entries()]) {
      rec.pendingRpc.delete(id);
      p.reject(new Error(reason));
    }
  }

  function failTransport(rec, child, message) {
    if (child !== null && rec.child !== child) return;
    const pgid = rec.pgid || child?.pid;
    rec.stopReader?.();
    rec.stopReader = null;
    rec.child = null;
    rec.pgid = null;
    rec.turnInProgress = false;
    expirePermissions(rec, { sendCancel: false });
    rejectPendingRpc(rec, message);
    if (pgid || child) terminateGroup(pgid, child);
    if (rec.phase !== "closing" && rec.phase !== "ended") {
      rec.phase = "ended";
      rec.endedAt = Date.now();
      rec.updatedAt = Date.now();
      persist();
      pushEvent(rec, { type: "turn", state: "failed", message });
      pushEvent(rec, {
        type: "agent-exit",
        code: null,
        signal: null,
        resumable: Boolean(rec.agentSessionId),
      });
      pruneEndedState(rec);
    }
  }

  function sendLine(rec, obj) {
    const child = rec.child;
    if (!child?.stdin?.writable) throw makeHttpError(409, "el agente no está conectado");
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch (err) {
      failTransport(rec, child, "error escribiendo al agente");
      throw makeHttpError(502, err?.message || "error de transporte con el agente");
    }
  }

  function rpcRequest(rec, method, params, timeoutMs = 0) {
    if (rec.pendingRpc.size >= maxPendingRpcs) {
      return Promise.reject(makeHttpError(429, "demasiadas peticiones pendientes al agente"));
    }
    return new Promise((resolve, reject) => {
      const id = ++rec.rpcId;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          rec.pendingRpc.delete(id);
          reject(new Error(`ACP timeout en ${method}`));
        }, timeoutMs);
        timer.unref?.();
      }
      rec.pendingRpc.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      try {
        sendLine(rec, { jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        rec.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function rpcNotify(rec, method, params) {
    sendLine(rec, { jsonrpc: "2.0", method, params });
  }

  function handleChildLine(rec, child, line) {
    if (rec.child !== child) return;
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log(`acp-invalid-json · ${rec.id}`);
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      log(`acp-invalid-envelope · ${rec.id}`);
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");

    // Notificaciones propietarias de Grok (`_x.ai/*`): solo ignorar en silencio las que NO tienen propiedad `id`.
    if (!hasId && typeof msg.method === "string" && msg.method.startsWith("_x.ai/")) {
      return;
    }

    if (msg.method === "session/update" && msg.params?.update && typeof msg.params.update === "object") {
      rec.updatedAt = Date.now();
      const ctx = {
        toolState: rec.toolState,
        maxToolOutputBytes,
        maxTools: maxToolsPerChat,
        setTitle: (title) => {
          rec.title = title;
          if (rec.phase === "ready") persist();
        },
        setUsage: (usage) => {
          rec.usage = usage;
        },
        applyConfigOptions: (opts) => applyConfigOptions(rec, opts),
        applySingleConfigValue: (cid, val) => applySingleConfigValue(rec, cid, val),
        buildSessionEvent: () => buildSessionEvent(rec),
        fallbackMessageId: () => `turn-${rec.turnSeq || 0}`,
      };
      translateAcpUpdate(msg.params.update, ctx, (ev) => pushEvent(rec, ev));
      return;
    }

    if (msg.method === "session/request_permission") {
      // Rechazar duplicados activos del mismo rpcId en el mismo hijo o exceso de cuota (fallar cerrado)
      const dupRpc = [...rec.permissionWaiters.values()].some((w) => w.child === child && w.rpcId === msg.id);
      if (dupRpc || rec.permissionWaiters.size >= maxOpenPermissions) {
        log(`acp-permission-cap · ${rec.id}`);
        try {
          sendLine(rec, {
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "cancelled" } },
          });
        } catch {
          /* transporte ya caído */
        }
        return;
      }
      const p = msg.params && typeof msg.params === "object" ? msg.params : {};
      // Identificador público único entre reinicios del servidor (prefijo <chat>-g + entropía criptográfica por solicitud)
      const publicId = `${rec.id}-g${rec.childGen}-p${++permissionCounter}-${randomBytes(8).toString("hex")}`;
      const options = (Array.isArray(p.options) ? p.options : [])
        .map((o) => {
          const oid = o?.optionId ?? o?.id;
          if (typeof oid !== "string" || !oid) return null;
          return {
            id: oid,
            label: String(o.name ?? o.label ?? o.title ?? oid),
            ...(typeof o.kind === "string" ? { kind: o.kind } : {}),
          };
        })
        .filter(Boolean);
      const title = String(p.title || p.toolCall?.title || "Permiso requerido");
      rec.permissionWaiters.set(publicId, { rpcId: msg.id, title, options, child, childGen: rec.childGen });
      rec.updatedAt = Date.now();
      pushEvent(rec, { type: "ask", id: publicId, title, options });
      return;
    }

    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const waiter = rec.pendingRpc.get(msg.id);
      if (waiter) {
        rec.pendingRpc.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error?.message || JSON.stringify(msg.error)));
        else waiter.resolve(msg.result);
      }
      return;
    }

    if (hasId && typeof msg.method === "string") {
      try {
        sendLine(rec, {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "method not supported" },
        });
      } catch {
        /* stdin cerrado */
      }
    }
  }

  function isRecordCurrent(rec, expectedPhase) {
    return chats.get(rec.id) === rec && rec.phase === expectedPhase;
  }

  async function spawnAndInitChild(rec, expectedPhase) {
    const agentDef = getAcpChatAgent(rec.agent) || ACP_CHAT_AGENTS[DEFAULT_ACP_CHAT_AGENT];
    const bin = resolveAgentBin(agentDef);
    if (!bin) throw makeHttpError(400, agentDef.notInstalledErr);
    const env = await getEnv();
    if (!isRecordCurrent(rec, expectedPhase)) {
      throw makeHttpError(409, "chat cerrado antes de arrancar el agente");
    }
    const child = spawnFn(bin, resolveAgentArgs(agentDef), {
      cwd: rec.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    if (!isRecordCurrent(rec, expectedPhase)) {
      terminateGroup(child?.pid, child, { forceSyncKill: true });
      throw makeHttpError(409, "chat cerrado durante el arranque");
    }
    rec.childGen += 1;
    rec.child = child;
    rec.pgid = child.pid ?? null;

    child.stdin?.on("error", () => {
      failTransport(rec, child, "error en stdin del agente");
    });
    child.stderr?.on("data", () => {
      /* drenar stderr para evitar bloqueo del pipe */
    });
    child.stderr?.on("error", () => {
      /* ignorar error secundario en stderr */
    });

    if (child.stdout) {
      rec.stopReader = attachBoundedLineReader(child.stdout, {
        maxLineBytes,
        onLine: (line) => handleChildLine(rec, child, line),
        onOverflow: () => {
          log(`acp-line-overflow · ${rec.id}`);
          failTransport(rec, child, "la salida del agente superó el límite de línea");
        },
        onError: () => {
          failTransport(rec, child, "error en stdout del agente");
        },
        onEof: () => {
          log(`acp-stdout-eof · ${rec.id}`);
          failTransport(rec, child, "canal stdout del agente cerrado (EOF)");
        },
      });
    }

    child.on("error", (err) => {
      failTransport(rec, child, err?.message || "error al lanzar el agente");
    });

    child.on("exit", (code, signal) => {
      const pgid = child.pid;
      // Limpiar posibles descendientes del grupo aunque el líder ya haya salido (y registrarlo en pendingGroups)
      if (pgid) terminateGroup(pgid, null);
      if (rec.child !== child) return;
      rec.stopReader?.();
      rec.stopReader = null;
      rec.child = null;
      rec.pgid = null;
      rec.turnInProgress = false;
      expirePermissions(rec, { sendCancel: false });
      rejectPendingRpc(rec, `agente cerrado (code=${code ?? "null"}, signal=${signal ?? "null"})`);
      if (rec.phase !== "closing") {
        rec.phase = "ended";
        rec.endedAt = Date.now();
        rec.updatedAt = Date.now();
        persist();
        pushEvent(rec, {
          type: "agent-exit",
          code,
          signal,
          resumable: Boolean(rec.agentSessionId),
        });
        pruneEndedState(rec);
      }
    });

    const init = await rpcRequest(
      rec,
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
      initTimeoutMs,
    );
    if (!isRecordCurrent(rec, expectedPhase) || rec.child !== child) {
      terminateGroup(child?.pid, child, { forceSyncKill: true });
      throw makeHttpError(409, "chat cerrado durante initialize");
    }
    if (init?.agentInfo) {
      if (init.agentInfo.name) rec.meta.name = String(init.agentInfo.name);
      if (init.agentInfo.version) rec.meta.version = String(init.agentInfo.version);
    }
    if (!rec.meta.version && typeof init?._meta?.agentVersion === "string" && init._meta.agentVersion) {
      rec.meta.version = init._meta.agentVersion;
    }
    return { init, child };
  }

  function summarize(rec) {
    const status = chatStatus(rec);
    const ended = rec.phase === "ended" || rec.phase === "closing";
    return {
      id: rec.id,
      paneId: `${ACP_PANE_PREFIX}${rec.id}`,
      agent: rec.agent,
      alwaysApprove: rec.alwaysApprove,
      backend: "acp",
      cwd: tildify(rec.cwd),
      title: rec.title || "",
      label: rec.title || basename(rec.cwd) || "chat",
      status,
      statusSource: "acp",
      phase: rec.phase,
      ended,
      resumable: ended && Boolean(rec.agentSessionId),
      model: rec.meta.model,
      mode: rec.meta.mode,
      effort: rec.meta.effort,
      configOptions: rec.meta.configOptions,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(rec.endedAt ? { endedAt: rec.endedAt } : {}),
    };
  }

  function resolveRec(idIn) {
    const rawId = stripAcpPrefix(idIn);
    return chats.get(rawId) ?? null;
  }

  // Cargar chats persistidos de ejecuciones anteriores como ended · se puede reanudar
  for (const saved of readPersistedChats(dataFile)) {
    const rec = createChatRecord({
      id: saved.id,
      agent: saved.agent,
      cwd: saved.cwd,
      agentSessionId: saved.agentSessionId || null,
      title: saved.title || "",
      createdAt: Number(saved.createdAt) || Date.now(),
      updatedAt: Number(saved.updatedAt) || Date.now(),
      phase: "ended",
      endedAt: Number(saved.endedAt) || Number(saved.updatedAt) || Date.now(),
    });
    chats.set(rec.id, rec);
  }

  async function start({ cwd, agent } = {}) {
    if (!cwd || typeof cwd !== "string") throw makeHttpError(400, "cwd requerido");
    const agentDef = resolveAcpChatAgent(agent);
    if (!agentDef) {
      throw makeHttpError(400, `agente de chat inválido (${ACP_CHAT_AGENT_IDS.join(" | ")})`);
    }
    if (!isExistingDir(cwd)) throw makeHttpError(400, "esa carpeta no existe o no es un directorio");
    if (!resolveAgentBin(agentDef)) throw makeHttpError(400, agentDef.notInstalledErr);
    if (countLiveChats() >= maxLiveChats) {
      throw makeHttpError(429, `demasiados chats activos (máx ${maxLiveChats})`);
    }
    const id = idGenerator();
    const rec = createChatRecord({ id, agent: agentDef.id, cwd, phase: "starting" });
    chats.set(id, rec);
    let spawnedChild = null;
    try {
      const { child } = await spawnAndInitChild(rec, "starting");
      spawnedChild = child;
      const sess = await rpcRequest(rec, "session/new", { cwd: rec.cwd, mcpServers: [] }, initTimeoutMs);
      if (!isRecordCurrent(rec, "starting") || rec.child !== child) {
        terminateGroup(child?.pid, child, { forceSyncKill: true });
        throw makeHttpError(409, "chat cerrado durante session/new");
      }
      rec.agentSessionId = typeof sess?.sessionId === "string" ? sess.sessionId : null;
      const extracted = extractConfigOptions(sess);
      applyConfigOptions(rec, extracted.options, extracted.modelMethod);
      rec.phase = "ready";
      rec.updatedAt = Date.now();
      persist();
      pushEvent(rec, buildSessionEvent(rec));
      log(`acp-start · ${id} · ${agentDef.id} · ${tildify(cwd)}`);
      return summarize(rec);
    } catch (err) {
      const c = rec.child || spawnedChild;
      const pgid = rec.pgid || c?.pid;
      rec.phase = "closing";
      rec.stopReader?.();
      rec.stopReader = null;
      rec.child = null;
      rec.pgid = null;
      if (pgid || c) terminateGroup(pgid, c, { forceSyncKill: true });
      if (chats.get(id) === rec) {
        chats.delete(id);
        persist();
      }
      throw err;
    }
  }

  function resume(idIn) {
    const rec = resolveRec(idIn);
    if (!rec) return Promise.reject(makeHttpError(404, "chat no encontrado"));
    if (rec.resumingPromise) return rec.resumingPromise;
    if (rec.phase === "closing") return Promise.reject(makeHttpError(409, "chat cerrándose"));
    if (rec.phase === "starting") return Promise.reject(makeHttpError(409, "chat iniciando"));
    if (rec.phase === "ready" && rec.child) {
      return Promise.resolve({ resumed: false, alreadyLive: true, chat: summarize(rec) });
    }
    if (!rec.agentSessionId) return Promise.reject(makeHttpError(400, "este chat no tiene sesión reanudable"));
    if (!isExistingDir(rec.cwd)) return Promise.reject(makeHttpError(400, "la carpeta de este chat ya no existe o no es un directorio"));
    const agentDef = getAcpChatAgent(rec.agent) || ACP_CHAT_AGENTS[DEFAULT_ACP_CHAT_AGENT];
    if (!resolveAgentBin(agentDef)) return Promise.reject(makeHttpError(400, agentDef.notInstalledErr));
    if (countLiveChats() >= maxLiveChats) {
      return Promise.reject(makeHttpError(429, `demasiados chats activos (máx ${maxLiveChats})`));
    }

    rec.phase = "loading";
    rec.resumingPromise = (async () => {
      rec.history.length = 0;
      rec.historyBytes = 0;
      rec.evicted = false;
      rec.toolState.clear();
      // Limpiar configuración heredada del hijo anterior antes del replay: solo valen las opciones que anuncie el nuevo hijo.
      rec.meta.configOptions = [];
      rec.meta.modelMethod = "set_config_option";
      rec.meta.model = "—";
      rec.meta.mode = "—";
      rec.meta.effort = "—";
      expirePermissions(rec, { sendCancel: false });
      let spawnedChild = null;
      try {
        const { child } = await spawnAndInitChild(rec, "loading");
        spawnedChild = child;
        const loaded = await rpcRequest(
          rec,
          "session/load",
          { sessionId: rec.agentSessionId, cwd: rec.cwd, mcpServers: [] },
          initTimeoutMs,
        );
        if (!isRecordCurrent(rec, "loading") || rec.child !== child) {
          terminateGroup(child?.pid, child, { forceSyncKill: true });
          throw makeHttpError(409, "chat cerrado durante session/load");
        }
        const extracted = extractConfigOptions(loaded);
        if (extracted.options.length > 0 || Array.isArray(loaded?.configOptions)) {
          applyConfigOptions(rec, extracted.options, extracted.modelMethod);
        }
        rec.phase = "ready";
        rec.endedAt = null;
        rec.updatedAt = Date.now();
        persist();
        pushEvent(rec, buildSessionEvent(rec));
        if (rec.title) pushEvent(rec, { type: "title", title: rec.title });
        log(`acp-resume · ${rec.id} · ${rec.agent} · ${tildify(rec.cwd)}`);
        return { resumed: true, alreadyLive: false, chat: summarize(rec) };
      } catch (err) {
        const c = rec.child || spawnedChild;
        const pgid = rec.pgid || c?.pid;
        rec.stopReader?.();
        rec.stopReader = null;
        rec.child = null;
        rec.pgid = null;
        if (pgid || c) terminateGroup(pgid, c, { forceSyncKill: true });
        if (chats.get(rec.id) === rec && rec.phase !== "closing") {
          rec.phase = "ended";
          rec.endedAt = Date.now();
          persist();
          pruneEndedState(rec);
        }
        if (err?.status === 409) throw err;
        throw makeHttpError(502, `no se pudo reanudar el chat: ${err?.message || err}`);
      } finally {
        rec.resumingPromise = null;
      }
    })();

    return rec.resumingPromise;
  }

  async function prompt(idIn, text) {
    const rec = resolveRec(idIn);
    if (!rec) throw makeHttpError(404, "chat no encontrado");
    if (typeof text !== "string" || !text.trim()) throw makeHttpError(400, "texto vacío");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > ACP_MAX_PROMPT_BYTES) {
      throw makeHttpError(413, "mensaje demasiado grande");
    }
    if (rec.phase !== "ready" || !rec.child) {
      throw makeHttpError(
        409,
        rec.phase === "loading" || rec.phase === "starting"
          ? "chat cargando; espera a que esté listo"
          : "chat terminado; reanúdalo antes de escribir",
      );
    }
    if (rec.configPendingCount > 0) {
      throw makeHttpError(409, "hay un cambio de configuración en curso; espera a que termine");
    }
    if (rec.turnInProgress) throw makeHttpError(409, "ya hay un turno en curso");

    rec.turnInProgress = true;
    rec.turnSeq += 1;
    rec.updatedAt = Date.now();
    pushEvent(rec, { type: "user", text });
    pushEvent(rec, { type: "turn", state: "started" });
    // Nunca escribir texto del usuario en logs: solo id y longitud en bytes
    log(`acp-prompt · ${rec.id} · ${bytes}B`);

    void rpcRequest(rec, "session/prompt", {
      sessionId: rec.agentSessionId,
      prompt: [{ type: "text", text }],
    })
      .then((result) => {
        rec.turnInProgress = false;
        rec.updatedAt = Date.now();
        if (rec.phase === "ready") persist();
        pushEvent(rec, {
          type: "turn",
          state: "ended",
          ...(result?.stopReason ? { stopReason: result.stopReason } : {}),
        });
      })
      .catch((err) => {
        rec.turnInProgress = false;
        rec.updatedAt = Date.now();
        pushEvent(rec, {
          type: "turn",
          state: "failed",
          message: err?.message || "error en el turno",
        });
      });

    return { ok: true, id: rec.id };
  }

  function cancel(idIn) {
    const rec = resolveRec(idIn);
    if (!rec) throw makeHttpError(404, "chat no encontrado");
    if (rec.phase !== "ready" || !rec.child || !rec.agentSessionId) {
      throw makeHttpError(409, "el chat no está listo");
    }
    if (!rec.turnInProgress) return { ok: true, active: false };
    rpcNotify(rec, "session/cancel", { sessionId: rec.agentSessionId });
    log(`acp-cancel · ${rec.id}`);
    return { ok: true, active: true };
  }

  function answerPermission(idIn, requestId, optionId) {
    const rec = resolveRec(idIn);
    if (!rec) throw makeHttpError(404, "chat no encontrado");
    if (rec.phase !== "ready" || !rec.child) {
      throw makeHttpError(409, "el chat no está listo");
    }
    const reqKey = String(requestId ?? "");
    const optKey = String(optionId ?? "");
    if (rec.expiredPermissionIds.has(reqKey)) {
      throw makeHttpError(409, "permiso ya respondido o expirado");
    }
    const waiter = rec.permissionWaiters.get(reqKey);
    if (!waiter) {
      // Cualquier id público emitido previamente por este chat (incluso si salió del set acotado) devuelve 409
      if (reqKey.startsWith(`${rec.id}-g`)) {
        throw makeHttpError(409, "permiso ya respondido o expirado");
      }
      throw makeHttpError(404, "permiso desconocido");
    }
    if (waiter.child !== rec.child || waiter.childGen !== rec.childGen) {
      rec.permissionWaiters.delete(reqKey);
      recordExpiredPermission(rec, reqKey);
      throw makeHttpError(409, "permiso expirado (instancia anterior del agente)");
    }
    // Rechazar cualquier opción que no figure explícitamente en options (incluso si options está vacía)
    if (!Array.isArray(waiter.options) || !waiter.options.some((o) => o.id === optKey)) {
      throw makeHttpError(400, "opción de permiso inválida");
    }
    rec.permissionWaiters.delete(reqKey);
    recordExpiredPermission(rec, reqKey);
    sendLine(rec, {
      jsonrpc: "2.0",
      id: waiter.rpcId,
      result: { outcome: { outcome: "selected", optionId: optKey } },
    });
    rec.updatedAt = Date.now();
    pushEvent(rec, { type: "ask-closed", id: reqKey, optionId: optKey });
    log(`acp-permission · ${rec.id} · ${reqKey}=${optKey}`);
    return { ok: true };
  }

  function setConfig(idIn, configId, value) {
    const rec = resolveRec(idIn);
    if (!rec) return Promise.reject(makeHttpError(404, "chat no encontrado"));
    if (!ACP_ALLOWED_CONFIG_IDS.includes(configId)) {
      return Promise.reject(makeHttpError(400, `configId inválido (${ACP_ALLOWED_CONFIG_IDS.join(" | ")})`));
    }
    if (typeof value !== "string" || !value.trim()) {
      return Promise.reject(makeHttpError(400, "value requerido"));
    }
    if (!isRecordCurrent(rec, "ready") || !rec.child || !rec.agentSessionId) {
      return Promise.reject(makeHttpError(409, "el chat no está listo para cambiar configuración"));
    }
    if (rec.turnInProgress) {
      return Promise.reject(makeHttpError(409, "espera a que termine el turno actual"));
    }
    if (rec.configPendingCount >= maxPendingConfigs) {
      return Promise.reject(makeHttpError(429, `demasiados cambios de configuración pendientes (máx ${maxPendingConfigs})`));
    }

    // Reservar el chat síncronamente desde la admisión para bloquear solapamiento con prompt
    rec.configPendingCount += 1;
    const task = async () => {
      try {
        if (!isRecordCurrent(rec, "ready") || !rec.child || !rec.agentSessionId) {
          throw makeHttpError(409, "el chat no está listo para cambiar configuración");
        }
        if (rec.turnInProgress) {
          throw makeHttpError(409, "espera a que termine el turno actual");
        }
        const opt = rec.meta.configOptions.find((o) => o.id === configId);
        if (!opt || !opt.options.some((c) => c.value === value)) {
          throw makeHttpError(400, "valor de configuración no disponible para este chat");
        }
        const child = rec.child;
        const useSetModel = configId === "model" && rec.meta.modelMethod === "set_model";
        const res = useSetModel
          ? await rpcRequest(
              rec,
              "session/set_model",
              { sessionId: rec.agentSessionId, modelId: value },
              initTimeoutMs,
            )
          : await rpcRequest(
              rec,
              "session/set_config_option",
              { sessionId: rec.agentSessionId, configId, value },
              initTimeoutMs,
            );
        if (!isRecordCurrent(rec, "ready") || rec.child !== child) {
          throw makeHttpError(409, "el chat cambió de estado durante la actualización");
        }
        if (Array.isArray(res?.configOptions)) {
          applyConfigOptions(rec, res.configOptions, "set_config_option");
        } else {
          applySingleConfigValue(rec, configId, value);
        }
        rec.updatedAt = Date.now();
        pushEvent(rec, buildSessionEvent(rec));
        log(`acp-config · ${rec.id} · ${configId}=${value}`);
        return {
          ok: true,
          id: rec.id,
          model: rec.meta.model,
          mode: rec.meta.mode,
          effort: rec.meta.effort,
          configOptions: rec.meta.configOptions,
        };
      } finally {
        rec.configPendingCount = Math.max(0, rec.configPendingCount - 1);
      }
    };

    const next = rec.configQueue.then(task, task);
    rec.configQueue = next.catch(() => {});
    return next;
  }

  function subscribe(idIn, { write, end, onClose, isSlow } = {}) {
    const rec = resolveRec(idIn);
    if (!rec) return null;

    let keepalive = null;
    const sub = {
      write,
      end,
      isSlow,
      cleanup: () => {
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = null;
        }
        rec.subscribers.delete(sub);
      },
    };
    rec.subscribers.add(sub);

    const safeWrite = (chunk) => {
      if (sub.isSlow?.()) {
        dropSubscriber(rec, sub);
        return false;
      }
      try {
        const ok = sub.write(chunk);
        if (ok === false && sub.isSlow?.()) {
          dropSubscriber(rec, sub);
          return false;
        }
        return true;
      } catch {
        dropSubscriber(rec, sub);
        return false;
      }
    };

    const needSyntheticSession = rec.evicted || rec.history.length === 0;
    if (needSyntheticSession) {
      if (!safeWrite(`data: ${JSON.stringify({ ...buildSessionEvent(rec), ts: rec.updatedAt })}\n\n`)) return () => {};
      if (rec.title && !safeWrite(`data: ${JSON.stringify({ type: "title", title: rec.title, ts: rec.updatedAt })}\n\n`)) return () => {};
      if (rec.usage && !safeWrite(`data: ${JSON.stringify({ type: "usage", ...rec.usage, ts: rec.updatedAt })}\n\n`)) return () => {};
    }

    for (const item of rec.history) {
      if (!safeWrite(`data: ${JSON.stringify(item.entry)}\n\n`)) return () => {};
    }

    if (rec.evicted && rec.permissionWaiters.size > 0) {
      for (const [publicId, w] of rec.permissionWaiters.entries()) {
        if (rec.history.some((h) => h.entry.type === "ask" && h.entry.id === publicId)) continue;
        if (
          !safeWrite(
            `data: ${JSON.stringify({ type: "ask", id: publicId, title: w.title, options: w.options, ts: rec.updatedAt })}\n\n`,
          )
        ) {
          return () => {};
        }
      }
    }

    if ((rec.phase === "ended" || rec.phase === "closing") && !rec.history.some((h) => h.entry.type === "agent-exit")) {
      if (
        !safeWrite(
          `data: ${JSON.stringify({
            type: "agent-exit",
            code: null,
            signal: null,
            resumable: Boolean(rec.agentSessionId),
            ts: rec.endedAt || rec.updatedAt,
          })}\n\n`,
        )
      ) {
        return () => {};
      }
    }

    // Snapshot autoritativo al final del replay: garantiza que turnActive y permisos coincidan tras truncamiento
    if (!safeWrite(`data: ${JSON.stringify({ ...buildSessionEvent(rec), ts: Date.now() })}\n\n`)) return () => {};

    keepalive = setInterval(() => {
      if (!safeWrite(": keepalive\n\n")) sub.cleanup();
    }, KEEPALIVE_MS);
    keepalive.unref?.();

    onClose?.(sub.cleanup);
    return sub.cleanup;
  }

  function close(idIn) {
    const rec = resolveRec(idIn);
    if (!rec) return false;
    rec.phase = "closing";
    expirePermissions(rec, { sendCancel: true });
    rejectPendingRpc(rec, "chat cerrado");
    const child = rec.child;
    const pgid = rec.pgid || child?.pid;
    rec.stopReader?.();
    rec.stopReader = null;
    rec.child = null;
    rec.pgid = null;
    if (pgid || child) terminateGroup(pgid, child);
    pushEvent(rec, { type: "agent-exit", code: 0, signal: "SIGTERM", resumable: false });
    for (const sub of [...rec.subscribers]) {
      dropSubscriber(rec, sub);
    }
    chats.delete(rec.id);
    persist();
    log(`acp-close · ${rec.id}`);
    return true;
  }

  /** Apagado del servidor: SIGKILL síncrono a cada grupo activo Y a los grupos pendientes en periodo de gracia. */
  function closeAll() {
    for (const rec of chats.values()) {
      const wasVisible = rec.phase === "ready" || rec.phase === "ended" || rec.phase === "loading";
      rec.phase = "closing";
      expirePermissions(rec, { sendCancel: false });
      rejectPendingRpc(rec, "servidor detenido");
      const child = rec.child;
      const pgid = rec.pgid || child?.pid;
      rec.stopReader?.();
      rec.stopReader = null;
      rec.child = null;
      rec.pgid = null;
      if (pgid || child) terminateGroup(pgid, child, { forceSyncKill: true });
      if (wasVisible) {
        rec.phase = "ended";
        rec.endedAt = Date.now();
        pruneEndedState(rec);
      }
      for (const sub of [...rec.subscribers]) {
        dropSubscriber(rec, sub);
      }
    }
    // Barrer todos los grupos que ya estaban en periodo de gracia (independiente de chats)
    for (const [pgid, entry] of [...pendingGroups.entries()]) {
      terminateGroup(pgid, entry.child, { forceSyncKill: true });
    }
    persist();
  }

  function list() {
    return [...chats.values()]
      .filter((c) => c.phase !== "starting" && c.phase !== "closing")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(summarize);
  }

  function get(idIn) {
    const rec = resolveRec(idIn);
    if (!rec || rec.phase === "starting" || rec.phase === "closing") return null;
    return summarize(rec);
  }

  function has(idIn) {
    return get(idIn) !== null;
  }

  function availableAgents() {
    return detectAcpChatAgents((_bin, id) => {
      const def = getAcpChatAgent(id);
      return def ? resolveAgentBin(def) : null;
    });
  }

  function isAvailable(agentId = DEFAULT_ACP_CHAT_AGENT) {
    const def = getAcpChatAgent(agentId);
    return def ? Boolean(resolveAgentBin(def)) : false;
  }

  /** Inserta las sesiones ACP en la fila correspondiente de cada agente registrado en /api/agents sin tocar heurísticas. */
  function applyTo(rows) {
    if (!Array.isArray(rows)) return rows;
    const listNow = list();
    return rows.map((row) => {
      const agentDef = getAcpChatAgent(row?.id);
      if (!agentDef) return row;
      const available = isAvailable(agentDef.id);
      const agentChats = listNow.filter((c) => c.agent === agentDef.id);
      const panes = agentChats.map((c) => ({
        paneId: c.paneId,
        backend: "acp",
        agent: c.agent,
        alwaysApprove: c.alwaysApprove,
        cwd: c.cwd,
        label: c.label,
        window: "acp",
        title: c.ended
          ? `${c.title ? `${c.title} · ` : ""}${c.resumable ? "ended · se puede reanudar" : "ended"}`
          : c.title || "",
        status: c.status,
        waiting: c.status === "blocked",
        activeMs: c.updatedAt,
        killable: true,
        statusSource: "acp",
        statusRule: c.ended ? "acp_ended_resumable" : `acp_${c.status}`,
        ...(c.resumable ? { resumable: true } : {}),
      }));
      const anyLive = agentChats.some((c) => !c.ended);
      const anyWaiting = panes.some((p) => p.waiting);
      return {
        ...row,
        acpChat: available,
        running: Boolean(row.running || anyLive),
        waiting: Boolean(row.waiting || anyWaiting),
        panes: [...(row.panes || []), ...panes],
      };
    });
  }

  return {
    isAvailable,
    availableAgents,
    start,
    resume,
    list,
    get,
    has,
    subscribe,
    prompt,
    cancel,
    answerPermission,
    setConfig,
    close,
    closeAll,
    applyTo,
  };
}
