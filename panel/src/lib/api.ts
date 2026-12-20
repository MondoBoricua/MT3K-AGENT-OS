import type { GitRefs } from "./terminal-links";
import type { UsageReport } from "./usage";
import { buildPaneLivePath } from "./live-fit.ts";
export interface SkillRow { name: string; slug: string; description: string }
export interface LogEntry { date: string; content: string }
export interface PaneRef {
  paneId: string;
  label: string;
  window: string;
  cwd: string;
  name?: string;
  title?: string;
  activeMs?: number;
  waiting?: boolean;
  status?: "working" | "blocked" | "idle" | "done";
  turn?: number; // contador de turnos (solo terminales de Herdr)
  parentPaneId?: string; // terminal padre en Herdr (`hc:…`); mismo espacio de ids que paneId
  statusRule?: string;
  statusSource?: "manifest" | "heuristic" | "herdr" | "acp";
  backend?: "herdr" | "acp"; // ausente = tmux
  agent?: string; // agente ACP (opencode | grok)
  alwaysApprove?: boolean; // chat ACP con --always-approve
  killable?: boolean; // terminales de Herdr que abrió el panel o chats ACP
  resumable?: boolean; // chat ACP terminado que se puede reanudar con session/load
}
export type PaneEvent = string | { from: number; lines: string[] };
export type AdapterCapability = { supported: boolean; reason?: string };
export type AgentAdapterCapabilities = {
  discover: AdapterCapability; status: AdapterCapability; launch: AdapterCapability; view: AdapterCapability;
  send: AdapterCapability; keys: AdapterCapability; resume: AdapterCapability; kill: AdapterCapability;
};
export interface AgentRow {
  id: string; name: string; online: boolean; running: boolean; launchable?: boolean; waiting?: boolean; host?: string;
  panes?: PaneRef[]; webPort?: number; webTls?: boolean; webOff?: boolean; url?: string; logo?: string;
  adapter?: string; adapterVersion?: number; capabilities?: AgentAdapterCapabilities;
  acpChat?: boolean;
}
// unique key for an agent across federated hosts (same CLI can exist on several machines)
export const agentKey = (a: Pick<AgentRow, "id" | "host">) => `${a.host ?? "local"}:${a.id}`;
// tmux-touching endpoints ride ?host= so the server proxies them to the right federated panel
const hostQ = (host?: string) => (host ? `?host=${encodeURIComponent(host)}` : "");
const hostAmp = (host?: string) => (host ? `&host=${encodeURIComponent(host)}` : "");

// optional bearer token (only needed when the server runs with MT3K_TOKEN set)
export const getToken = () => localStorage.getItem("mt3k.token") ?? "";
export const setToken = (t: string) => localStorage.setItem("mt3k.token", t);
// a paired device's own token (see lib/pairing.ts): never placed in a URL, and limited to this host
export const isDeviceToken = (t: string = getToken()) => t.startsWith("mt3k_dev_");
export const authHeaders = (): Record<string, string> => (getToken() ? { authorization: `Bearer ${getToken()}` } : {});
const notifyUnauthorized = (r: Response) => { if (r.status === 401) window.dispatchEvent(new Event("mt3k:unauthorized")); };

async function jget<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const r = await fetch(url, { headers: authHeaders(), signal });
    if (!r.ok) { notifyUnauthorized(r); return null; }
    return (await r.json()) as T;
  } catch {
    return null;
  }
}
async function jpost<T>(url: string, body: unknown): Promise<T | null> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
    if (!r.ok) notifyUnauthorized(r);
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

export const getSkills = () => jget<{ skills: SkillRow[] }>("/api/skills");
export const getAgents = (signal?: AbortSignal) => jget<{ agents: AgentRow[]; herdrLive?: boolean }>("/api/agents", signal);
// `days` = only the newest N daily logs (the full history is over a megabyte); an older server ignores it and sends all
export const getLogs = (days?: number) => jget<{ logs: LogEntry[] }>(`/api/logs${days ? `?days=${days}` : ""}`);
// quota per agent account on this host; `fresh` asks the server to measure again (it keeps a floor between runs)
export const getUsage = (fresh = false) => jget<UsageReport>(`/api/usage${fresh ? "?fresh=1" : ""}`);
export const askQuery = (projectId: string, q: string) => jpost<{ ok: boolean; answer: string }>("/api/query", { projectId, q });
export const getHistory = (id: string, host: string | undefined, after: string, signal: AbortSignal) =>
  jget<unknown>(
    `/api/chat?id=${encodeURIComponent(id)}${hostAmp(host)}&after=${encodeURIComponent(after)}`, signal);
export const sendToPane = async (paneId: string, text: string, enter = true, host?: string) => {
  const result = await jpost<{ ok: boolean; paneId?: string; err?: string }>(`/api/send${hostQ(host)}`, { paneId, text, enter });
  if (result?.ok && enter) window.dispatchEvent(new CustomEvent("pane-sent", { detail: { paneId, text, host } }));
  return result;
};
export const getPane = (paneId: string, host?: string, screenOnly = false) => jget<{ ok: boolean; content: string; styled?: boolean; alternate?: boolean; mouse_sgr?: boolean; tui_wheel?: boolean }>(`/api/pane?id=${encodeURIComponent(paneId)}${host ? `&host=${encodeURIComponent(host)}` : ""}${screenOnly ? "&screen=1" : ""}`);
export const sendKey = (paneId: string, key: string, host?: string) => jpost<{ ok: boolean; paneId?: string; key?: string; err?: string }>(`/api/key${hostQ(host)}`, { paneId, key });
export type PaneSettingKind = "model" | "effort";
type PaneSettingReply = { ok: boolean; value?: string; options?: string[]; err?: string };
export const paneSetting = (paneId: string, kind: PaneSettingKind, value: string, host?: string) =>
  jpost<PaneSettingReply>(`/api/pane-setting${hostQ(host)}`, { paneId, kind, value });
export const killPane = (paneId: string, host?: string, force?: boolean) =>
  jpost<{ ok: boolean; err?: string; needsConfirm?: boolean }>(`/api/kill${hostQ(host)}`, force === true ? { paneId, force: true } : { paneId });
export const launchAgent = (agentId: string, opts: { projectId?: string; cwd?: string; create?: boolean; firstPrompt?: string; host?: string; fresh?: boolean }) => {
  const { host, ...rest } = opts;
  return jpost<{ ok: boolean; paneId?: string; label?: string; session?: string; cwd?: string; err?: string; missingDir?: boolean; resumed?: boolean; reason?: string; fallback?: string; backend?: "herdr"; killable?: boolean; warning?: string }>(`/api/launch${hostQ(host)}`, { agentId, ...rest });
};
export const resumableFor = (agentId: string, opts: { projectId?: string; cwd?: string; host?: string }) => {
  const { host, ...target } = opts;
  const params = new URLSearchParams({ agentId });
  if (target.projectId) params.set("projectId", target.projectId);
  if (target.cwd) params.set("cwd", target.cwd);
  return jget<{ ok: boolean; cwd?: string; resumable: boolean; alreadyOpen?: boolean; hasHistory?: boolean; reason: string }>(`/api/resumable${hostQ(host)}${host ? "&" : "?"}${params}`);
};
export const broadcast = (text: string, cwdPrefix?: string) => jpost<{ ok: boolean; sent?: number; err?: string }>("/api/broadcast", { text, cwdPrefix });
// upload a screenshot/image/PDF → the target host saves it under data/uploads/ and returns the
// absolute path, which agent CLIs (claude/codex/…) can read when the path is pasted to them.
// The File streams as raw bytes (no FileReader/base64) so big files don't blow browser memory.
export const UPLOAD_MAX_MB = 500;
async function rawUpload<T>(url: string, file: Blob): Promise<T | null> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/octet-stream", ...authHeaders() }, body: file });
    if (!r.ok) notifyUnauthorized(r);
    return (await r.json()) as T;
  } catch {
    return null;
  }
}
export const uploadFile = (name: string, file: Blob, host?: string) =>
  rawUpload<{ ok: boolean; path?: string; err?: string }>(`/api/upload?name=${encodeURIComponent(name)}${hostAmp(host)}`, file);
// grow a detached tmux window to the viewer's width so the CLI reflows (server is grow-only
// and skips windows with a real terminal attached)
export const paneResize = (paneId: string, cols: number, rows: number, host?: string) =>
  jpost<{ ok: boolean; cols?: number; rows?: number; skipped?: string; err?: string }>(`/api/pane-resize${hostQ(host)}`, { paneId, cols, rows });
export const setPaneLabel = (paneId: string, name: string, host?: string) =>
  jpost<{ ok: boolean; key?: string; name?: string; err?: string }>(`/api/pane-label${hostQ(host)}`, { paneId, name });

export interface RestoreMissingItem {
  agentId: string;
  agentName: string;
  cwd: string;
  sessionName?: string;
  name?: string;
  missingSince?: string;
  /** two different agents claim this session and no panel launch says which: never auto-relaunched */
  ambiguous?: boolean;
  claimants?: string[];
  resumable: boolean;
  reason: string;
}
export interface RestoreState {
  ok: boolean;
  savedAt: string | null;
  missing: RestoreMissingItem[];
  present: number;
}
export interface RestoreResultItem {
  agentId: string;
  cwd: string;
  sessionName?: string;
  name?: string;
  ok: boolean;
  paneId?: string;
  resumed?: boolean;
  reason?: string;
  err?: string;
}
export const getRestore = () => jget<RestoreState>("/api/restore");
export const restoreSessions = (opts: {
  all?: boolean;
  items?: { agentId: string; cwd: string; sessionName?: string }[];
  dismiss?: string[];
  dismissAll?: boolean;
}) =>
  jpost<{ ok: boolean; results?: RestoreResultItem[]; dismissed?: number; missing?: number; err?: string }>("/api/restore", opts);
export const getRestoreConfig = () => jget<{ ok: boolean; auto: boolean }>("/api/restore-config");
export const setRestoreConfig = (auto: boolean) =>
  jpost<{ ok: boolean; auto: boolean; err?: string }>("/api/restore-config", { auto });
export type LaunchBackend = "tmux" | "herdr";
export type LaunchBackendState = { ok: boolean; backend: LaunchBackend; explicit?: boolean; herdr: { installed: boolean; running: boolean; app: boolean }; err?: string };
// dónde abre sesiones NUEVAS el host LOCAL (los hosts federados siguen su propio ajuste)
export const getLaunchBackend = () => jget<LaunchBackendState>("/api/launch-backend");
export const setLaunchBackend = (backend: LaunchBackend) => jpost<{ ok: boolean; backend?: LaunchBackend; err?: string }>("/api/launch-backend", { backend });
export type NetworkScope = "lan" | "local";
export interface NetworkState {
  ok: boolean;
  scope: NetworkScope;
  forced: boolean;
  canChange: boolean;
  tokenSet: boolean;
  urls: string[];
  err?: string;
}
export const getNetwork = () => jget<NetworkState>("/api/network");

// ── paired devices ──
export type DeviceScope = "read" | "run" | "terminal" | "detail";
export interface DeviceGate { required: boolean; tokenSet: boolean; effective: boolean }
export interface PairedDevice { id: string; label: string; scopes: DeviceScope[]; createdAt: number; lastSeenAt: number }
export interface PairingOffer { id: string; label: string; scopes: DeviceScope[]; createdAt: number; expiresAt: number; code?: string }
export interface DevicesState { ok: boolean; devices?: PairedDevice[]; pairings?: PairingOffer[]; gate?: DeviceGate; canChangeGate?: boolean; err?: string; code?: string }
export interface WhoAmI { ok: boolean; kind: "open" | "trusted" | "owner" | "device"; local: boolean; canManage: boolean; scopes: DeviceScope[] | null; gate: DeviceGate }
type DeviceReply = { ok: boolean; err?: string; code?: string };
export const whoAmI = () => jget<WhoAmI>("/api/whoami");
export const getDevices = async (): Promise<DevicesState | null> => {
  try { return (await (await fetch("/api/devices", { headers: authHeaders() })).json()) as DevicesState; } catch { return null; }
};
export const createPairing = (scopes: DeviceScope[], label: string) => jpost<DeviceReply & { pairing?: PairingOffer }>("/api/devices/pairing", { scopes, label });
export const cancelPairing = (id: string) => jpost<DeviceReply>("/api/devices/cancel", { id });
export const setDeviceScopes = (id: string, scopes: DeviceScope[]) => jpost<DeviceReply>("/api/devices/scopes", { id, scopes });
export const revokeDevice = (id: string) => jpost<DeviceReply>("/api/devices/revoke", { id });
export const setDeviceGate = (required: boolean) => jpost<DeviceReply & { gate?: DeviceGate }>("/api/devices/gate", { required });
// the code is the credential here, so no stored token goes along
export const redeemPairing = async (code: string, label: string): Promise<DeviceReply & { token?: string; scopes?: DeviceScope[] }> => {
  try {
    const r = await fetch("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, label }) });
    return (await r.json()) as DeviceReply & { token?: string; scopes?: DeviceScope[] };
  } catch {
    return { ok: false, err: "no se pudo contactar con el panel" };
  }
};
// single-use, 30-second ticket for one EventSource (which cannot send headers)
export const streamTicket = async (resource: string): Promise<string | null> =>
  (await jpost<{ ok: boolean; ticket?: string }>("/api/ticket", { resource }))?.ticket ?? null;
export const setNetwork = (scope: NetworkScope) => jpost<{ ok: boolean; scope?: NetworkScope; err?: string }>("/api/network", { scope });
export const getMacros = () => jget<{ macros: string[] }>("/api/macros");
// start a web-UI agent's server on its host (federation-aware via ?host=)
export const webStart = (agentId: string, host?: string) => jpost<{ ok: boolean; already?: boolean; err?: string }>(`/api/web-start${hostQ(host)}`, { agentId });
export const webRestart = (agentId: string, host?: string) => jpost<{ ok: boolean; err?: string }>(`/api/web-restart${hostQ(host)}`, { agentId });
export const webStop = (agentId: string, host?: string) => jpost<{ ok: boolean; err?: string }>(`/api/web-stop${hostQ(host)}`, { agentId });
// fleet ops (aggregator only): push this host's server+panel build to every enabled federated host
export const updateFleet = () => jpost<{ ok: boolean; sizeKB?: number; results?: { id: string; ok: boolean; status?: number; err?: string }[]; err?: string }>("/api/update-fleet", {});
export const saveMacros = (macros: string[]) => jpost<{ ok: boolean; macros?: string[]; err?: string }>("/api/save-macros", { macros });
export interface HostVitals { cpu: number | null; mem: { total: number; free: number }; disk: { total: number; free: number } | null; gpu: { util: number; temp: number; memUsed: number; memTotal: number } | null }
export const getFleetVitals = () => jget<{ ok: boolean; hosts: { id: string; name: string; vitals: HostVitals | null }[] }>("/api/fleet-vitals");

export interface FedHost { id: string; name: string; url: string; hasToken: boolean; reachable: boolean; disabled?: boolean }
export const getHosts = () => jget<{ hosts: FedHost[] }>("/api/hosts");
export const saveHost = (h: { id?: string; name?: string; url: string; token?: string }) =>
  jpost<{ ok: boolean; id?: string; reachable?: boolean; status?: number; err?: string }>("/api/save-host", h);
export const removeHost = (id: string) => jpost<{ ok: boolean }>("/api/remove-host", { id });
export const moveHost = (id: string, dir: -1 | 1) => jpost<{ ok: boolean; err?: string }>("/api/move-host", { id, dir });
// flip a federated host on/off without deleting its config (url + token survive)
export const toggleHost = (id: string, disabled: boolean) => jpost<{ ok: boolean; disabled?: boolean; err?: string }>("/api/toggle-host", { id, disabled });
export const refreshProject = (projectId: string) => jpost<{ ok: boolean; log: string }>("/api/refresh", { projectId });

export interface DiscoverRepo { name: string; path: string; files: number }
export const discoverRepos = () => jget<{ repos: DiscoverRepo[] }>("/api/discover");
export const addProject = (path: string, name?: string) => jpost<{ ok: boolean; id: string }>("/api/add-project", { path, name });

export interface FocusProject { id: string; name: string; path: string }
export interface SystemStatus {
  agents: AgentRow[];
  projectList?: FocusProject[];
  uptimeMs: number;
  graphify: string;
  skills: number;
  projects: number;
  lastIngest: string | null;
  port: number;
  lan: string;
  herdrLive?: boolean;
}
export const getStatus = () => jget<SystemStatus>("/api/status");
export const removeProject = (id: string) => jpost<{ ok: boolean }>("/api/remove-project", { id });
export const reingest = () => jpost<{ ok: boolean }>("/api/reingest", {});

export interface SearchHit { project: string; projectName: string; id: string; label: string; community: number }
export const searchNodes = (q: string) => jget<{ results: SearchHit[] }>(`/api/search?q=${encodeURIComponent(q)}`);

// --- file browser / viewer / editor (paths are absolute on the target host; `~` expands there) ---
export interface FsEntry { name: string; dir: boolean; size: number; mtime: number }
export interface FsQuick { name: string; path: string }
export interface FsListing { ok: boolean; path: string; parent: string; home: string; quick: FsQuick[]; entries: FsEntry[]; err?: string }
export interface FsFile { ok: boolean; path: string; kind: "text" | "binary"; mime: string; content?: string; size: number; mtime: number; tooBig?: boolean; err?: string }
// fs endpoints answer 4xx WITH a JSON `err` worth showing ("esa carpeta no existe") — keep the body
async function jgetLoose<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const r = await fetch(url, { headers: authHeaders(), signal });
    if (!r.ok) notifyUnauthorized(r);
    return (await r.json()) as T;
  } catch {
    return null;
  }
}
export const fsList = (path: string, host?: string, signal?: AbortSignal) => jgetLoose<FsListing>(`/api/fs/list?path=${encodeURIComponent(path)}${hostAmp(host)}`, signal);
export const fsRead = (path: string, host?: string, signal?: AbortSignal) => jgetLoose<FsFile>(`/api/fs/read?path=${encodeURIComponent(path)}${hostAmp(host)}`, signal);
export const fsWrite = (path: string, content: string, expectMtime?: number, host?: string) =>
  jpost<{ ok: boolean; mtime?: number; conflict?: boolean; err?: string }>(`/api/fs/write${hostQ(host)}`, { path, content, expectMtime });
// <img>/<iframe>/<audio> can't send headers → the token rides the query string (same as SSE)
export const fsRawUrl = (path: string, host?: string) =>
  `/api/fs/raw?path=${encodeURIComponent(path)}${hostAmp(host)}${getToken() && !isDeviceToken() ? `&t=${encodeURIComponent(getToken())}` : ""}`;
export const fsUpload = (dir: string, name: string, file: Blob, overwrite = false, host?: string) =>
  rawUpload<{ ok: boolean; path?: string; exists?: boolean; err?: string }>(
    `/api/fs/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}${overwrite ? "&overwrite=1" : ""}${hostAmp(host)}`, file);
export const fsMove = (from: string, to: string, overwrite = false, host?: string) =>
  jpost<{ ok: boolean; path?: string; exists?: boolean; err?: string }>(`/api/fs/move${hostQ(host)}`, { from, to, overwrite });
export const fsDelete = (path: string, host?: string) =>
  jpost<{ ok: boolean; err?: string }>(`/api/fs/delete${hostQ(host)}`, { path });
// read-only branch list for a pane's repo; null on any failure (the viewer then just has no branch links)
export const getGitRefs = (cwd: string, host?: string) => jget<GitRefs>(`/api/git/refs?cwd=${encodeURIComponent(cwd)}${hostAmp(host)}`);

// --- ACP chat sessions (multi-agent: OpenCode, Grok Build) ---
export interface AcpChatAgentInfo {
  id: string;
  label: string;
  available: boolean;
  alwaysApprove: boolean;
}

export interface AcpChatSummary {
  id: string;
  paneId: string;
  agent?: string;
  alwaysApprove?: boolean;
  backend: "acp";
  cwd: string;
  title: string;
  label: string;
  status: "working" | "blocked" | "idle" | "done";
  statusSource: "acp";
  ended: boolean;
  resumable: boolean;
  model: string;
  mode: string;
  effort: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
}

export const listAcpChats = (host?: string) =>
  jget<{ ok: boolean; available: boolean; agents?: AcpChatAgentInfo[]; chats: AcpChatSummary[] }>(`/api/chats${hostQ(host)}`);

export const startAcpChat = (opts: { projectId?: string; cwd?: string; create?: boolean; agent?: string; host?: string }) => {
  const { host, ...rest } = opts;
  return jpost<{ ok: boolean; chat?: AcpChatSummary; err?: string; missingDir?: boolean }>(`/api/chat-start${hostQ(host)}`, rest);
};

export const resumeAcpChat = (id: string, host?: string) =>
  jpost<{ ok: boolean; resumed?: boolean; alreadyLive?: boolean; chat?: AcpChatSummary; err?: string }>(`/api/chat-resume${hostQ(host)}`, { id });

export const sendAcpPrompt = (id: string, text: string, host?: string) =>
  jpost<{ ok: boolean; id?: string; err?: string }>(`/api/chat-prompt${hostQ(host)}`, { id, text });

export const cancelAcpChat = (id: string, host?: string) =>
  jpost<{ ok: boolean; active?: boolean; err?: string }>(`/api/chat-cancel${hostQ(host)}`, { id });

export const answerAcpPermission = (id: string, requestId: string, optionId: string, host?: string) =>
  jpost<{ ok: boolean; err?: string }>(`/api/chat-permission${hostQ(host)}`, { id, requestId, optionId });

export const setAcpConfig = (id: string, configId: "model" | "mode" | "effort" | "reasoning_effort", value: string, host?: string) =>
  jpost<{ ok: boolean; model?: string; mode?: string; effort?: string; err?: string }>(`/api/chat-config${hostQ(host)}`, { id, configId, value });

export const closeAcpChat = (id: string, host?: string) =>
  jpost<{ ok: boolean; err?: string }>(`/api/chat-close${hostQ(host)}`, { id });

export const acpEventsUrl = (id: string, host?: string) => {
  const t = getToken();
  const tokenQ = t && !isDeviceToken(t) ? `&t=${encodeURIComponent(t)}` : "";
  return `/api/chat-events?id=${encodeURIComponent(id)}${hostAmp(host)}${tokenQ}`;
};

// --- Herdr Core live terminal stream (local hc:<addr> only) ---
export const paneLiveUrl = (
  paneId: string,
  mode: "observe" | "interactive",
  images = false,
  fit = false,
  autoFitToken: string | null = null,
) => {
  const t = getToken();
  return buildPaneLivePath({
    paneId,
    mode,
    images,
    fit,
    autoFitToken,
    token: t && !isDeviceToken(t) ? t : undefined,
  });
};

export const sendLiveInput = (sid: string, dataB64: string) =>
  jpost<{ ok: boolean; bytes?: number; err?: string; code?: string }>("/api/pane-live-input", { sid, dataB64 });

export type LiveResizeResponse = {
  status: number;
  ok: boolean;
  cols?: number;
  rows?: number;
  queued?: boolean;
  err?: string;
  code?: string;
};

export async function sendLiveResize(sid: string, cols: number, rows: number): Promise<LiveResizeResponse | null> {
  try {
    const r = await fetch("/api/pane-live-resize", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ sid, cols, rows }),
    });
    if (!r.ok) notifyUnauthorized(r);
    const body = (await r.json().catch(() => ({}))) as Partial<LiveResizeResponse>;
    return { status: r.status, ok: Boolean(r.ok && body.ok), ...body };
  } catch {
    return null;
  }
}
