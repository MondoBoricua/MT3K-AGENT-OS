// The session that was on screen when the panel was last used, so reopening the panel lands on it again.
export type LastSession = { agent: string; pane: string };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type AgentLike = { key: string; panes: string[] };

const KEY = "mt3k.lastSession";
const MAX_LENGTH = 200;
export const RESTORE_WINDOW_MS = 15000; // federated hosts answer a little after the local list

const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_LENGTH;

export function rememberSession(session: LastSession, store: Store = localStorage): void {
  try { store.setItem(KEY, JSON.stringify(session)); } catch { /* storage is optional */ }
}

export function forgetSession(store: Store = localStorage): void {
  try { store.removeItem(KEY); } catch { /* storage is optional */ }
}

export function readSession(store: Store = localStorage): LastSession | null {
  try {
    const saved: unknown = JSON.parse(store.getItem(KEY) ?? "null");
    if (!saved || typeof saved !== "object") return null;
    const { agent, pane } = saved as Record<string, unknown>;
    return valid(agent) && valid(pane) ? { agent, pane } : null;
  } catch { return null; }
}

/** The saved session only counts while its agent still lists that pane. */
export function sessionStillOpen(saved: LastSession | null, agents: AgentLike[]): boolean {
  return Boolean(saved && agents.some(agent => agent.key === saved.agent && agent.panes.includes(saved.pane)));
}
