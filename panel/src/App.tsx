import EmbeddedPane from "./components/EmbeddedPane";
import { parseEmbedQuery } from "./lib/embed-query";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Manifest, ProjectData } from "./types";
import { refreshProject, getStatus, getToken, setToken, agentKey, redeemPairing, authHeaders, isDeviceToken, whoAmI, type AgentRow, type PaneRef, type SearchHit, type FocusProject } from "./lib/api";
import { availableLocalChatAgents } from "./lib/acp-chat";
import { defaultDeviceLabel, formatPairCode, looksLikeTypedPairCode, normalizePairCode, takePairCode } from "./lib/pairing";
import CommandPalette from "./components/CommandPalette";
import { HomeIcon, SkillsIcon, MemoryIcon, GraphIcon, ActivityIcon, SettingsIcon, MenuIcon, CloseIcon, GitHubIcon, XIcon, LinkedInIcon, TikTokIcon, YouTubeIcon, MailIcon, AgentsViewIcon, FilesIcon } from "./components/icons";
import AgentsView from "./pages/AgentsView";
// Agents View is the working screen and stays in the entry chunk; every other page loads on first visit.
const KnowledgeGraph = lazy(() => import("./pages/KnowledgeGraph"));
const Skills = lazy(() => import("./pages/Skills"));
const Memory = lazy(() => import("./pages/Memory"));
const Activity = lazy(() => import("./pages/Activity"));
const Home = lazy(() => import("./pages/Home"));
const Settings = lazy(() => import("./pages/Settings"));
const Files = lazy(() => import("./pages/Files"));

function PageLoading() {
  return (
    <div role="status" aria-label="cargando" className="flex flex-1 flex-col gap-3 p-4 sm:p-6">
      <div className="page-shimmer h-7 w-48 rounded-lg" />
      <div className="page-shimmer h-28 rounded-2xl" />
      <div className="page-shimmer h-28 rounded-2xl opacity-70" />
      <div className="page-shimmer h-28 rounded-2xl opacity-40" />
    </div>
  );
}
import AgentTerminalSheet from "./components/AgentTerminalSheet";
import { forgetSession, readSession, rememberSession, sessionStillOpen, RESTORE_WINDOW_MS } from "./lib/last-session";
import Mosaic from "./components/Mosaic";
import AgentLogo from "./components/AgentLogo";
import { MOSAIC_QUERY, useMediaQuery } from "./lib/use-media-query";
import { paneStatus } from "./lib/pane-status";
import { diffAlerts, loadSoundSettings, paneAlertKey, summarizeAlerts, type AlertLabel, type AlertState, type PaneSnapshot, type StatusMap } from "./lib/alert-sounds";
import { installAudioUnlock, playAlertSequence } from "./lib/alert-audio";
import { useUsage } from "./lib/use-usage";
import { fmtReset, highCrossings, windowLabel } from "./lib/usage";
import { applyFleetState, fleetState } from "./lib/glass";

const BASE = import.meta.env.BASE_URL;
const NAV = [
  { name: "Home", Icon: HomeIcon },
  { name: "Skills", Icon: SkillsIcon },
  { name: "Memory", Icon: MemoryIcon },
  { name: "Knowledge Graph", short: "Graph", Icon: GraphIcon },
  { name: "Agents View", short: "Agents", Icon: AgentsViewIcon },
  { name: "Files", Icon: FilesIcon },
  { name: "Activity", Icon: ActivityIcon },
] as const;
type Page = (typeof NAV)[number]["name"] | "Settings";
const DOCK_PAGES: Page[] = ["Agents View", "Home", "Files", "Activity"];
const DOCK = DOCK_PAGES.flatMap((name) => NAV.filter((n) => n.name === name));

const SOCIALS = [
  { name: "GitHub", href: "https://github.com/MondoBoricua", Icon: GitHubIcon },
  { name: "X", href: "https://x.com/MondoBoricua", Icon: XIcon },
  { name: "LinkedIn", href: "https://www.linkedin.com/in/jdiazpr", Icon: LinkedInIcon },
  { name: "TikTok", href: "https://www.tiktok.com/@MondoBoricua", Icon: TikTokIcon },
  { name: "YouTube", href: "https://www.youtube.com/@MT3K", Icon: YouTubeIcon },
  { name: "contacto@mt3k.net", href: "mailto:contacto@mt3k.net", Icon: MailIcon },
];

export default function App() {
  const [embed] = useState(() => parseEmbedQuery(window.location.search));
  const [page, setPage] = useState<Page>("Agents View"); // the room is the home screen (Mondo, 2026-11-07)
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [selected, setSelected] = useState("");
  const [data, setData] = useState<ProjectData | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [herdrLive, setHerdrLive] = useState(false);
  const [canType, setCanType] = useState(() => !isDeviceToken());
  const [navOpen, setNavOpen] = useState(false);
  // escritorio: el menú lateral se puede esconder para dejar la terminal a todo el ancho
  const [navHidden, setNavHidden] = useState(() => { try { return localStorage.getItem("mt3k.navHidden") === "1"; } catch { return false; } });
  const toggleNavHidden = () => setNavHidden((hidden) => {
    try { localStorage.setItem("mt3k.navHidden", hidden ? "0" : "1"); } catch { /* modo privado */ }
    return !hidden;
  });
  const [sheetAgentId, setSheetAgentId] = useState<string | null>(null);
  const [sheetInitialPaneId, setSheetInitialPaneId] = useState<string | undefined>(undefined);
  const [sheetInitialPane, setSheetInitialPane] = useState<PaneRef | null>(null);
  const [mosaicOpen, setMosaicOpen] = useState(false);
  const canMosaic = useMediaQuery(MOSAIC_QUERY);
  const [filesRequest, setFilesRequest] = useState<{ path: string; host?: string; nonce: number } | null>(null);
  const [toasts, setToasts] = useState<{ id: number; text: string; live: boolean }[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pendingSel, setPendingSel] = useState<{ project: string; id: string } | null>(null);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenDraft, setTokenDraft] = useState("");
  // a pairing link (#pair=CODE) or a code typed at the gate: this device asks for its own token
  const [pairCode, setPairCode] = useState(takePairCode);
  const [pairLabel, setPairLabel] = useState(() => defaultDeviceLabel(navigator.userAgent));
  const [pairMsg, setPairMsg] = useState("");
  const [pairing, setPairing] = useState(false);
  const prevAgents = useRef<Record<string, boolean>>({});
  const firstPoll = useRef(true);
  const alertState = useRef<AlertState | null>(null); // avisos sonoros: estado entre polls (null = aún sin primer snapshot)
  const sheetRef = useRef<{ agentId: string | null; paneId?: string }>({ agentId: null }); // el poll vive en un efecto [] y lee esto
  const sheetActivePane = useRef<string | null | undefined>(undefined); // pane activo que reporta la hoja (undefined = aún sin reporte)
  // Focus mode: scope the panel to ONE tracked project (per device, localStorage). null = todo.
  // On phones the first visit asks "¿en qué vas a trabajar?" — on desktop it never interrupts.
  const [projectList, setProjectList] = useState<FocusProject[]>([]);
  const [focus, setFocus] = useState<FocusProject | null>(() => {
    try { const raw = localStorage.getItem("mt3k.focus"); return raw ? (JSON.parse(raw) as FocusProject) : null; } catch { return null; }
  });
  const [focusPickerOpen, setFocusPickerOpen] = useState(false);
  const focusAsked = useRef<boolean>(typeof localStorage !== "undefined" && localStorage.getItem("mt3k.focus") !== null);
  const pickFocus = (f: FocusProject | null) => {
    setFocus(f);
    try { localStorage.setItem("mt3k.focus", f ? JSON.stringify(f) : ""); } catch { /* private mode */ }
    focusAsked.current = true;
    setFocusPickerOpen(false);
    if (f) { setSelected(f.id); } // Knowledge Graph follows the focus
  };

  // server runs with MT3K_TOKEN and ours is missing/wrong → ask once, store in localStorage
  useEffect(() => {
    const onUnauthorized = () => setAuthNeeded(true);
    window.addEventListener("mt3k:unauthorized", onUnauthorized);
    return () => window.removeEventListener("mt3k:unauthorized", onUnauthorized);
  }, []);

  // dispositivo emparejado: comprueba si tiene permiso `run` para habilitar rueda interactiva en vivo
  useEffect(() => {
    if (!isDeviceToken()) { setCanType(true); return; }
    let alive = true;
    whoAmI().then((w) => {
      if (!alive || !w?.ok) return;
      setCanType(w.kind !== "device" || Boolean(w.scopes?.includes("run")));
    });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!canMosaic && mosaicOpen) setMosaicOpen(false);
  }, [canMosaic, mosaicOpen]);
  const confirmPairing = async () => {
    if (pairing) return;
    setPairing(true); setPairMsg("");
    const reply = await redeemPairing(pairCode, pairLabel.trim());
    setPairing(false);
    if (!reply.ok || !reply.token) { setPairMsg(reply.err ?? "no se pudo emparejar"); return; }
    setToken(reply.token);
    // start over as the new identity: nothing opened under the previous access stays on screen
    window.location.reload();
  };
  const saveToken = () => {
    if (!tokenDraft.trim()) return;
    if (looksLikeTypedPairCode(tokenDraft)) { setPairCode(normalizePairCode(tokenDraft)); setTokenDraft(""); setPairMsg(""); return; }
    setToken(tokenDraft.trim());
    window.location.reload(); // start over with the new access: graph data, status and streams all reload under it
  };

  const pushToast = (text: string, live: boolean, ms = 4500) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, live }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), ms);
  };

  const dismissToast = (id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  };

  // Avisos sonoros: agente que necesita input o termina. La lógica vive en lib/alert-sounds.
  // focusedKey = pane que la persona mira (hoja de terminal abierta y pestaña visible). El pane
  // activo lo reporta la hoja (onActivePaneChange); hasta el primer reporte se usa initialPaneId
  // o el único pane del agente.
  const raiseSoundAlerts = (rows: AgentRow[]) => {
    const statuses: Record<string, PaneSnapshot> = {};
    const labels: Record<string, AlertLabel> = {};
    for (const a of rows) for (const p of a.panes ?? []) {
      const key = paneAlertKey(agentKey(a), p.paneId);
      statuses[key] = { status: paneStatus(p), ...(p.turn !== undefined ? { turn: p.turn } : {}) };
      labels[key] = { who: a.name, where: p.name || p.cwd.split("/").filter(Boolean).pop() || p.label };
    }
    const { agentId, paneId } = sheetRef.current;
    const open = agentId ? rows.find((a) => agentKey(a) === agentId) : undefined;
    const reported = sheetActivePane.current;
    const sheetPane = reported !== undefined ? reported ?? undefined : paneId ?? (open?.panes?.length === 1 ? open.panes[0].paneId : undefined);
    const visible = typeof document === "undefined" || document.visibilityState === "visible";
    const focusedKey = open && sheetPane && visible ? paneAlertKey(agentKey(open), sheetPane) : null;
    const { events, state } = diffAlerts(alertState.current, statuses as StatusMap, Date.now(), { focusedKey });
    alertState.current = state;
    const cfg = loadSoundSettings();
    if (!cfg.enabled) return;
    const { cues, toasts: groups } = summarizeAlerts(events, cfg, (k) => labels[k] ?? { who: "Agente", where: "" });
    if (cues.length) void playAlertSequence(cues, cfg.volume);
    for (const t of groups) pushToast(t.text, t.kind === "blocked");
  };
  const raiseSoundAlertsRef = useRef(raiseSoundAlerts);
  raiseSoundAlertsRef.current = raiseSoundAlerts;
  useEffect(() => installAudioUnlock(), []);

  // Cuotas: un aviso cuando una cuenta llega al 85 % (desde ahí ese canal deja de recibir trabajo).
  // El primer reporte solo se recuerda: abrir el panel no repite avisos viejos.
  const { report: usageReport } = useUsage();
  const usageSeen = useRef<Record<string, number> | null>(null);
  useEffect(() => {
    if (!usageReport?.available || !usageReport.observedAt) return;
    const now = Date.now();
    const { crossings, next } = highCrossings(usageSeen.current, usageReport.accounts, now);
    usageSeen.current = next;
    for (const c of crossings) {
      const reset = fmtReset(c.window.resetsAt, now);
      pushToast(`⚠ ${c.accountId} al ${Math.round(c.window.usedPct)}% · ${windowLabel(c.window)}${reset ? ` · reinicia ${reset}` : ""}`, false, 9000);
    }
  }, [usageReport]);

  // daemon: poll system status on an interval (configurable in Settings) → live agent status
  useEffect(() => {
    if (embed) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let cancelled = false; // el cleanup del efecto (incl. StrictMode) descarta respuestas en vuelo
    let issued = 0; // número de cada request
    let applied = 0; // el último request cuya respuesta se aplicó: una respuesta más vieja que esa se descarta
    const tick = () => { const id = ++issued; getStatus().then((s) => {
      // se acepta cualquier respuesta MÁS NUEVA que la última aplicada (no solo la del último request: con el
      // servidor más lento que el intervalo, exigir "la última" dejaría el panel sin actualizar nunca)
      if (!s || cancelled || id <= applied) return;
      applied = id;
      setAgents(s.agents);
      setHerdrLive(s.herdrLive === true);
      if (s.projectList) {
        setProjectList(s.projectList);
        // phone + never asked + there are projects → ask once
        if (!focusAsked.current && s.projectList.length > 0 && window.innerWidth < 1024) { focusAsked.current = true; setFocusPickerOpen(true); }
      }
      if (!firstPoll.current) {
        for (const a of s.agents) {
          const tag = a.host ? `${a.name} @${a.host}` : a.name;
          if (a.running && prevAgents.current[agentKey(a)] === false) pushToast(`${tag} entró`, true);
          else if (!a.running && prevAgents.current[agentKey(a)] === true) pushToast(`${tag} salió`, false);
        }
      }
      raiseSoundAlertsRef.current(s.agents);
      prevAgents.current = Object.fromEntries(s.agents.map((a) => [agentKey(a), a.running]));
      firstPoll.current = false;
    }); };
    const start = () => {
      clearInterval(timer);
      tick();
      const ms = Number(localStorage.getItem("mt3k.refreshMs") ?? 10000);
      if (ms > 0) timer = setInterval(tick, ms);
    };
    start();
    window.addEventListener("mt3k:refresh-change", start);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener("mt3k:refresh-change", start); };
  }, [embed]);

  // keyboard shortcuts: Cmd/Ctrl+K or "/" → search · 1-9 → switch project
  useEffect(() => {
    if (embed) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPaletteOpen(true); return; }
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "/") { e.preventDefault(); setPaletteOpen(true); }
      else if (e.key >= "1" && e.key <= "9") {
        const p = manifest?.projects[Number(e.key) - 1];
        if (p) { setSelected(p.id); setPage("Knowledge Graph"); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [embed, manifest]);

  const loadManifest = useCallback((bust = "") => {
    fetch(`${BASE}data/manifest.json${bust}`, { headers: authHeaders() }).then((r) => {
      if (r.status === 401) window.dispatchEvent(new Event("mt3k:unauthorized"));
      if (!r.ok) throw new Error(`manifest ${r.status}`);
      return r.json();
    }).then((m: Manifest) => {
      setManifest(m);
      setSelected((cur) => cur || m.projects[0]?.id || "");
    }).catch(() => setManifest({ projects: [], builtAt: null }));
  }, []);

  useEffect(() => { if (!embed) loadManifest(); }, [embed, loadManifest]);

  // on first manifest load, a device with focus lands on ITS project (manual browsing after that wins)
  const didInitSelect = useRef(false);
  useEffect(() => {
    if (didInitSelect.current || !manifest || !focus) return;
    if (manifest.projects.some((pr) => pr.id === focus.id)) { setSelected(focus.id); didInitSelect.current = true; }
  }, [manifest, focus]);

  useEffect(() => {
    if (!selected) return;
    setData(null);
    fetch(`${BASE}data/${selected}.json?t=${Date.now()}`, { headers: authHeaders() }).then((r) => r.json()).then(setData).catch(() => {});
  }, [selected]);

  const onRefresh = async () => {
    if (!selected || refreshing) return;
    setRefreshing(true);
    await refreshProject(selected);
    loadManifest(`?t=${Date.now()}`);
    const r = await fetch(`${BASE}data/${selected}.json?t=${Date.now()}`, { headers: authHeaders() }).then((x) => x.json()).catch(() => null);
    if (r) setData(r);
    setRefreshing(false);
  };

  const goProject = (id: string) => { setSelected(id); setPage("Knowledge Graph"); };
  // display filter under focus: keep panes whose cwd lives inside the project; keep agents that
  // can still act there (launchable → open a session in the project; web-UI agents are transversal)
  const inFocus = (cwd: string) => !!focus && (cwd === focus.path || cwd.startsWith(focus.path + "/"));
  const viewAgents = !focus ? agents : agents
    .map((a) => ({ ...a, panes: (a.panes ?? []).filter((pn) => inFocus(pn.cwd)) }))
    // matching sessions always show (any host — a clone of the project elsewhere matches by cwd);
    // otherwise only LOCAL agents that can act here (launch into the project / ACP chat / web UIs)
    .filter((a) => (a.panes && a.panes.length > 0) || (!a.host && (a.launchable || a.acpChat === true || !!a.webPort || !!a.webOff)))
    .map((a) => ({ ...a, running: (a.panes && a.panes.length > 0) || !!a.webPort ? a.running : false }));
  const onlineCount = agents.filter((a) => a.online).length;
  const runningCount = agents.filter((a) => a.running).length;
  // same rule as the waiting lists: a session waits when its pane status is blocked
  const waitingCount = agents.reduce((n, a) => n + (a.panes ?? []).filter((p) => paneStatus(p) === "blocked").length, 0);
  // the ambient backdrop takes its third light from the fleet: calm, working (green) or waiting on someone (amber)
  useEffect(() => { applyFleetState(fleetState(runningCount, waitingCount)); }, [runningCount, waitingCount]);
  // one entry per agent brand across hosts: the header shows each logo once with its live count
  const runningByAgent = agents.filter((a) => a.running).reduce<{ id: string; name: string; logo?: string; count: number }[]>((acc, a) => {
    const seen = acc.find((r) => r.id === a.id);
    return seen
      ? acc.map((r) => (r.id === a.id ? { ...r, count: r.count + 1 } : r))
      : [...acc, { id: a.id, name: a.name, logo: a.logo, count: 1 }];
  }, []);
  // open the shared terminal sheet (from the room or the sidebar). We key by host:id so the sheet
  // tracks the live agent (panes refresh on each poll) even across federated hosts.
  const openAgent = (a: AgentRow) => { setSheetInitialPane(null); setSheetInitialPaneId(undefined); setSheetAgentId(agentKey(a)); setNavOpen(false); };
  const openPane = (a: AgentRow, paneId: string) => { setSheetInitialPane(null); setSheetInitialPaneId(paneId); setSheetAgentId(agentKey(a)); setNavOpen(false); };
  const switchSheetAgent = (nextAgent: AgentRow, initialPane: PaneRef) => {
    setSheetInitialPane(initialPane);
    setSheetInitialPaneId(initialPane.paneId);
    setSheetAgentId(agentKey(nextAgent));
  };
  const expandFromMosaic = (a: AgentRow, paneId: string) => { setMosaicOpen(false); setSheetInitialPane(null); setSheetInitialPaneId(paneId); setSheetAgentId(agentKey(a)); };
  const localChatAgents = useMemo(() => availableLocalChatAgents(agents), [agents]);
  // Reopening the panel lands on the session that was on screen last time. It is tried while the agent
  // lists arrive (federated hosts answer later) and dropped once the user opens anything or the wait is over.
  const restore = useRef({ pending: true, since: Date.now() });
  useEffect(() => {
    if (!restore.current.pending) return;
    if (sheetAgentId || Date.now() - restore.current.since > RESTORE_WINDOW_MS) { restore.current.pending = false; return; }
    const saved = readSession();
    if (!saved) { restore.current.pending = false; return; }
    const lists = agents.map((a) => ({ key: agentKey(a), panes: (a.panes ?? []).map((p) => p.paneId) }));
    if (!sessionStillOpen(saved, lists)) return;
    restore.current.pending = false;
    setSheetInitialPane(null); setSheetInitialPaneId(saved.pane); setSheetAgentId(saved.agent);
  }, [agents, sheetAgentId]);
  // terminal links (file paths, local branches) → Files page at that path; closes the overlays on top
  const openInFiles = useCallback((path: string, host?: string) => {
    setFilesRequest({ path, host, nonce: Date.now() });
    setPage("Files"); setSheetAgentId(null); setSheetInitialPaneId(undefined); setMosaicOpen(false);
  }, []);
  sheetRef.current = { agentId: sheetAgentId, paneId: sheetInitialPaneId };
  // header shortcut to the first session that is waiting on someone (explicit click only; nothing moves on its own)
  const waitingPanes = viewAgents.flatMap((a) => (a.panes ?? []).filter((p) => paneStatus(p) === "blocked").map((p) => ({ agent: a, paneId: p.paneId, label: p.label ?? a.name })));
  // Agents View has its own waiting list with a row to confirm; the shortcut is for the other screens
  const waitingTarget = page === "Agents View" ? null : waitingPanes[0] ?? null;
  const sheetAgent = sheetAgentId ? agents.find((a) => agentKey(a) === sheetAgentId) ?? null : null;
  const viewSessions = viewAgents.flatMap((a) => (a.panes ?? []).map((p) => ({ agent: a, pane: p })));

  return (
    <div className="app-root relative flex h-screen supports-[height:100dvh]:h-dvh overflow-hidden text-white">
      {embed ? (
        !authNeeded && !pairCode && <EmbeddedPane query={embed} canType={canType} onToast={pushToast} />
      ) : <>
      <div className="ambient" aria-hidden><i className="orb-a" /><i className="orb-b" /><i className="orb-c" /><i className="grain" /></div>
      {/* mobile backdrop */}
      {navOpen && <div className="backdrop-enter fixed inset-0 z-30 bg-black/55 lg:hidden" onClick={() => setNavOpen(false)} />}

      {/* sidebar — static on lg, slide-in drawer on mobile */}
      <aside style={{ paddingTop: "calc(1rem + env(safe-area-inset-top))", paddingLeft: "calc(1rem + env(safe-area-inset-left))" }}
        className={`glass-chrome fixed inset-y-0 left-0 z-40 flex w-[228px] shrink-0 flex-col rounded-r-[22px] p-4 transition-transform ${navOpen ? "duration-[var(--dur-sheet)]" : "duration-200"} ease-[var(--ease-drawer)] motion-reduce:transition-none lg:my-2.5 lg:ml-2.5 lg:translate-x-0 lg:rounded-[22px] ${navHidden ? "lg:hidden" : "lg:static"} ${navOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="mb-4 flex shrink-0 items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="brand-live shrink-0">
              <div className="grid h-9 w-9 place-items-center overflow-hidden rounded-xl border border-white/15 bg-ink-900 shadow-[0_0_18px_-6px] shadow-accent">
                <img src={`${BASE}logo.png`} alt="MT3K" className="h-7 w-7 object-contain" />
              </div>
            </div>
            <div>
              <div className="text-sm font-semibold leading-tight">MT3K Agent OS</div>
              <div className="font-mono text-[10px] uppercase tracking-wider text-white/40">Operator</div>
            </div>
          </div>
          <button onClick={() => setNavOpen(false)} className="text-white/40 hover:text-white lg:hidden"><CloseIcon className="h-5 w-5" /></button>
        </div>

        <nav className="side-nav shrink-0">
          {NAV.map(({ name, Icon, ...rest }) => (
            <button key={name} onClick={() => { setPage(name); setNavOpen(false); }} aria-current={page === name ? "page" : undefined}
              title={name} className={`nav-item flex min-w-0 items-center gap-3 px-3 py-1.5 text-left text-sm ${page === name ? "" : "text-white/60 hover:bg-white/[0.06] hover:text-white"}`}>
              <Icon className="h-[18px] w-[18px] shrink-0" />
              <span className="nav-long truncate">{name}</span>
              <span className="nav-short truncate">{"short" in rest ? rest.short : name}</span>
            </button>
          ))}
        </nav>

        <div className="mt-4 mb-2 flex shrink-0 items-center justify-between">
          <span className="font-mono text-[10px] uppercase tracking-wider text-white/35">Agents</span>
          <span className="font-mono text-[10px] text-emerald-300/70">{runningCount} live</span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain">
          {viewAgents.map((a) => {
            const sendable = (a.panes?.length ?? 0) > 0;
            const caps = a.capabilities;
            // Mismo criterio que AgentsView: web-external abrible si view.supported + url; sin capabilities → legado
            const openable = caps
              ? sendable
                || (caps.launch?.supported && !!a.launchable)
                || !!a.webPort
                || !!a.webOff
                || (caps.view?.supported && !!a.url && !sendable)
              : sendable || !!a.launchable || !!a.webPort || !!a.webOff;
            const cls = `flex items-center gap-2.5 shrink-0 rounded-xl border px-3 py-1 text-left font-mono text-xs transition ${
              a.running ? "border-emerald-300/30 bg-emerald-400/[0.12] font-semibold text-white/90 shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]" : a.online ? "border-white/[0.07] bg-white/[0.03] text-white/60" : "border-white/[0.05] text-white/30"
            } ${openable ? "cursor-pointer hover:border-accent/50 hover:bg-accent/10" : ""}`;
            // brand logo + a status dot at its corner (amber = waiting for input, green = working)
            const logo = (
              <span className="relative shrink-0">
                <AgentLogo id={a.id} online={a.online} className="h-[18px] w-[18px]" />
                {a.running && (
                  <span className={`absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 animate-pulse rounded-full ring-2 ring-black/60 ${a.waiting ? "bg-amber-400 shadow-[0_0_6px] shadow-amber-400" : "bg-emerald-400 shadow-[0_0_6px] shadow-emerald-400"}`} />
                )}
              </span>
            );
            const label = (
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate">{a.name}</span>
                {a.host && <span className="shrink-0 rounded border border-sky-400/30 bg-sky-400/10 px-1 text-[9px] text-sky-300">{a.host}</span>}
              </span>
            );
            // clickable quick-access: live session → terminal (⌨), launchable-only → spawn one (▶)
            return openable ? (
              <button key={agentKey(a)} onClick={() => openAgent(a)} title={sendable ? `abrir terminal · ${a.name}` : `abrir sesión · ${a.name}`} className={cls}>
                {logo}
                {label}
                <span className="ml-auto shrink-0 text-[10px] text-accent">{a.waiting ? "⏳" : sendable ? `⌨${(a.panes?.length ?? 0) > 1 ? a.panes!.length : ""}` : "▶"}</span>
              </button>
            ) : (
              <div key={agentKey(a)} className={cls}>
                {logo}
                {label}
                {a.running && <span className="ml-auto shrink-0 text-[9px] text-emerald-300">live</span>}
              </div>
            );
          })}
        </div>
        <div className="mt-2 shrink-0">
          <div className="mb-2 flex gap-1.5 border-t border-white/[0.08] pt-2">
            {SOCIALS.map(({ name, href, Icon }) => (
              <a key={name} href={href} target="_blank" rel="noopener noreferrer" title={name}
                className="grid h-8 flex-1 place-items-center rounded-lg border border-white/[0.08] bg-white/[0.03] text-white/50 transition hover:-translate-y-0.5 motion-reduce:hover:translate-y-0 hover:border-accent/50 hover:text-accent hover:shadow-[0_0_18px_-8px] hover:shadow-accent">
                <Icon className="h-4 w-4" />
              </a>
            ))}
          </div>
          <button onClick={() => { setPage("Settings"); setNavOpen(false); }} aria-current={page === "Settings" ? "page" : undefined}
            className={`nav-item flex w-full items-center gap-3 px-3 py-1.5 text-left text-sm ${page === "Settings" ? "" : "text-white/55 hover:bg-white/[0.06] hover:text-white"}`}>
            <SettingsIcon className="h-[18px] w-[18px]" /> Settings
          </button>
        </div>
      </aside>

      {/* main */}
      <main className={`flex min-w-0 flex-1 flex-col ${page === "Agents View" ? "" : "has-dock"}`}>
        <header style={{ paddingTop: `calc(${page === "Agents View" ? "0.375rem" : "0.75rem"} + env(safe-area-inset-top))` }}
          className={`glass-chrome relative z-20 flex items-center justify-between gap-3 border-x-0 border-t-0 px-4 sm:px-5 lg:mx-2.5 lg:mt-2.5 lg:rounded-2xl lg:border ${page === "Agents View" ? "py-1.5" : "py-3"}`}>
          <div className="flex min-w-0 items-center gap-3">
            <button onClick={() => setNavOpen(true)} aria-label="abrir menú" className="text-white/60 hover:text-white lg:hidden"><MenuIcon className="h-5 w-5" /></button>
            <button onClick={toggleNavHidden} aria-label={navHidden ? "mostrar menú" : "esconder menú"} title={navHidden ? "mostrar menú" : "esconder menú"} aria-pressed={navHidden} className="hidden text-white/50 hover:text-white lg:block"><MenuIcon className="h-5 w-5" /></button>
            <div className="truncate text-sm">
              <span className="text-white/50 sm:font-mono sm:uppercase sm:tracking-[0.14em]">Operator</span>
              <span className="mx-2 font-mono text-accent/70">/</span>
              <span className="font-medium">{page === "Knowledge Graph" ? (data?.meta.name ?? "local") : page}</span>
            </div>
          </div>
          <div className="flex items-center gap-2 sm:gap-3">
            {projectList.length > 0 && (
              <button onClick={() => setFocusPickerOpen(true)} title="enfocar el panel en un proyecto"
                className={`glass-chip shrink-0 px-3 py-1 font-mono text-xs transition ${focus ? "!border-accent/50 !bg-accent/15 text-accent" : "text-white/60 hover:text-white"}`}>
                ◎ {focus ? focus.name : "todo"}
              </button>
            )}
            {page === "Knowledge Graph" && (
              <button onClick={onRefresh} disabled={refreshing}
                className="glass-chip shrink-0 px-3 py-1.5 text-xs text-white/70 transition hover:text-white disabled:opacity-40">
                {refreshing ? "↻ …" : "↻ Refresh"}
              </button>
            )}
            {waitingTarget && (
              <button onClick={() => openPane(waitingTarget.agent, waitingTarget.paneId)} title={`${waitingPanes.length} esperan respuesta · abrir ${waitingTarget.label}`}
                className="glass-chip flex shrink-0 items-center gap-1.5 !border-amber-300/40 !bg-amber-400/15 px-3 py-1 font-mono text-xs text-amber-200 transition hover:!bg-amber-400/25">
                <span aria-hidden>⏳</span>{waitingPanes.length}<span className="hidden sm:inline"> {waitingPanes.length === 1 ? "espera" : "esperan"}</span>
              </button>
            )}
            <div className="glass-chip flex shrink-0 items-center gap-2 px-3 py-1 text-xs sm:font-mono">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px] shadow-emerald-400" />
              <span className="text-emerald-300">{runningCount} live</span>
              <span className="hidden text-white/25 sm:inline">·</span>
              <span className="hidden text-white/45 sm:inline">{onlineCount} ready</span>
              {runningCount > 0 && (
                <span className="hidden items-center gap-2 xl:flex">
                  <span className="text-white/25">·</span>
                  {runningByAgent.map((r) => (
                    <span key={r.id} title={`${r.name}: ${r.count} en vivo`} className="flex items-center gap-1 font-mono text-white/60">
                      <AgentLogo id={r.id} logo={r.logo} online className="h-3.5 w-3.5" />
                      {r.count > 1 && <span aria-hidden className="tabular-nums text-white/40">×{r.count}</span>}
                      <span className="sr-only">{r.name} {r.count}</span>
                    </span>
                  ))}
                </span>
              )}
            </div>
          </div>
        </header>

        <Suspense fallback={<PageLoading />}>
        {page === "Knowledge Graph" && <KnowledgeGraph manifest={manifest} selected={selected} setSelected={setSelected} data={data} onReload={() => loadManifest(`?t=${Date.now()}`)} pendingSel={pendingSel} onPendingDone={() => setPendingSel(null)} />}
        {page === "Home" && <Home manifest={manifest} go={goProject} />}
        {page === "Skills" && <Skills />}
        {page === "Memory" && <Memory />}
        {page === "Activity" && <Activity />}
        {page === "Files" && <Files onToast={pushToast} focusPath={focus?.path} request={filesRequest} onRequestHandled={() => setFilesRequest(null)} />}
        {page === "Agents View" && (
          <AgentsView
            agents={viewAgents}
            onOpen={openAgent}
            onOpenPane={openPane}
            onOpenMosaic={canMosaic ? () => setMosaicOpen(true) : undefined}
            onToast={pushToast}
            onOpenPath={openInFiles}
            focusPath={focus?.path}
            herdrLive={herdrLive}
            canType={canType}
          />
        )}
        {page === "Settings" && <Settings manifest={manifest} onChanged={() => loadManifest(`?t=${Date.now()}`)} />}
        </Suspense>
      </main>

      {/* phones: a floating glass dock for the screens used most; the drawer keeps the full menu */}
      {!navOpen && !sheetAgent && !(mosaicOpen && canMosaic) && page !== "Agents View" && (
        <nav className="dock glass-pop" aria-label="pantallas">
          {DOCK.map(({ name, Icon }) => (
            <button key={name} onClick={() => setPage(name)} aria-label={name} aria-current={page === name ? "page" : undefined}>
              <Icon className="h-5 w-5" />
            </button>
          ))}
          <button onClick={() => setNavOpen(true)} aria-label="más"><MenuIcon className="h-5 w-5" /></button>
        </nav>
      )}

      {paletteOpen && (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          onPick={(h: SearchHit) => { setSelected(h.project); setPage("Knowledge Graph"); setPendingSel({ project: h.project, id: h.id }); setPaletteOpen(false); }}
        />
      )}

      {/* shared terminal/compose sheet — opened from Agents View or the sidebar quick-access list */}
      <AgentTerminalSheet agent={sheetAgent} initialPaneId={sheetInitialPaneId} initialPane={sheetInitialPane} chatAgents={localChatAgents} onSwitchAgent={switchSheetAgent} projects={manifest?.projects ?? []} focusProjectId={focus?.id} focusPath={focus?.path} onClose={() => { forgetSession(); setSheetAgentId(null); setSheetInitialPaneId(undefined); setSheetInitialPane(null); }} onToast={pushToast} onOpenPath={openInFiles} onActivePaneChange={(id) => { sheetActivePane.current = id; if (id && sheetRef.current.agentId) rememberSession({ agent: sheetRef.current.agentId, pane: id }); }} herdrLive={herdrLive} canType={canType} />

      <Mosaic open={mosaicOpen && canMosaic} sessions={viewSessions} onClose={() => setMosaicOpen(false)} onExpand={expandFromMosaic} onToast={pushToast} onOpenPath={openInFiles} herdrLive={herdrLive} canType={canType} />

      {/* Focus picker — mobile first-visit asks here; the header chip reopens it anywhere */}
      {focusPickerOpen && (
        <>
          <div className="backdrop-enter fixed inset-0 z-[75] bg-black/60 backdrop-blur-sm" onClick={() => { focusAsked.current = true; try { if (localStorage.getItem("mt3k.focus") === null) localStorage.setItem("mt3k.focus", ""); } catch { /* private */ } setFocusPickerOpen(false); }} />
          <div className="glass-pop sheet-enter sheet-center fixed inset-x-0 bottom-0 z-[80] mx-auto w-full max-w-md rounded-t-[22px] p-4 sm:bottom-auto sm:top-1/3 sm:rounded-[22px]"
            style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom))" }}>
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20 sm:hidden" />
            <h2 className="mb-1 text-sm font-semibold">¿En qué vas a trabajar?</h2>
            <p className="mb-3 font-mono text-[11px] text-white/45">enfoca agentes, files y el grafo en un proyecto — se recuerda en este dispositivo</p>
            <div className="flex max-h-[60dvh] flex-col gap-1.5 overflow-y-auto overscroll-contain pr-0.5">
              <button onClick={() => pickFocus(null)}
                className={`rounded-xl border px-3 py-2.5 text-left font-mono text-xs transition ${!focus ? "border-accent/60 bg-accent/15 text-white" : "border-ink-line bg-ink-850/50 text-white/70 hover:border-accent/40"}`}>
                🌐 Todo — la sala de control completa
              </button>
              {projectList.map((pr) => (
                <button key={pr.id} onClick={() => pickFocus(pr)}
                  className={`rounded-xl border px-3 py-2.5 text-left transition ${focus?.id === pr.id ? "border-accent/60 bg-accent/15" : "border-ink-line bg-ink-850/50 hover:border-accent/40"}`}>
                  <span className="block font-mono text-xs text-white">{pr.name}</span>
                  <span className="block truncate font-mono text-[10px] text-white/35">{pr.path}</span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      </>}

      {/* token gate — shows when the server requires MT3K_TOKEN and ours is missing/wrong */}
      {pairCode && (
        <div className="fixed inset-0 z-[81] grid place-items-center bg-black/70 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="pair-title">
          <div className="glass-pop w-[min(380px,92%)] rounded-[22px] p-5">
            <div id="pair-title" className="mb-1 font-mono text-sm font-semibold">Emparejar este dispositivo</div>
            <p className="mb-3 font-mono text-[11px] text-white/55">Código <span className="text-white/85">{formatPairCode(pairCode)}</span>. Este navegador recibe su propio acceso, con los permisos que eligió el dueño del panel, y se puede revocar desde Settings.</p>
            {getToken() && <p className="mb-3 font-mono text-[11px] text-amber-300/80">Este navegador ya tiene un acceso guardado; al emparejar se reemplaza.</p>}
            <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-white/45" htmlFor="pair-label">Nombre del dispositivo</label>
            <input id="pair-label" value={pairLabel} onChange={(e) => setPairLabel(e.target.value)} maxLength={100} autoFocus
              onKeyDown={(e) => { if (e.key === "Enter") void confirmPairing(); }}
              className="mb-3 w-full rounded-lg border border-ink-line bg-ink-850/60 px-3 py-2 font-mono text-sm text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none" />
            <div className="flex gap-2">
              <button disabled={pairing} onClick={() => { setPairCode(""); setPairMsg(""); }} className="flex-1 rounded-lg border border-white/10 px-4 py-2 text-sm text-white/70 transition hover:border-white/25">cancelar</button>
              <button onClick={() => void confirmPairing()} disabled={pairing}
                className="flex-1 rounded-lg bg-accent/20 px-4 py-2 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
                {pairing ? "emparejando…" : "emparejar"}
              </button>
            </div>
            {pairMsg && <p className="mt-2 text-center font-mono text-[11px] text-amber-300/80" role="alert">{pairMsg}</p>}
          </div>
        </div>
      )}
      {authNeeded && !pairCode && (
        <div className="fixed inset-0 z-[80] grid place-items-center bg-black/70 backdrop-blur-sm">
          <div className="glass-pop w-[min(360px,90%)] rounded-[22px] p-5">
            <div className="mb-1 font-mono text-sm font-semibold">🔐 Acceso requerido</div>
            <p className="mb-3 font-mono text-[11px] text-white/45">Este panel pide acceso. Escribe el código de emparejamiento que te dio el dueño, o pega el token del servidor. Queda guardado en este navegador.</p>
            <input value={tokenDraft} onChange={(e) => setTokenDraft(e.target.value)} type="password" placeholder="XXXXX-XXXXX o token…" autoFocus
              onKeyDown={(e) => { if (e.key === "Enter") saveToken(); }}
              className="mb-3 w-full rounded-lg border border-ink-line bg-ink-850/60 px-3 py-2 font-mono text-sm text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none" />
            <button onClick={saveToken} disabled={!tokenDraft.trim()}
              className="w-full rounded-lg bg-accent/20 px-4 py-2 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
              guardar y conectar
            </button>
            {getToken() && <p className="mt-2 text-center font-mono text-[10px] text-amber-300/70">el acceso guardado fue rechazado o revocado: vuelve a emparejar o pega el token</p>}
          </div>
        </div>
      )}

      {/* agent notifications — top-right: bottom-right sat on top of the terminal sheet's
          compose bar (z-60) and covered the send button right when you needed it */}
      <div className="pointer-events-none fixed right-4 z-[70] flex flex-col gap-2"
        style={{ top: "calc(4.25rem + env(safe-area-inset-top))" }}>
        {toasts.map((t) => (
          <div
            key={t.id}
            title="toca para cerrar"
            role="button"
            tabIndex={0}
            onClick={() => dismissToast(t.id)}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); dismissToast(t.id); } }}
            className={`glass-pop glass-solid toast-enter pointer-events-auto flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-2 text-sm ${t.live ? "text-emerald-200" : "text-white/75"}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${t.live ? "animate-pulse bg-emerald-400" : "bg-white/30"}`} /> {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
