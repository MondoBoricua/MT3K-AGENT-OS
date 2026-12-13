import type { AgentRow, PaneRef } from "./api.ts";
import { agentKey } from "./api.ts";
import { paneStatus, type PaneStatus } from "./pane-status.ts";

export const AGENTS_SPACES_SEL_KEY = "mt3k.agentsSpacesSel";

export function formatAgo(activeMs: number | undefined, nowMs: number): string {
  if (activeMs === undefined || !Number.isFinite(activeMs) || activeMs <= 0 || !Number.isFinite(nowMs)) return "";
  const elapsed = nowMs - activeMs;
  if (elapsed < -60_000) return "";
  if (elapsed < 60_000) return "ahora";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}

export type SpaceSession = { agent: AgentRow; pane: PaneRef };

/** Sesión en la lista con sangría de árbol (0 = raíz, máx. 2) */
export type NestedSpaceSession = SpaceSession & { nestDepth: number };

/** Clave única por host + pane (evita emparejar `t1` local con `t1` remoto) */
export function sessionHostPaneKey(agent: Pick<AgentRow, "host">, paneId: string): string {
  return `${hostKeyOf(agent)}|${paneId}`;
}

export function sessionKey(s: SpaceSession): string {
  return sessionHostPaneKey(s.agent, s.pane.paneId);
}

export type SpaceFolder = {
  cwd: string;
  basename: string;
  sessions: readonly SpaceSession[];
  hasBlocked: boolean;
};

export type SpaceHostGroup = {
  hostKey: string;
  hostLabel: string;
  folders: readonly SpaceFolder[];
};

// Orden global de la lista Agents (blocked primero, unknown al final)
const STATUS_RANK: Record<PaneStatus, number> = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
  unknown: 4,
};

/** Último segmento del cwd para mostrar en la fila */
export function basenamePath(cwd: string): string {
  const t = cwd.trim().replace(/\/+$/, "");
  if (!t) return cwd;
  if (t === "~") return "home";
  const i = t.lastIndexOf("/");
  return i >= 0 ? t.slice(i + 1) : t;
}

/** Clave de host federado: local sin host explícito */
export function hostKeyOf(agent: Pick<AgentRow, "host">): string {
  return agent.host ?? "local";
}

export function hostDisplayLabel(hostKey: string): string {
  return hostKey === "local" ? "This computer" : hostKey;
}

/** Inicial estable para el cuadrito de color */
export function folderInitial(basename: string): string {
  const t = basename.trim();
  if (!t) return "?";
  const first = t.match(/[\p{L}\p{N}]/u)?.[0] ?? t.charAt(0);
  return first.toUpperCase();
}

/** Color HSL estable derivado del nombre de carpeta */
export function folderAccentColor(basename: string): string {
  let h = 0;
  for (let i = 0; i < basename.length; i++) {
    h = (Math.imul(31, h) + basename.charCodeAt(i)) >>> 0;
  }
  const hue = h % 360;
  return `hsl(${hue} 38% 38%)`;
}

export function sessionDisplayName(s: SpaceSession): string {
  const base = basenamePath(s.pane.cwd);
  const named = s.pane.name?.trim();
  if (named) return named;
  if (base) return base;
  return s.agent.name;
}

export function folderLabelName(cwd: string): string {
  return basenamePath(cwd) || cwd;
}

export function folderHasBlocked(sessions: readonly SpaceSession[]): boolean {
  return sessions.some((s) => paneStatus(s.pane) === "blocked");
}

/** Orden de sesiones: estado (blocked→…) y luego nombre visible */
export function compareSessions(a: SpaceSession, b: SpaceSession): number {
  const ra = STATUS_RANK[paneStatus(a.pane)];
  const rb = STATUS_RANK[paneStatus(b.pane)];
  if (ra !== rb) return ra - rb;
  return sessionDisplayName(a).localeCompare(sessionDisplayName(b), undefined, { sensitivity: "base" });
}

export function sortSessions(sessions: readonly SpaceSession[]): SpaceSession[] {
  return [...sessions].sort(compareSessions);
}

export function flattenSessions(agents: readonly AgentRow[]): SpaceSession[] {
  const out: SpaceSession[] = [];
  for (const agent of agents) {
    for (const pane of agent.panes ?? []) {
      out.push({ agent, pane });
    }
  }
  return sortSessions(out);
}

function folderKey(cwd: string): string {
  return cwd;
}

/** Agrupa carpetas por máquina (host) para la columna Spaces */
export function buildHostGroups(agents: readonly AgentRow[]): SpaceHostGroup[] {
  const byHost = new Map<string, Map<string, SpaceSession[]>>();

  for (const agent of agents) {
    const hk = hostKeyOf(agent);
    const hostMap = byHost.get(hk) ?? new Map<string, SpaceSession[]>();
    if (!byHost.has(hk)) byHost.set(hk, hostMap);
    for (const pane of agent.panes ?? []) {
      const fk = folderKey(pane.cwd);
      const list = hostMap.get(fk) ?? [];
      list.push({ agent, pane });
      hostMap.set(fk, list);
    }
  }

  const hostKeys = [...byHost.keys()].sort((a, b) => {
    if (a === "local") return -1;
    if (b === "local") return 1;
    return a.localeCompare(b, undefined, { sensitivity: "base" });
  });

  return hostKeys.map((hk) => {
    const hostMap = byHost.get(hk)!;
    const cwdKeys = [...hostMap.keys()].sort((a, b) =>
      folderLabelName(a).localeCompare(folderLabelName(b), undefined, { sensitivity: "base" }),
    );
    const folders: SpaceFolder[] = cwdKeys.map((cwd) => {
      const sessions = sortSessions(hostMap.get(cwd)!);
      const base = folderLabelName(cwd);
      return { cwd, basename: base, sessions, hasBlocked: folderHasBlocked(sessions) };
    });
    return { hostKey: hk, hostLabel: hostDisplayLabel(hk), folders };
  });
}

export type StatusGroup = {
  status: PaneStatus;
  title: string;
  sessions: readonly NestedSpaceSession[];
};

const GROUP_TITLE: Record<PaneStatus, string> = {
  blocked: "Esperando",
  done: "Terminados",
  working: "Trabajando",
  idle: "Idle",
  unknown: "Sin estado",
};

const GROUP_ORDER: PaneStatus[] = ["blocked", "working", "done", "idle", "unknown"];

/** Mapa hijo → padre inmediato; ciclos y auto-padre → sin padre */
export function resolveParentKeys(sessions: readonly SpaceSession[]): Map<string, string | null> {
  const byPaneIdOnHost = new Map<string, SpaceSession>();
  for (const s of sessions) {
    byPaneIdOnHost.set(`${hostKeyOf(s.agent)}|${s.pane.paneId}`, s);
  }
  const parentOf = new Map<string, string | null>();
  for (const s of sessions) {
    const key = sessionKey(s);
    const raw = s.pane.parentPaneId?.trim();
    if (!raw || raw === s.pane.paneId) {
      parentOf.set(key, null);
      continue;
    }
    const parentKey = `${hostKeyOf(s.agent)}|${raw}`;
    const hit = byPaneIdOnHost.get(parentKey);
    parentOf.set(key, hit ? sessionKey(hit) : null);
  }
  const stable = new Map<string, string | null>();
  for (const s of sessions) {
    const key = sessionKey(s);
    const immediate = parentOf.get(key) ?? null;
    if (!immediate) {
      stable.set(key, null);
      continue;
    }
    const seen = new Set<string>([key]);
    let cur: string | null = immediate;
    let cycle = false;
    while (cur) {
      if (seen.has(cur)) {
        cycle = true;
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    stable.set(key, cycle ? null : immediate);
  }
  return stable;
}

/** Estado del grupo de la lista: el del ancestro raíz si está anidado; si no, el propio */
export function statusForSessionList(
  s: SpaceSession,
  parentKeys: Map<string, string | null>,
  byKey: ReadonlyMap<string, SpaceSession>,
): PaneStatus {
  let key = sessionKey(s);
  let root: SpaceSession = s;
  const seen = new Set<string>([key]);
  for (;;) {
    const pk = parentKeys.get(key) ?? null;
    if (!pk || !byKey.has(pk) || seen.has(pk)) break;
    seen.add(pk);
    root = byKey.get(pk)!;
    key = pk;
  }
  return paneStatus(root.pane);
}

/** Orden en árbol dentro de un bucket de estado (padre antes que hijos, sangría ≤ 2) */
export function orderSessionsWithNesting(
  bucket: readonly SpaceSession[],
  parentKeys: Map<string, string | null>,
): NestedSpaceSession[] {
  const keysIn = new Set(bucket.map(sessionKey));
  // Agrupamos hijos por padre una sola vez (evita escanear el bucket entero en cada visita)
  const childrenByParent = new Map<string, SpaceSession[]>();
  for (const c of bucket) {
    const pk = parentKeys.get(sessionKey(c)) ?? null;
    if (!pk) continue;
    const list = childrenByParent.get(pk) ?? [];
    list.push(c);
    childrenByParent.set(pk, list);
  }
  const roots = bucket.filter((s) => {
    const pk = parentKeys.get(sessionKey(s)) ?? null;
    return !pk || !keysIn.has(pk);
  });
  const out: NestedSpaceSession[] = [];
  const visit = (s: SpaceSession, depth: number) => {
    const d = Math.min(depth, 2);
    out.push({ ...s, nestDepth: d });
    const kids = sortSessions(childrenByParent.get(sessionKey(s)) ?? []);
    for (const child of kids) visit(child, depth + 1);
  };
  for (const root of sortSessions(roots)) visit(root, 0);
  return out;
}

/** Lista Agents: encabezados por estado; hijos bajo el grupo de estado del padre */
export function buildStatusGroups(sessions: readonly SpaceSession[]): StatusGroup[] {
  if (sessions.length === 0) return [];
  const parentKeys = resolveParentKeys(sessions);
  const byKey = new Map(sessions.map((s) => [sessionKey(s), s]));
  const buckets = new Map<PaneStatus, SpaceSession[]>();
  for (const s of sessions) {
    const st = statusForSessionList(s, parentKeys, byKey);
    const list = buckets.get(st) ?? [];
    list.push(s);
    buckets.set(st, list);
  }
  return GROUP_ORDER.filter((st) => (buckets.get(st)?.length ?? 0) > 0).map((st) => ({
    status: st,
    title: GROUP_TITLE[st],
    sessions: orderSessionsWithNesting(buckets.get(st)!, parentKeys),
  }));
}

export function selectionToken(agent: AgentRow, paneId: string): string {
  return `${agentKey(agent)}|${paneId}`;
}

export function parseSelectionToken(token: string | null): { agentKey: string; paneId: string } | null {
  if (!token || !token.includes("|")) return null;
  const i = token.indexOf("|");
  const ak = token.slice(0, i);
  const paneId = token.slice(i + 1);
  if (!ak || !paneId) return null;
  return { agentKey: ak, paneId };
}

/** Recupera la sesión guardada o la primera disponible */
export function resolveSelectedSession(
  stored: string | null,
  sessions: readonly SpaceSession[],
): SpaceSession | null {
  if (sessions.length === 0) return null;
  const parsed = parseSelectionToken(stored);
  if (parsed) {
    const hit = sessions.find((s) => agentKey(s.agent) === parsed.agentKey && s.pane.paneId === parsed.paneId);
    if (hit) return hit;
  }
  return sessions[0] ?? null;
}

export function firstSessionInFolder(folder: SpaceFolder): SpaceSession | null {
  return folder.sessions[0] ?? null;
}
/** Scope the queue independently of the active terminal, even if its last member leaves. */
export function sessionScope(sessions: SpaceSession[], folder: { hostKey: string; cwd: string } | null) {
  const listed = folder
    ? sessions.filter(s => hostKeyOf(s.agent) === folder.hostKey && s.pane.cwd === folder.cwd)
    : sessions;
  return { listed, waiting: listed.filter(s => paneStatus(s.pane) === "blocked") };
}

const searchable = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Filter only the supplied scope, without indexing terminal output or draft text. */
export function searchSessions<T extends SpaceSession>(sessions: readonly T[], query: string): readonly T[] {
  const terms = searchable(query).trim().split(/\s+/);
  if (!terms[0]) return sessions;
  return sessions.filter(({ agent, pane }) => {
    const haystack = searchable([hostKeyOf(agent), agent.name, agent.id, pane.paneId, pane.name, pane.cwd, pane.title].join(" "));
    return terms.every(term => haystack.includes(term));
  });
}
