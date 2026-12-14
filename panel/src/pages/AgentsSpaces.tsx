import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentRow } from "../lib/api";
import { agentKey, sendKey, sendToPane, uploadFile, UPLOAD_MAX_MB } from "../lib/api";
import KeyStrip from "../components/KeyStrip";
import { attachKind, attachUploadName } from "../lib/attach-kind";
import {
  AGENTS_SPACES_SEL_KEY,
  sessionScope,
  searchSessions,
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
import { ChatBadge } from "../components/ChatBadge";
import ChatView from "../components/ChatView";
import PaneTile from "../components/PaneTile";
import { isAcpPane } from "../lib/acp-chat";
import { SearchIcon, CloseIcon } from "../components/icons";
import type { Session } from "../lib/mosaic-presets";

const FONT_KEY = "mt3k.termFont";
const FONT_DEFAULT = 13;
const FONT_MIN = 11; // mismo rango que la hoja completa
const FONT_MAX = 18;
const clampFont = (px: number) => (Number.isFinite(px) ? Math.min(FONT_MAX, Math.max(FONT_MIN, px)) : FONT_DEFAULT);
const TOOL_BTN = "glass-chip shrink-0 px-2.5 py-2 font-mono text-[11px] text-white/70 transition hover:border-accent/50 hover:text-accent disabled:opacity-40";

const DOT_CLS = { emerald: "bg-emerald-400", amber: "bg-amber-400 shadow-[0_0_6px] shadow-amber-400", sky: "bg-sky-400", muted: "border border-white/35" } as const;
type Props = {
  agents: AgentRow[];
  onOpen: (a: AgentRow) => void;
  onOpenPane: (agent: AgentRow, paneId: string) => void;
  onToast?: (text: string, live: boolean, ms?: number) => void;
  onOpenPath?: (path: string, host?: string) => void;
  herdrLive?: boolean;
  canType?: boolean;
};

/** Conmutador Clásica / Espacios (persistido en localStorage) */
export function AgentsLayoutToggle({ className = "" }: { className?: string }) {
  const [layout, setLayout] = useAgentsLayout();
  return (
    <div
      className={`glass-chip flex shrink-0 p-0.5 font-mono text-[11px] ${className}`}
      role="group"
      aria-label="diseño de Agents View"
    >
      <button
        type="button"
        aria-pressed={layout === "classic"}
        onClick={() => setLayout("classic")}
        className={`rounded-full px-2 py-1 transition ${layout === "classic" ? "bg-white/15 text-white" : "text-white/65 hover:text-white"}`}
      >
        Clásica
      </button>
      <button
        type="button"
        aria-pressed={layout === "spaces"}
        onClick={() => setLayout("spaces")}
        className={`rounded-full px-2 py-1 transition ${layout === "spaces" ? "bg-white/15 text-white" : "text-white/65 hover:text-white"}`}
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
  waitingOnly: boolean;
  hostGroups: ReturnType<typeof buildHostGroups>;
  statusGroups: ReturnType<typeof buildStatusGroups>;
  selected: SpaceSession | null;
  nowMs: number;
  folderFilter: FolderFilter | null;
  onPickFolder: (hostKey: string, folder: SpaceFolder) => void;
  onClearFolder: () => void;
  onPickSession: (s: SpaceSession) => void;
};

function SpacesSidebar({ waitingOnly, hostGroups, statusGroups, selected, nowMs, folderFilter, onPickFolder, onClearFolder, onPickSession }: SidebarProps) {
  const [query, setQuery] = useState("");
  const searching = Boolean(query.trim());
  // Al buscar, se rearma el árbol: un hijo cuyo padre no coincide queda al nivel raíz
  const results = useMemo(() => {
    if (!searching) return statusGroups;
    const flat = statusGroups.flatMap((group) => group.sessions);
    return buildStatusGroups(searchSessions(flat, query));
  }, [query, searching, statusGroups]);
  // Índice rápido para resolver el nombre del padre en filas anidadas (lectores de pantalla)
  const sessionByHostPane = useMemo(() => {
    const m = new Map<string, SpaceSession>();
    for (const g of results) {
      for (const row of g.sessions) {
        m.set(`${hostKeyOf(row.agent)}|${row.pane.paneId}`, row);
      }
    }
    return m;
  }, [results]);
  const selKey = selected ? selectionToken(selected.agent, selected.pane.paneId) : "";
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="relative shrink-0">
        <input type="search" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            }
          }}
          aria-label="Buscar sesiones" placeholder="Sesión, equipo o carpeta…"
          className="glass-field w-full px-3 py-2 text-base placeholder:text-white/60 lg:text-xs" />
        <span role="status" className="sr-only">{searching ? `${results.reduce((n, g) => n + g.sessions.length, 0)} sesiones` : ""}</span>
      </div>
      {!searching && !folderFilter && !waitingOnly && <section className="glass space-panel min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5">
        <h2 className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-white/65">Espacios</h2>
        <div className="flex flex-col gap-3">
          {hostGroups.map((hg) => (
            <div key={hg.hostKey}>
              <div className="mb-1 font-mono text-[11px] text-sky-300/90">{hg.hostKey === "local" ? "Local" : hg.hostLabel}</div>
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
                        aria-current={folderSelected || undefined}
                        onClick={() => onPickFolder(hg.hostKey, folder)}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-xl border px-2 py-1.5 text-left font-mono text-[11px] transition max-lg:min-h-11 max-lg:text-xs ${
                          folderSelected
                            ? "space-selected text-white"
                            : "border-transparent text-white/70 hover:border-ink-line hover:bg-ink-850/60"
                        }`}
                      >
                        <span
                          className="grid h-5 w-5 shrink-0 place-items-center rounded text-[11px] font-semibold text-white/95"
                          style={{ backgroundColor: color }}
                        >
                          {folderInitial(folder.basename)}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{folder.basename}</span>
                        <AgentLogoStack agents={folder.sessions.map((s) => s.agent)} />
                        {folder.sessions.length > 1 && (
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/60" title={`${folder.sessions.length} sesiones`}>{folder.sessions.length}</span>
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
      </section>}

      <section className="glass space-panel min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5">
        <div className="mb-2 flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="shrink-0 font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-white/65">{waitingOnly ? "En espera" : "Sesiones"}</h2>
          {folderFilter && (
            <button type="button" onClick={onClearFolder} title="ver las sesiones de todas las carpetas"
              className="flex min-w-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 font-mono text-[11px] text-accent hover:bg-accent/20">
              <span className="truncate">{folderFilter.hostKey} · {folderFilter.label}</span>
              <span aria-hidden>✕</span>
              <span className="sr-only">quitar filtro de carpeta</span>
            </button>
          )}
        </div>
        <div className="flex flex-col gap-3">
          {results.length === 0 && <p className="p-2 text-xs text-white/70">{searching ? "Sin coincidencias en este ámbito" : waitingOnly ? "Sin esperas en este ámbito" : "Sin sesiones en este ámbito"}</p>}
          {results.map((group) => (
            <div key={group.status}>
              <div className="mb-1 font-mono text-[11px] text-white/60">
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
                  const depth = s.nestDepth ?? 0;
                  const parentId = s.pane.parentPaneId?.trim();
                  const parentRow =
                    depth > 0 && parentId
                      ? sessionByHostPane.get(`${hostKeyOf(s.agent)}|${parentId}`)
                      : undefined;
                  // un shell suele titularse con su carpeta: no se repite
                  const summary = s.pane.title && s.pane.title.toLowerCase() !== name.toLowerCase() ? s.pane.title : "";
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        aria-current={active || undefined}
                        onClick={() => onPickSession(s)}
                        title={`${hostKeyOf(s.agent)} · ${s.agent.name} · ${statusLabel(st)}`}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-xl border py-1.5 text-left transition max-lg:min-h-12 ${
                          depth > 0 ? "space-session-nested pl-1.5 pr-1.5" : "px-1.5"
                        } ${
                          active ? "space-selected" : "border-transparent hover:border-ink-line hover:bg-ink-850/60"
                        }`}
                        style={depth > 0 ? { paddingInlineStart: `${10 + depth * 14}px` } : undefined}
                        data-nest-depth={depth || undefined}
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
                            {isAcpPane(s.pane) && <ChatBadge />}
                            <span className="max-w-[35%] truncate rounded border border-sky-400/25 px-1 font-mono text-[11px] text-sky-300/80">{hostKeyOf(s.agent)}</span>
                            {ago && <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/60">{ago}</span>}
                          </span>
                          <span title={summary || undefined} className="truncate font-mono text-[11px] text-white/65">{summary || s.agent.name}</span>
                          <span className="sr-only">{statusLabel(st)}</span>
                          {parentRow ? (
                            <span className="sr-only">delegada por {sessionDisplayName(parentRow)}</span>
                          ) : null}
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

export default function AgentsSpaces({ agents, onOpen, onOpenPane, onToast, onOpenPath, herdrLive = false, canType = true }: Props) {
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const isPhone = useMediaQuery("(max-width: 639px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, []);
  const sessions = useMemo(() => flattenSessions(agents), [agents]);
  const hostGroups = useMemo(() => buildHostGroups(agents), [agents]);
  const [folderFilter, setFolderFilter] = useState<FolderFilter | null>(null);
  const [waitingOnly, setWaitingOnly] = useState(false);
  const { listed, waiting } = useMemo(() => sessionScope(sessions, folderFilter), [sessions, folderFilter]);
  const statusGroups = useMemo(() => buildStatusGroups(waitingOnly ? waiting : listed), [waitingOnly, waiting, listed]);

  // Solo se guarda el token; la sesión se deriva de la lista viva (sin copia obsoleta entre renders)
  const [selToken, setSelToken] = useState<string | null>(() => readStoredSelection());
  const [pinned, setPinned] = useState(false);
  const candidate = useMemo(() => resolveSelectedSession(selToken, sessions), [selToken, sessions]);
  const selected = pinned && candidate && selectionToken(candidate.agent, candidate.pane.paneId) !== selToken
    ? null : candidate;
  const selectedKey = selected ? selectionToken(selected.agent, selected.pane.paneId) : "";
  // Pin the initial fallback so status reordering cannot redirect the composer.
  useEffect(() => {
    if (selectedKey && !pinned) {
      setPinned(true);
      setSelToken(selectedKey);
    }
  }, [selectedKey, pinned]);
  // phone strip: keep the selected session's chip in view when the selection changes elsewhere (drawer, palette)
  const stripRef = useRef<HTMLElement>(null);
  useEffect(() => {
    stripRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [selectedKey]);

  const pickSession = (s: SpaceSession) => {
    const token = selectionToken(s.agent, s.pane.paneId);
    setWaitingOnly(false);
    setSelToken(token);
    writeStoredSelection(token);
    if (!isDesktop) setDrawerOpen(false);
  };

  // phone: a horizontal swipe steps through the strip's order, without wrapping at the ends
  const stripSessions = useMemo(() => statusGroups.flatMap((group) => group.sessions), [statusGroups]);
  const swipeRef = useSwipeNav<HTMLDivElement>({
    enabled: !isDesktop && !drawerOpen && !waitingOnly && stripSessions.length > 1,
    zoneSelector: SWIPE_ZONE_SELECTOR,
    onSwipe: (direction) => {
      const current = stripSessions.findIndex((s) => selectionToken(s.agent, s.pane.paneId) === selectedKey);
      const target = neighborIndex(current, stripSessions.length, direction);
      const next = target === null ? undefined : stripSessions[target];
      if (next) pickSession(next);
    },
  });

  // Filtering is a preview. Only a session row commits the destination.
  const pickFolder = (hostKey: string, folder: SpaceFolder) => {
    setFolderFilter({ hostKey, cwd: folder.cwd, label: folder.basename });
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
    if (!drawerOpen && !launchMenu && !waitingOnly) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setDrawerOpen(false); setWaitingOnly(false); setLaunchMenu(false); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, launchMenu, waitingOnly]);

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

  const launchable = useMemo(() => agents.filter((a) => a.online && (a.launchable || (a.panes?.length ?? 0) > 0 || (!a.host && a.id === "opencode" && a.acpChat === true))), [agents]);

  // teclas sueltas (flechas, esc, tab, ⇧tab) a la sesión visible
  const pressKey = async (k: string) => {
    if (!selected) return;
    const r = await sendKey(selected.pane.paneId, k, selected.agent.host);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar la tecla", false);
  };

  const sessionForTile: Session | null = selected;
  const openable = pickOpenableAgent(agents);

  const fontButtons = (
    <>
      <button type="button" onClick={() => bumpFont(-1)} disabled={fontPx <= FONT_MIN} className={TOOL_BTN} aria-label="letra más pequeña" title={`letra más pequeña (${fontPx}px)`}>A−</button>
      <button type="button" onClick={() => bumpFont(1)} disabled={fontPx >= FONT_MAX} className={TOOL_BTN} aria-label="letra más grande" title={`letra más grande (${fontPx}px)`}>A+</button>
    </>
  );
  const sidebar = (
    <SpacesSidebar
      waitingOnly={waitingOnly}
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
    <div className="spaces-view flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="space-tools relative flex shrink-0 items-center gap-1 px-2 py-1.5 sm:justify-between sm:px-3">
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {!isDesktop && (
            <button type="button" onClick={() => setDrawerOpen(true)} className="glass-chip grid shrink-0 place-items-center text-white/80 lg:hidden" aria-label="abrir lista de espacios">
              <SearchIcon className="h-4 w-4" />
            </button>
          )}
          <h1 className="hidden text-sm font-semibold sm:block">Sesiones <span className="ml-1 text-white/60">{listed.length}</span></h1>
          {(waitingOnly || waiting.length > 0) && <button type="button" aria-pressed={waitingOnly} title="Siguiente espera · elige una sesión"
            onClick={() => {
              setWaitingOnly(!waitingOnly);
              if (!isDesktop) setDrawerOpen(true);
            }}
            className="glass-chip whitespace-nowrap !border-amber-300/40 !bg-amber-300/10 px-2 py-1 text-xs font-medium text-amber-200">
            {waitingOnly ? "✕ " : ""}{waiting.length} {waiting.length === 1 ? "espera" : "esperas"}
          </button>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="lg:relative">
            <button type="button" onClick={() => setLaunchMenu((open) => !open)} aria-expanded={launchMenu} title="abrir una sesión nueva"
              className="glass-chip px-2 py-1 text-xs text-white/80" aria-label="Nueva sesión">
              +<span className="hidden sm:inline"> nueva</span>
            </button>
            {launchMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setLaunchMenu(false)} aria-hidden />
                <ul className="absolute left-2 top-full lg:left-auto lg:right-0 z-50 mt-1 max-h-[60vh] w-56 overflow-y-auto rounded-lg border border-ink-line bg-ink-850 p-1 shadow-xl">
                  {launchable.length === 0 && <li className="px-2 py-1.5 font-mono text-[11px] text-white/65">ningún agente disponible</li>}
                  {launchable.map((a) => (
                    <li key={agentKey(a)}>
                      <button type="button" onClick={() => { setLaunchMenu(false); onOpen(a); }}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11px] text-white/80 hover:bg-accent/10 hover:text-white">
                        <AgentLogo id={a.id} logo={a.logo} online={a.online} className="h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{a.name}</span>
                        <span className="shrink-0 text-[11px] text-white/60">{a.host ?? "local"}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
          {!isPhone && <AgentsLayoutToggle />}
        </div>
        {!isDesktop && stripSessions.length > 0 && sessions.length > 1 && (
          <nav ref={stripRef} aria-label="cambiar de sesión" className="relative flex min-w-0 flex-1 snap-x gap-1.5 overflow-x-auto overscroll-x-contain pl-1 motion-safe:scroll-smooth [scrollbar-width:none]">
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
                  title={`${hostKeyOf(s.agent)} · ${s.agent.name} · ${statusLabel(st)}`}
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
                  {isAcpPane(s.pane) && <ChatBadge />}
                  {s.agent.host && <span className="max-w-24 truncate text-[11px] text-sky-200">{s.agent.host}</span>}
                  <span className="sr-only">{statusLabel(st)}</span>
                </button>
              );
            })}
          </nav>
        )}
      </div>

      <div className="relative flex min-h-0 flex-1">
        {isDesktop && (
          <aside className="flex w-[clamp(232px,19vw,300px)] shrink-0 flex-col py-2 pl-2.5">
            {sidebar}
          </aside>
        )}

        {!isDesktop && drawerOpen && (
          <>
            <div className="fixed inset-0 z-30 bg-black/55 lg:hidden" onClick={() => { setDrawerOpen(false); setWaitingOnly(false); }} aria-hidden />
            <aside className="fixed inset-y-0 left-0 z-40 flex w-[min(340px,92vw)] flex-col border-r border-ink-line space-drawer bg-ink-900 p-2 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] lg:hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-ink-line px-3 py-2">
                {isPhone ? <AgentsLayoutToggle /> : <span className="text-xs text-white/70">Sesiones</span>}
                <button type="button" aria-label="cerrar lista de espacios" onClick={() => { setDrawerOpen(false); setWaitingOnly(false); }} className="text-white/65 hover:text-white">
                  <CloseIcon className="h-5 w-5" />
                </button>
              </div>
              {sidebar}
              {isPhone && <div className="flex shrink-0 items-center gap-2 px-2 py-2 text-xs">
                <span className="mr-auto text-white/75">Letra del terminal · {fontPx} px</span>
                {fontButtons}
              </div>}
            </aside>
          </>
        )}

        <div ref={swipeRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {sessionForTile ? (
            isAcpPane(sessionForTile.pane) ? (
              <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden px-2 pb-2 sm:px-3 sm:pt-1">
                <ChatView
                  key={selectedKey}
                  agent={sessionForTile.agent}
                  pane={sessionForTile.pane}
                  onExpand={() => onOpenPane(sessionForTile.agent, sessionForTile.pane.paneId)}
                  onToast={onToast}
                />
              </div>
            ) : (
            <>
              <div className="flex min-h-0 flex-1 flex-col px-2 pb-2 sm:px-3 sm:pt-1"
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
                  allowLive
                  serverLive={herdrLive}
                  canType={canType}
                />
              </div>
              <div data-swipe-zone className="space-compose glass-chrome mx-2 mb-2 shrink-0 rounded-2xl px-2 py-1.5 sm:mx-3">
                <div className="mb-1 flex min-w-0 items-center gap-2 px-1 text-xs">
                  <span className="shrink-0 text-white/65">Para</span>
                  <span className="max-w-[32%] truncate font-mono text-sky-200">{hostKeyOf(sessionForTile.agent)}</span>
                  <strong className="truncate">{sessionDisplayName(sessionForTile)}</strong>
                  <span className="ml-auto max-w-[26%] truncate font-mono text-[11px] text-white/60">{sessionForTile.pane.paneId}</span>
                </div>
                <KeyStrip className="mb-1" onKey={(k) => void pressKey(k)} />
                <div className="flex gap-1 sm:gap-2">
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
                    aria-label="Mensaje a la sesión" placeholder="Mensaje…"
                    disabled={sending}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (e.repeat || e.nativeEvent.isComposing) return;
                        void sendLine();
                      }
                    }}
                    className="glass-field min-w-0 flex-1 px-3 py-2 text-base text-white placeholder:text-white/60 sm:text-sm"
                  />
                  <button type="button" aria-label="Enviar mensaje" disabled={!lineText.trim() || sending || uploading}
                    onClick={() => void sendLine()} className="agent-send px-3">↑<span className="ml-1 hidden text-xs sm:inline">Enviar</span></button>
                  {!isPhone && fontButtons}
                  <button
                    type="button"
                    onClick={() => onOpenPane(sessionForTile.agent, sessionForTile.pane.paneId)}
                    className={TOOL_BTN}
                  >
                    Expandir
                  </button>
                </div>
              </div>
            </>
            )
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="font-mono text-[11px] text-white/65">{sessions.length ? "Elige una sesión para continuar" : "Sin sesiones en este ámbito"}</p>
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