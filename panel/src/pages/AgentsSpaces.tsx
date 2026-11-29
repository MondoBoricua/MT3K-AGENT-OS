import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentRow } from "../lib/api";
import { agentKey, sendKey, sendToPane, uploadFile, UPLOAD_MAX_MB } from "../lib/api";
import KeyStrip from "../components/KeyStrip";
import { attachKind, attachUploadName } from "../lib/attach-kind";
import {
  AGENTS_SPACES_SEL_KEY,
  basenamePath,
  buildHostGroups,
  buildStatusGroups,
  flattenSessions,
  formatAgo,
  hostKeyOf,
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
import { neighborIndex, useSwipeNav } from "../lib/use-swipe-nav";
import AgentLogo, { AgentAvatar, AgentLogoStack } from "../components/AgentLogo";
import PaneTile from "../components/PaneTile";
import { MenuIcon, CloseIcon } from "../components/icons";
import type { Session } from "../lib/mosaic-presets";

const FONT_KEY = "mt3k.termFont";
const FONT_DEFAULT = 13;
const FONT_MIN = 11; // mismo rango que la hoja completa
const FONT_MAX = 18;
const clampFont = (px: number) => (Number.isFinite(px) ? Math.min(FONT_MAX, Math.max(FONT_MIN, px)) : FONT_DEFAULT);
const TOOL_BTN = "shrink-0 rounded-lg border border-ink-line px-2.5 py-2 font-mono text-[11px] text-white/70 transition hover:border-accent/50 hover:text-accent disabled:opacity-40";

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
  onToast?: (text: string, live: boolean, ms?: number) => void;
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

/** Carpeta elegida en Spaces: la lista Agents muestra solo sus sesiones */
type FolderFilter = { hostKey: string; cwd: string; label: string };

type SidebarProps = {
  hostGroups: ReturnType<typeof buildHostGroups>;
  statusGroups: ReturnType<typeof buildStatusGroups>;
  selected: SpaceSession | null;
  nowMs: number;
  folderFilter: FolderFilter | null;
  onPickFolder: (hostKey: string, folder: SpaceFolder) => void;
  onClearFolder: () => void;
  onPickSession: (s: SpaceSession) => void;
};

function SpacesSidebar({ hostGroups, statusGroups, selected, nowMs, folderFilter, onPickFolder, onClearFolder, onPickSession }: SidebarProps) {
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
                        aria-pressed={folderFilter?.hostKey === hg.hostKey && folderFilter.cwd === folder.cwd}
                        onClick={() => onPickFolder(hg.hostKey, folder)}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-left font-mono text-[11px] transition max-lg:min-h-11 max-lg:text-xs ${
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
                        <AgentLogoStack agents={folder.sessions.map((s) => s.agent)} />
                        {folder.sessions.length > 1 && (
                          <span className="shrink-0 font-mono text-[10px] tabular-nums text-white/35" title={`${folder.sessions.length} sesiones`}>{folder.sessions.length}</span>
                        )}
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
        <div className="mb-2 flex min-w-0 items-center gap-2">
          <h2 className="shrink-0 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">Agents</h2>
          {folderFilter && (
            <button type="button" onClick={onClearFolder} title="ver las sesiones de todas las carpetas"
              className="flex min-w-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 font-mono text-[10px] text-accent hover:bg-accent/20">
              <span className="truncate">{folderFilter.label}</span>
              <span aria-hidden>✕</span>
              <span className="sr-only">quitar filtro de carpeta</span>
            </button>
          )}
        </div>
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
                  const ago = formatAgo(s.pane.activeMs, nowMs);
                  const name = sessionDisplayName(s);
                  // un shell suele titularse con su carpeta: no se repite
                  const summary = s.pane.title && s.pane.title.toLowerCase() !== name.toLowerCase() ? s.pane.title : "";
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        onClick={() => onPickSession(s)}
                        title={`${s.agent.name} · ${statusLabel(st)}`}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-lg border px-1.5 py-1 text-left transition max-lg:min-h-12 ${
                          active ? "border-accent/50 bg-accent/10" : "border-transparent hover:border-ink-line hover:bg-ink-850/60"
                        }`}
                      >
                        <AgentAvatar
                          id={s.agent.id}
                          logo={s.agent.logo}
                          online={s.agent.online}
                          glow={st === "working" || st === "blocked" ? st : undefined}
                          dotClassName={`${DOT_CLS[tone]} ${st === "working" ? "motion-safe:animate-pulse" : ""}`}
                          dotTitle={`${statusLabel(st)}${s.pane.statusRule ? ` · ${s.pane.statusRule}` : ""}`}
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-white">{name}</span>
                            {s.agent.host && <span className="shrink-0 rounded border border-sky-400/25 px-1 font-mono text-[9px] text-sky-300/80">{s.agent.host}</span>}
                            {ago && <span className="shrink-0 font-mono text-[10px] tabular-nums text-white/35">{ago}</span>}
                          </span>
                          <span title={summary || undefined} className="truncate font-mono text-[10px] text-white/45">{summary || s.agent.name}</span>
                          <span className="sr-only">{statusLabel(st)}</span>
                        </span>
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

// Phone swipe to the previous / next session: only from the pane header bar and the bottom controls block.
// The terminal itself is left out (it scrolls and xterm reads touch).
const SWIPE_ZONE_SELECTOR = ".mosaic-tile > header, [data-swipe-zone]";

export default function AgentsSpaces({ agents, onOpen, onOpenPane, onToast, onOpenPath }: Props) {
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, []);
  const sessions = useMemo(() => flattenSessions(agents), [agents]);
  const hostGroups = useMemo(() => buildHostGroups(agents), [agents]);
  const [folderFilter, setFolderFilter] = useState<FolderFilter | null>(null);
  const listedSessions = useMemo(() => {
    if (!folderFilter) return sessions;
    const inFolder = sessions.filter((s) => hostKeyOf(s.agent) === folderFilter.hostKey && s.pane.cwd === folderFilter.cwd);
    return inFolder.length > 0 ? inFolder : sessions; // la carpeta se quedó sin sesiones: no se deja la lista vacía
  }, [sessions, folderFilter]);
  const statusGroups = useMemo(() => buildStatusGroups(listedSessions), [listedSessions]);

  // Solo se guarda el token; la sesión se deriva de la lista viva (sin copia obsoleta entre renders)
  const [selToken, setSelToken] = useState<string | null>(() => readStoredSelection());
  const selected = useMemo(() => resolveSelectedSession(selToken, sessions), [selToken, sessions]);
  const selectedKey = selected ? selectionToken(selected.agent, selected.pane.paneId) : "";
  // phone strip: keep the selected session's chip in view when the selection changes elsewhere (drawer, palette)
  const stripRef = useRef<HTMLElement>(null);
  useEffect(() => {
    stripRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [selectedKey]);

  const pickSession = (s: SpaceSession) => {
    const token = selectionToken(s.agent, s.pane.paneId);
    setSelToken(token);
    writeStoredSelection(token);
    if (!isDesktop) setDrawerOpen(false);
  };

  // phone: a horizontal swipe steps through the strip's order, without wrapping at the ends
  const stripSessions = useMemo(() => statusGroups.flatMap((group) => group.sessions), [statusGroups]);
  const swipeRef = useSwipeNav<HTMLDivElement>({
    enabled: !isDesktop && !drawerOpen && stripSessions.length > 1,
    zoneSelector: SWIPE_ZONE_SELECTOR,
    onSwipe: (direction) => {
      const current = stripSessions.findIndex((s) => selectionToken(s.agent, s.pane.paneId) === selectedKey);
      const target = neighborIndex(current, stripSessions.length, direction);
      const next = target === null ? undefined : stripSessions[target];
      if (next) pickSession(next);
    },
  });

  // Pulsar una carpeta filtra la lista Agents a sus sesiones y abre la primera; pulsarla otra vez quita el filtro
  const pickFolder = (hostKey: string, folder: SpaceFolder) => {
    const same = folderFilter?.hostKey === hostKey && folderFilter.cwd === folder.cwd;
    setFolderFilter(same ? null : { hostKey, cwd: folder.cwd, label: folder.basename });
    const first = folder.sessions[0];
    if (!same && first) pickSession(first);
  };

  const [launchMenu, setLaunchMenu] = useState(false);
  // un borrador por sesión: cambiar de sesión no lo pierde ni lo lleva a otra
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const lineText = drafts[selectedKey] ?? "";
  const setDraftFor = (key: string, next: string | ((current: string) => string)) =>
    setDrafts((all) => {
      const value = typeof next === "function" ? next(all[key] ?? "") : next;
      if (value === "") { const { [key]: _gone, ...rest } = all; return rest; }
      return { ...all, [key]: value };
    });
  const setLineText = (next: string | ((current: string) => string)) => setDraftFor(selectedKey, next);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const keyRef = useRef(selectedKey);
  keyRef.current = selectedKey;

  // los borradores de sesiones que ya no existen se sueltan
  useEffect(() => {
    const alive = new Set(sessions.map((s) => selectionToken(s.agent, s.pane.paneId)));
    setDrafts((all) => (Object.keys(all).every((k) => alive.has(k)) ? all : Object.fromEntries(Object.entries(all).filter(([k]) => alive.has(k)))));
  }, [sessions]);

  useEffect(() => {
    if (!drawerOpen && !launchMenu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setDrawerOpen(false); setLaunchMenu(false); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, launchMenu]);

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
      setDraftFor(sentKey, (current) => (current === sentDraft ? "" : current)); // se limpia el borrador de la sesión a la que se envió
      onToast?.(`enviado a ${sessionDisplayName(selected)}`, true);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar", false);
    }
  };

  // adjuntos: se suben al host de la sesión y su ruta cae en la caja (los agentes leen imágenes/PDF por ruta)
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const attachFile = async (file: File) => {
    if (!selected) return;
    if (uploading) { onToast?.("espera, hay una subida en curso", false); return; }
    const kind = attachKind(file.name, file.type);
    if (kind === null) { onToast?.(`formato no soportado: ${file.name || file.type || "archivo sin nombre"}`, false, 10000); return; }
    if (file.size > UPLOAD_MAX_MB * 1024 * 1024) { onToast?.(`archivo demasiado grande (máx ${UPLOAD_MAX_MB}MB)`, false, 10000); return; }
    const sentKey = selectedKey;
    setUploading(true);
    const r = await uploadFile(attachUploadName(file.name, file.type, kind), file, selected.agent.host);
    setUploading(false);
    if (!r?.ok || !r.path) { onToast?.(r?.err ? `error: ${r.err}` : "no se pudo subir el archivo", false, 10000); return; }
    const intro = kind === "pdf" ? "Lee este PDF" : kind === "audio" ? "Aquí tienes un audio" : "Mira este screenshot";
    setDraftFor(sentKey, (t) => (t.trim() ? `${t.trimEnd()} ${r.path}` : `${intro}: ${r.path}`));
    onToast?.(keyRef.current === sentKey ? "adjunto listo — pulsa Enter para enviarlo" : "adjunto guardado en el borrador de la sesión donde lo subiste", true, 8000);
  };
  const attachFrom = (items: DataTransferItemList | undefined, files: FileList | undefined) => {
    const item = Array.from(items ?? []).find((i) => i.kind === "file" && (i.type.startsWith("image/") || i.type === "application/pdf"));
    const f = item?.getAsFile() ?? files?.[0];
    if (f) void attachFile(f);
    return !!f;
  };

  // tamaño de letra de la terminal central (misma clave que la hoja completa)
  const [fontPx, setFontPx] = useState(() => {
    try { return clampFont(parseInt(localStorage.getItem(FONT_KEY) ?? "", 10)); } catch { return FONT_DEFAULT; }
  });
  const bumpFont = (delta: number) => setFontPx((px) => {
    const next = clampFont(px + delta);
    try { localStorage.setItem(FONT_KEY, String(next)); } catch { /* modo privado */ }
    return next;
  });

  const launchable = useMemo(() => agents.filter((a) => a.online && (a.launchable || (a.panes?.length ?? 0) > 0)), [agents]);

  // teclas sueltas (flechas, esc, tab, ⇧tab) a la sesión visible
  const pressKey = async (k: string) => {
    if (!selected) return;
    const r = await sendKey(selected.pane.paneId, k, selected.agent.host);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar la tecla", false);
  };

  const sessionForTile: Session | null = selected;
  const openable = pickOpenableAgent(agents);

  const sidebar = (
    <SpacesSidebar
      hostGroups={hostGroups}
      statusGroups={statusGroups}
      selected={selected}
      nowMs={nowMs}
      folderFilter={folderFilter}
      onPickFolder={pickFolder}
      onClearFolder={() => setFolderFilter(null)}
      onPickSession={pickSession}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-ink-line px-3 py-1.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {!isDesktop && (
            <button type="button" onClick={() => setDrawerOpen(true)} className="shrink-0 text-white/55 hover:text-white lg:hidden" aria-label="abrir lista de espacios">
              <MenuIcon className="h-5 w-5" />
            </button>
          )}
          <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" className="h-5 w-5 shrink-0 object-contain" />
          <h1 className="truncate text-sm font-semibold tracking-tight">Agents View</h1>
          <span className="hidden shrink-0 font-mono text-[10px] text-white/40 sm:inline">
            {sessions.length} {sessions.length === 1 ? "sesión" : "sesiones"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div className="relative">
            <button type="button" onClick={() => setLaunchMenu((open) => !open)} aria-expanded={launchMenu} title="abrir una sesión nueva"
              className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[10px] text-white/70 transition hover:border-accent/50 hover:text-accent">
              + nueva
            </button>
            {launchMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setLaunchMenu(false)} aria-hidden />
                <ul className="absolute right-0 top-full z-50 mt-1 max-h-[60vh] w-56 overflow-y-auto rounded-lg border border-ink-line bg-ink-850 p-1 shadow-xl">
                  {launchable.length === 0 && <li className="px-2 py-1.5 font-mono text-[10px] text-white/40">ningún agente disponible</li>}
                  {launchable.map((a) => (
                    <li key={agentKey(a)}>
                      <button type="button" onClick={() => { setLaunchMenu(false); onOpen(a); }}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11px] text-white/80 hover:bg-accent/10 hover:text-white">
                        <AgentLogo id={a.id} logo={a.logo} online={a.online} className="h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{a.name}</span>
                        <span className="shrink-0 text-[10px] text-white/35">{a.host ?? "local"}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
          <AgentsLayoutToggle />
        </div>
      </div>

      {!isDesktop && sessions.length > 1 && (
        <nav ref={stripRef} aria-label="cambiar de sesión" className="flex shrink-0 snap-x gap-1.5 overflow-x-auto overscroll-x-contain border-b border-ink-line bg-ink-900/70 px-2 py-1.5 backdrop-blur motion-safe:scroll-smooth [scrollbar-width:none]">
          {stripSessions.map((s) => {
            const key = selectionToken(s.agent, s.pane.paneId);
            const st = paneStatus(s.pane);
            const active = key === selectedKey;
            return (
              <button
                key={key}
                type="button"
                onClick={() => pickSession(s)}
                aria-current={active ? "true" : undefined}
                title={`${s.agent.name} · ${statusLabel(st)}`}
                className={`flex min-h-11 shrink-0 snap-start items-center gap-1.5 rounded-xl border py-1 pl-1.5 pr-2.5 transition ${
                  active ? "border-accent/60 bg-accent/10 shadow-[0_0_14px_-4px] shadow-accent/70" : "border-ink-line bg-ink-850/50 active:bg-ink-850"
                }`}
              >
                <AgentAvatar
                  id={s.agent.id}
                  logo={s.agent.logo}
                  online={s.agent.online}
                  glow={st === "working" || st === "blocked" ? st : undefined}
                  dotClassName={`${DOT_CLS[statusTone(st)]} ${st === "working" ? "motion-safe:animate-pulse" : ""}`}
                />
                <span className={`max-w-[112px] truncate font-mono text-[11px] ${active ? "text-white" : "text-white/70"}`}>{sessionDisplayName(s)}</span>
                <span className="sr-only">{statusLabel(st)}</span>
              </button>
            );
          })}
        </nav>
      )}

      <div className="relative flex min-h-0 flex-1">
        {isDesktop && (
          <aside className="flex w-[260px] shrink-0 flex-col border-r border-ink-line bg-ink-850/30">
            {sidebar}
          </aside>
        )}

        {!isDesktop && drawerOpen && (
          <>
            <div className="fixed inset-0 z-30 bg-black/55 lg:hidden" onClick={() => setDrawerOpen(false)} aria-hidden />
            <aside className="fixed inset-y-0 left-0 z-40 flex w-[min(340px,92vw)] flex-col border-r border-ink-line bg-ink-850/98 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] backdrop-blur lg:hidden">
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

        <div ref={swipeRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {sessionForTile ? (
            <>
              <div className="flex min-h-0 flex-1 flex-col px-2 py-2 sm:px-3"
                onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
                onDrop={(e) => { if (attachFrom(e.dataTransfer.items, e.dataTransfer.files)) e.preventDefault(); }}>
                <PaneTile
                  fontPx={fontPx}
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
              <div data-swipe-zone className="shrink-0 border-t border-ink-line px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4">
                <KeyStrip className="mb-2" onKey={(k) => void pressKey(k)} />
                <div className="flex gap-2">
                  <input ref={fileRef} type="file" accept="image/*,application/pdf,.pdf,audio/*,.mp3,.m4a,.wav" className="hidden"
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void attachFile(f); e.target.value = ""; }} />
                  <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading} className={TOOL_BTN}
                    aria-label="adjuntar imagen, PDF o audio" title="adjuntar imagen, PDF o audio (también puedes pegar o arrastrar)">
                    {uploading ? "…" : "📎"}
                  </button>
                  <input
                    onPaste={(e) => { if (attachFrom(e.clipboardData.items, undefined)) e.preventDefault(); }}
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
                  <button type="button" onClick={() => bumpFont(-1)} disabled={fontPx <= FONT_MIN} className={TOOL_BTN} aria-label="letra más pequeña" title={`letra más pequeña (${fontPx}px)`}>A−</button>
                  <button type="button" onClick={() => bumpFont(1)} disabled={fontPx >= FONT_MAX} className={TOOL_BTN} aria-label="letra más grande" title={`letra más grande (${fontPx}px)`}>A+</button>
                  <button
                    type="button"
                    onClick={() => onOpenPane(sessionForTile.agent, sessionForTile.pane.paneId)}
                    className={TOOL_BTN}
                  >
                    Expandir
                  </button>
                </div>
              </div>
              <footer data-swipe-zone className="shrink-0 border-t border-ink-line px-4 py-1.5 font-mono text-[10px] text-white/40">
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