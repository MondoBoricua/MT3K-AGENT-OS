/**
 * Registro cerrado de agentes de chat ACP soportados por el panel.
 * Ningún argumento ni binario procede del cliente: el cliente solo envía un id validado aquí.
 */
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";

export const DEFAULT_ACP_CHAT_AGENT = "opencode";
const WIN32_BIN_EXTS = Object.freeze([".exe", ".cmd", ".ps1", ".bat"]);

export const ACP_CHAT_AGENTS = Object.freeze({
  opencode: Object.freeze({
    id: "opencode",
    label: "OpenCode",
    bin: "opencode",
    args: Object.freeze(["acp"]),
    alwaysApprove: false,
    notInstalledErr: "OpenCode no está instalado en este host",
  }),
  grok: Object.freeze({
    id: "grok",
    label: "Grok Build",
    bin: "grok",
    // Decisión de producto: Grok chat corre SIEMPRE con --always-approve, sin opción para desactivarlo.
    args: Object.freeze(["agent", "--always-approve", "stdio"]),
    alwaysApprove: true,
    notInstalledErr: "Grok no está instalado en este host",
  }),
});

export const ACP_CHAT_AGENT_IDS = Object.freeze(Object.keys(ACP_CHAT_AGENTS));

/** Devuelve la definición exacta para un id conocido o null (sin fallback). */
export function getAcpChatAgent(id) {
  if (typeof id !== "string") return null;
  return Object.prototype.hasOwnProperty.call(ACP_CHAT_AGENTS, id)
    ? ACP_CHAT_AGENTS[id]
    : null;
}

/**
 * Resuelve el agente pedido por el cliente:
 * - undefined o null → opencode (compatibilidad con clientes antiguos)
 * - id registrado → su definición inmutable
 * - cualquier otro valor (incluyendo "" o tipos no string) → null (400)
 */
export function resolveAcpChatAgent(rawAgent) {
  if (rawAgent === undefined || rawAgent === null) {
    return ACP_CHAT_AGENTS[DEFAULT_ACP_CHAT_AGENT];
  }
  return getAcpChatAgent(rawAgent);
}

function orderedExtsForPlatform(exts, platform) {
  const list = Array.isArray(exts) ? exts : [""];
  if (platform !== "win32") return list;
  const filtered = list.filter(
    (e) => typeof e === "string" && e.length > 0 && WIN32_BIN_EXTS.includes(e.toLowerCase()),
  );
  const base = filtered.length > 0 ? filtered : [...WIN32_BIN_EXTS];
  const exe = base.filter((e) => e.toLowerCase() === ".exe");
  const rest = base.filter((e) => e.toLowerCase() !== ".exe");
  return [...exe, ...rest];
}

/** Comprueba que una ruta sea absoluta, apunte a un archivo regular (siguiendo symlinks) y sea ejecutable. */
export function isExecutableAbsPath(candidate, { platform = process.platform } = {}) {
  if (typeof candidate !== "string" || !candidate || !isAbsolute(candidate)) return false;
  if (platform === "win32") {
    const ext = extname(candidate).toLowerCase();
    if (!ext || !WIN32_BIN_EXTS.includes(ext)) return false;
  }
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform !== "win32") accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Busca un binario por nombre solo en directorios absolutos y devuelve una ruta absoluta ejecutable o null. */
export function findExecutableAbsBin(name, dirs, exts = [""], { platform = process.platform } = {}) {
  if (typeof name !== "string" || !name || !Array.isArray(dirs)) return null;
  const probeExts = orderedExtsForPlatform(exts, platform);
  for (const dir of dirs) {
    if (typeof dir !== "string" || !dir || !isAbsolute(dir)) continue;
    for (const ext of probeExts) {
      const candidate = join(dir, name + ext);
      if (isExecutableAbsPath(candidate, { platform })) return candidate;
    }
  }
  return null;
}

/** Devuelve la disponibilidad de cada agente registrado usando el resolvedor de binarios del host. */
export function detectAcpChatAgents(resolveBin) {
  return ACP_CHAT_AGENT_IDS.map((id) => {
    const def = ACP_CHAT_AGENTS[id];
    const available = Boolean(resolveBin?.(def.bin, def.id));
    return {
      id: def.id,
      label: def.label,
      available,
      alwaysApprove: def.alwaysApprove,
    };
  });
}
