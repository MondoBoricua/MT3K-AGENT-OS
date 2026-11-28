import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentRow } from "../lib/api";
import { agentKey, sendToPane } from "../lib/api";
import {
  AGENTS_SPACES_SEL_KEY,
  basenamePath,
  buildHostGroups,
  buildStatusGroups,
  flattenSessions,
  folderAccentColor,
  folderInitial,
  resolveSelectedSession,
  selectionToken,
  sessionDisplayName,
  type SpaceFolder,
  type SpaceSession,
} from "../lib/agents-spaces";
import { useAgentsLayout } from "../lib/agents-layout";
import { paneStatus, statusLabel, statusTone } from "../lib/pane-status";
import { DESKTOP_QUERY, useMediaQuery } from "../lib/use-media-query";
import AgentLogo from "../components/AgentLogo";
import PaneTile from "../components/PaneTile";
import { MenuIcon, CloseIcon } from "../components/icons";
import type { Session } from "../lib/mosaic-presets";

const DOT_CLS = { emerald: "bg-emerald-400", amber: "bg-amber-400 shadow-[0_0_6px] shadow-amber-400", sky: "bg-sky-400", muted: "border border-white/35" } as const;
const TONE_CLS = {
  emerald: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
  amber: "border-amber-400/40 bg-amber-400/10 text-amber-200",
  sky: "border-sky-400/40 bg-sky-400/10 text-sky-200",
  muted: "border-ink-line bg-ink-850/60 text-white/50",
} as const;

type Props = {
  agents: AgentRow[];
  onOpen: (a: AgentRow) => void;
  onOpenPane: (agent: AgentRow, paneId: string) => void;
  onToast?: (text: string, live: boolean) => void;
  onOpenPath?: (path: string, host?: string) => void;
};

/** Conmutador Clásica / Espacios (persistido en localStorage) */
export function AgentsLayoutToggle({ className = "" }: { className?: string }) {
  const [layout, setLayout] = useAgentsLayout();
  return (
    <div
      className={`flex shrink-0 rounded-lg border border-ink-line bg-ink-850/50 p-0.5 font-mono text-[10px] ${className}`}
      role="group"
      aria-label="diseño de Agents View"
    >
      <button
        type="button"
        onClick={() => setLayout("classic")}
        className={`rounded-md px-2.5 py-1 transition ${layout === "classic" ? "bg-accent/20 text-accent" : "text-white/45 hover:text-white"}`}
      >
        Clásica
      </button>
      <button
        type="button"
        onClick={() => setLayout("spaces")}
        className={`rounded-md px-2.5 py-1 transition ${layout === "spaces" ? "bg-accent/20 text-accent" : "text-white/45 hover:text-white"}`}
      >
        Espacios
      </button>
    </div>
  );
}

function readStoredSelection(): string | null {
  try {
    return localStorage.getItem(AGENTS_SPACES_SEL_KEY);
  } catch {
    return null;
  }
}

function writeStoredSelection(token: string) {
  try {
    localStorage.setItem(AGENTS_SPACES_SEL_KEY, token);
  } catch {
    /* modo privado */
  }
}

function pickOpenableAgent(agents: AgentRow[]): AgentRow | null {
  for (const a of agents) {
    const sendable = (a.panes?.length ?? 0) > 0;
    const caps = a.capabilities;
    const openable = caps
      ? sendable
        || (caps.launch?.supported && !!a.launchable)
        || !!a.webPort
        || !!a.webOff
        || (caps.view?.supported && !!a.url && !sendable)
      : sendable || !!a.launchable || !!a.webPort || !!a.webOff;
    if (openable) return a;
  }
  return agents[0] ?? null;
}

type SidebarProps = {
  hostGroups: ReturnType<typeof buildHostGroups>;
  statusGroups: ReturnType<typeof buildStatusGroups>;
  selected: SpaceSession | null;
  onPickFolder: (folder: SpaceFolder) => void;
  onPickSession: (s: SpaceSession) => void;
};

function SpacesSidebar({ hostGroups, statusGroups, selected, onPickFolder, onPickSession }: SidebarProps) {
  const selKey = selected ? selectionToken(selected.agent, selected.pane.paneId) : "";
  return (
    <div className="flex h-full min-h-0 flex-col divide-y divide-ink-line">
      <section className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3">
        <h2 className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">Spaces</h2>
        <div className="flex flex-col gap-3">
          {hostGroups.map((hg) => (
            <div key={hg.hostKey}>
              <div className="mb-1 font-mono text-[10px] text-sky-300/90">{hg.hostLabel}</div>
              <ul className="flex flex-col gap-0.5">
                {hg.folders.map((folder) => {
                  const folderSelected = folder.sessions.some(
                    (s) => selectionToken(s.agent, s.pane.paneId) === selKey,
                  );
                  const color = folderAccentColor(folder.basename);
                  return (
                    <li key={folder.cwd}>
                      <button
                        type="button"
                        title={folder.cwd}
                        onClick={() => onPickFolder(folder)}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-left font-mono text-[11px] transition ${
                          folderSelected
                            ? "border-accent/50 bg-accent/10 text-white"
                            : "border-transparent text-white/70 hover:border-ink-line hover:bg-ink-850/60"
                        }`}
                      >
                        <span
                          className="grid h-5 w-5 shrink-0 place-items-center rounded text-[10px] font-semibold text-white/95"
                          style={{ backgroundColor: color }}
                        >
                          {folderInitial(folder.basename)}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{folder.basename}</span>
                        {folder.hasBlocked && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 shadow-[0_0_6px] shadow-amber-400" title="sesión esperando input" />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3">
        <h2 className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">Agents</h2>
        <div className="flex flex-col gap-3">
          {statusGroups.map((group) => (
            <div key={group.status}>
              <div className="mb-1 font-mono text-[10px] text-white/35">
                {group.title} {group.sessions.length}
              </div>
              <ul className="flex flex-col gap-0.5">
                {group.sessions.map((s) => {
                  const key = selectionToken(s.agent, s.pane.paneId);
                  const st = paneStatus(s.pane);
                  const tone = statusTone(st);
                  const active = key === selKey;
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        onClick={() => onPickSession(s)}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-left transition ${
                          active ? "border-accent/50 bg-accent/10" : "border-transparent hover:border-ink-line hover:bg-ink-850/60"
                        }`}
                      >
                        <AgentLogo id={s.agent.id} logo={s.agent.logo} online={s.agent.online} className="h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-white">{sessionDisplayName(s)}</span>
                        <span className="shrink-0 font-mono text-[10px] text-white/35">{s.agent.host ?? "local"}</span>
                        <span title={`${statusLabel(st)}${s.pane.statusRule ? ` · ${s.pane.statusRule}` : ""}`} className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLS[tone]}`} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export default function AgentsSpaces({ agents, onOpen, onOpenPane, onToast, onOpenPath }: Props) {
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const sessions = useMemo(() => flattenSessions(agents), [agents]);
  const hostGroups = useMemo(() => buildHostGroups(agents), [agents]);
  const statusGroups = useMemo(() => buildStatusGroups(sessions), [sessions]);

  // Solo se guarda el token; la sesión se deriva de la lista viva (sin copia obsoleta entre renders)
  const [selToken, setSelToken] = useState<string | null>(() => readStoredSelection());
  const selected = useMemo(() => resolveSelectedSession(selToken, sessions), [selToken, sessions]);
  const selectedKey = selected ? selectionToken(selected.agent, selected.pane.paneId) : "";

  const pickSession = (s: SpaceSession) => {
    const token = selectionToken(s.agent, s.pane.paneId);
    setSelToken(token);
    writeStoredSelection(token);
    if (!isDesktop) setDrawerOpen(false);
  };

  const pickFolder = (folder: SpaceFolder) => {
    const first = folder.sessions[0];
    if (first) pickSession(first);
  };

  const [lineText, setLineText] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const lineRef = useRef("");
  lineRef.current = lineText;
  const keyRef = useRef(selectedKey);
  keyRef.current = selectedKey;

  // El borrador pertenece a la sesión que se ve: si cambia (a mano o porque desapareció), se descarta
  useEffect(() => { setLineText(""); }, [selectedKey]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawerOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  const sendLine = async () => {
    if (!selected || sendingRef.current) return;
    const text = lineText.trim();
    if (!text) return;
    const sentKey = selectedKey;
    const sentDraft = lineText;
    sendingRef.current = true;
    setSending(true);
    const r = await sendToPane(selected.pane.paneId, text, true, selected.agent.host);
    sendingRef.current = false;
    setSending(false);
    if (r?.ok) {
      if (keyRef.current === sentKey && lineRef.current === sentDraft) setLineText("");
      onToast?.(`enviado a ${sessionDisplayName(selected)}`, true);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar", false);
    }
  };

  const sessionForTile: Session | null = selected;
  const openable = pickOpenableAgent(agents);

  const sidebar = (
    <SpacesSidebar
      hostGroups={hostGroups}
      statusGroups={statusGroups}
      selected={selected}
      onPickFolder={pickFolder}
      onPickSession={pickSession}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden">
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-ink-line px-4 py-4 sm:px-6">
        <div className="flex min-w-0 items-start gap-2">
          {!isDesktop && (
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="mt-0.5 shrink-0 text-white/55 hover:text-white lg:hidden"
              aria-label="abrir lista de espacios"
            >
              <MenuIcon className="h-5 w-5" />
            </button>
          )}
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
              <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" className="h-6 w-6 shrink-0 object-contain" />
              Agents View
            </h1>
            <p className="font-mono text-[11px] text-white/45">
              {sessions.length} {sessions.length === 1 ? "sesión" : "sesiones"} · diseño Espacios
            </p>
          </div>
        </div>
        <AgentsLayoutToggle />
      </div>

      <div className="relative flex min-h-0 flex-1">
        {isDesktop && (
          <aside className="flex w-[260px] shrink-0 flex-col border-r border-ink-line bg-ink-850/30">
            {sidebar}
          </aside>
        )}

        {!isDesktop && drawerOpen && (
          <>
            <div className="fixed inset-0 z-30 bg-black/55 lg:hidden" onClick={() => setDrawerOpen(false)} aria-hidden />
            <aside className="fixed inset-y-0 left-0 z-40 flex w-[min(280px,88vw)] flex-col border-r border-ink-line bg-ink-850/98 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] backdrop-blur lg:hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-ink-line px-3 py-2">
                <span className="font-mono text-[10px] uppercase tracking-wider text-white/40">Sesiones</span>
                <button type="button" aria-label="cerrar lista de espacios" onClick={() => setDrawerOpen(false)} className="text-white/45 hover:text-white">
                  <CloseIcon className="h-5 w-5" />
                </button>
              </div>
              {sidebar}
            </aside>
          </>
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {sessionForTile ? (
            <>
              <div className="flex min-h-0 flex-1 flex-col px-3 py-3 sm:px-4">
                <PaneTile
                  key={selectedKey}
                  session={sessionForTile}
                  focused
                  tickMs={1000}
                  onFocus={() => {}}
                  onExpand={() => onOpenPane(sessionForTile.agent, sessionForTile.pane.paneId)}
                  fillHeight
                  hideRemove
                  hideHeaderExpand
                  onToast={onToast}
                  onOpenPath={onOpenPath}
                />
              </div>
              <div className="shrink-0 border-t border-ink-line px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4">
                <div className="flex gap-2">
                  <input
                    value={lineText}
                    onChange={(e) => setLineText(e.target.value)}
                    spellCheck={false}
                    placeholder={`Escribe y Enter para enviar a ${sessionDisplayName(sessionForTile)}…`}
                    disabled={sending}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (e.repeat || e.nativeEvent.isComposing) return;
                        void sendLine();
                      }
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-ink-line bg-ink-850/60 px-2.5 py-2 font-mono text-[11px] text-white placeholder:text-white/25 focus:border-accent/50 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => onOpenPane(sessionForTile.agent, sessionForTile.pane.paneId)}
                    className="shrink-0 rounded-lg border border-ink-line px-3 py-2 font-mono text-[11px] text-white/70 transition hover:border-accent/50 hover:text-accent"
                  >
                    Expandir
                  </button>
                </div>
              </div>
              <footer className="shrink-0 border-t border-ink-line px-4 py-1.5 font-mono text-[10px] text-white/40">
                {sessionForTile.agent.host ?? "This computer"} · {sessions.length} sesiones
              </footer>
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="font-mono text-[11px] text-white/40">Sin sesiones en tmux — abre un agente para empezar.</p>
              {openable && (
                <button
                  type="button"
                  onClick={() => onOpen(openable)}
                  className="rounded-xl border border-accent/60 bg-accent/20 px-4 py-2 font-mono text-sm font-semibold text-accent transition hover:bg-accent/30"
                >
                  ▶ abrir {openable.name}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}