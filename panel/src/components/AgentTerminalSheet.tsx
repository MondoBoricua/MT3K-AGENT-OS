import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentRow, PaneRef, PaneEvent } from "../lib/api";
import { sendToPane, sendKey, launchAgent, startAcpChat, sendAcpPrompt, resumableFor, killPane, getToken, isDeviceToken, getMacros, getHosts, uploadFile, UPLOAD_MAX_MB, paneResize, setPaneLabel, webStart, webRestart, webStop, agentKey, type FedHost } from "../lib/api";
import { applyPaneEvent } from "../lib/pane-stream";
import { HERDR_UNAVAILABLE_TITLE, KILL_CONFIRM_HERDR_FOREIGN, isHerdrPane, isHerdrPaneId, killPlan, needsForceRetry } from "../lib/herdr-pane";
import {
  isAcpPane,
  isAcpPaneId,
  reconcileChatAgentId,
  resolveChatLaunchTarget,
  resolveStartedChatAgent,
} from "../lib/acp-chat";
import { HerdrBadge } from "./HerdrBadge";
import { AlwaysApproveBadge, ChatBadge } from "./ChatBadge";
import ChatView from "./ChatView";
import { usePaneStream } from "../lib/use-pane-stream";
import { attachKind, attachUploadName } from "../lib/attach-kind";
import { paneStatus, statusLabel, statusTone } from "../lib/pane-status";
import {
  accumulateWheelDelta,
  initialAltWheelSession,
  measuredLineHeightPx,
  normalizeWheelDeltaPx,
  runAltWheelDrain,
  wheelLineThresholdPx,
} from "../lib/alt-pane-wheel";
import AgentLogo from "./AgentLogo";
import { TerminalLine } from "./TerminalLines";
import { useTerminalLinks } from "../lib/use-terminal-links";
import { usePathPreview } from "../lib/use-path-preview";
import { PathPreviewCard } from "./PathPreviewCard";

import { useTermRenderer, useHerdrLive, useKittyImages, TerminalBoundary, type TermRenderer } from "../lib/term-renderer";
import { LIVE_SCROLLBACK, isLiveViewActive, shouldShowLiveFallback, shouldUseHerdrLive } from "../lib/pane-live";
import { TERMINAL_DEFAULT_CANVAS_BG, detectTerminalCanvasBgFromLines, resolvedTerminalCanvasBg } from "../lib/terminal-canvas-bg";
import { useLiveFit, useLiveFitSync } from "../lib/use-live-fit";
import { isNarrowViewport } from "../lib/live-fit";
import { usePaneLive } from "../lib/use-pane-live";
import { LiveFitButton } from "./LiveFitButton";
import type { XtermViewHandle } from "./XtermView";

const XtermView = lazy(() => import("./XtermView"));

type Props = {
  agent: AgentRow | null; // the agent whose terminal/compose sheet is open (null = closed)
  initialPaneId?: string; // optional paneId to jump straight into fullscreen (e.g. from Mosaic)
  initialPane?: PaneRef | null; // optional just-launched pane when switching agents on chat start
  chatAgents?: AgentRow[]; // local agents supporting ACP chat on this host
  onSwitchAgent?: (nextAgent: AgentRow, initialPane: PaneRef) => void; // switch sheet when launching chat of another agent
  projects?: { id: string; name: string }[]; // tracked repos, offered as launch targets
  focusProjectId?: string; // Focus mode: preselect this project when opening a new session
  focusPath?: string; // Focus mode: scope the visible sessions to this path and auto-launch into it
  onClose: () => void;
  onToast?: (text: string, live: boolean, ms?: number) => void;
  onOpenPath?: (path: string, host?: string) => void; // file/branch links in the terminal → Files explorer
  onActivePaneChange?: (paneId: string | null) => void; // pane activo (null = ninguno o hoja cerrada), para los avisos sonoros
  herdrLive?: boolean; // servidor soporta terminal en vivo (Herdr Core)
  canType?: boolean; // el llamador puede interactuar (rueda en TUI con mouse tracking)
};

// Narrow screens, HTML renderer: lines keep their terminal width (pan sideways) instead of
// wrapping, so the font may shrink below the old 11 px floor before the pan kicks in.
const HTML_MIN_FONT_NARROW_PX = 8;

// status pill palette in the session picker (same as PaneTile)
const PICKER_TONE_CLS = {
  emerald: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
  amber: "border-amber-400/40 bg-amber-400/10 text-amber-200",
  sky: "border-sky-400/40 bg-sky-400/10 text-sky-200",
  muted: "border-ink-line bg-ink-850/60 text-white/50",
} as const;

// Shared sheet: session picker → fullscreen terminal (live view + docked compose).
// Used from both Agents View (the room) and the sidebar quick-access list.
// One session → opens straight into fullscreen; many → pick one, then fullscreen.
export default function AgentTerminalSheet({ agent, initialPaneId, initialPane = null, chatAgents = [], onSwitchAgent, projects = [], focusProjectId, focusPath, onClose, onToast, onOpenPath, onActivePaneChange, herdrLive = false, canType = true }: Props) {
  const [paneId, setPaneId] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [enterOnSend, setEnterOnSend] = useState(true);
  const [enterSends, setEnterSends] = useState(() => {
    try { return localStorage.getItem("mt3k.enterSends") !== "false"; }
    catch { return true; }
  });
  // En angosto: macros + checkboxes viven en un panel plegable (cerrado por defecto salvo localStorage).
  const [sheetExtrasOpen, setSheetExtrasOpen] = useState(() => {
    try { return localStorage.getItem("mt3k.sheetExtrasOpen") === "true"; }
    catch { return false; }
  });
  const [sending, setSending] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [term, setTerm] = useState<string[]>([]);
  const latestTerm = useRef<string[]>([]);
  // launch flow (agent has no live pane yet): pick a project ("" = free-form path) + spawn
  const [launched, setLaunched] = useState<PaneRef | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchProject, setLaunchProject] = useState<string>("");
  const [launchCwd, setLaunchCwd] = useState("~");
  const [launchMode, setLaunchMode] = useState<"terminal" | "chat">("terminal");
  const [chatAgentId, setChatAgentId] = useState<string>("");
  const [resumable, setResumable] = useState<boolean | null>(null);
  const resumeRequest = useRef(0);
  const resumeTarget = useRef<string | null>(null);
  const [missingDir, setMissingDir] = useState(false); // free-form path doesn't exist → offer to create it
  const [showLaunch, setShowLaunch] = useState(false); // force the launch form even when sessions exist (＋ nueva sesión)
  const [killed, setKilled] = useState<string[]>([]); // panes we killed but the status poll hasn't dropped yet
  const [labelOverrides, setLabelOverrides] = useState<Record<string, string>>({}); // immediate rename feedback before next status poll
  const [firstPrompt, setFirstPrompt] = useState(""); // optional first message pasted once the CLI boots
  const [macros, setMacros] = useState<string[]>([]); // one-tap quick prompts for the compose bar
  const [fedHosts, setFedHosts] = useState<FedHost[]>([]); // to build web-UI links for federated agents
  const [webStarting, setWebStarting] = useState(false); // "prender UI web" in flight
  const [uploading, setUploading] = useState(false); // screenshot upload in flight
  const fileRef = useRef<HTMLInputElement>(null); // hidden file input behind the 📎 button
  const composeNarrowRef = useRef<HTMLTextAreaElement>(null); // textarea de una línea en móvil (crece hasta 4)
  const [preference, setRenderer] = useTermRenderer();
  const [herdrLivePref] = useHerdrLive();
  const [kittyImagesPref] = useKittyImages();
  const [failed, setFailed] = useState(false);
  const renderer: TermRenderer = failed ? "html" : preference;
  const htmlCanvasBg = useMemo(() => {
    if (renderer !== "html") return TERMINAL_DEFAULT_CANVAS_BG;
    return resolvedTerminalCanvasBg(detectTerminalCanvasBgFromLines(term));
  }, [term, renderer]);
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => setFailed(false), [preference]);
  const termRef = useRef<HTMLPreElement>(null);
  const xtermCopyRef = useRef<XtermViewHandle>(null);
  const stickToBottom = useRef(true); // auto-scroll only while the user is at the bottom — scrolling up must not fight the live feed
  const [scrolledUp, setScrolledUp] = useState(false); // mirrors stickToBottom for the "↓ al final" pill
  const host = agent?.host; // set → this agent lives on a federated host; every tmux call is proxied there

  useEffect(() => {
    getMacros().then((r) => { if (r?.macros) setMacros(r.macros); });
    getHosts().then((r) => { if (r?.hosts) setFedHosts(r.hosts); });
  }, []);

  // a just-launched pane isn't in agent.panes until the next status poll — merge it in meanwhile.
  // Under Focus the sheet only surfaces this project's sessions (same rule as the wall).
  const inFocusCwd = (cwd: string) => !focusPath || cwd === focusPath || cwd.startsWith(focusPath + "/");
  const basePanes: PaneRef[] = (agent?.panes ?? []).filter((p) => !killed.includes(p.paneId) && inFocusCwd(p.cwd));
  const rawPanes: PaneRef[] = launched && !basePanes.some((p) => p.paneId === launched.paneId) ? [...basePanes, launched] : basePanes;
  const panes: PaneRef[] = rawPanes.map((p) =>
    Object.prototype.hasOwnProperty.call(labelOverrides, p.paneId)
      ? { ...p, name: labelOverrides[p.paneId] || undefined }
      : p,
  );
  const activePane = panes.find((p) => p.paneId === paneId) ?? (panes.length === 1 ? panes[0] : null);
  const paneToWatch = activePane?.paneId;
  useEffect(() => setToolsOpen(false), [paneToWatch, fullscreen]);
  const activePaneCb = useRef(onActivePaneChange);
  activePaneCb.current = onActivePaneChange;
  useEffect(() => { activePaneCb.current?.(paneToWatch ?? null); }, [paneToWatch]);
  useEffect(() => () => activePaneCb.current?.(null), []);
  const links = useTerminalLinks({ cwd: activePane?.cwd, host, onOpenPath });

  // reset whenever a different agent is opened (by host:id); a single-pane agent jumps straight to fullscreen.
  // launch target is remembered per agent+host (localStorage) so repeat opens are one tap.
  const aKey = agent ? agentKey(agent) : undefined;
  useEffect(() => {
    const hasInitial = Boolean(
      initialPaneId &&
        (agent?.panes?.some((p) => p.paneId === initialPaneId) || initialPane?.paneId === initialPaneId),
    );
    const single = !!agent && agent.panes?.length === 1;
    setPaneId(hasInitial ? initialPaneId! : single ? agent!.panes![0].paneId : null);
    setText(""); setFullscreen(hasInitial || single); setTerm([]);
    let proj = "", cwd = "~";
    try {
      const saved = JSON.parse(localStorage.getItem(`mt3k.launch.${aKey}`) ?? "{}");
      // projects come from the LOCAL manifest — a remote host launches by path only
      if (!agent?.host && saved.projectId && projects.some((p) => p.id === saved.projectId)) proj = saved.projectId;
      else if (saved.cwd) cwd = saved.cwd;
    } catch { /* corrupt/absent → defaults */ }
    // Focus mode wins over the remembered target: new sessions land in the focused project
    if (!agent?.host && focusProjectId && projects.some((p) => p.id === focusProjectId)) proj = focusProjectId;
    setLaunched(initialPane && initialPane.paneId === initialPaneId ? initialPane : null);
    setLaunching(false); setLaunchProject(proj); setLaunchCwd(cwd); setLaunchMode("terminal"); setChatAgentId(agent?.id ?? ""); setMissingDir(false); setShowLaunch(false); setKilled([]); setLabelOverrides({}); setFirstPrompt("");
  }, [aKey, initialPaneId, initialPane]); // eslint-disable-line react-hooks/exhaustive-deps

  const canChatLaunch = !host && agent?.acpChat === true;
  const availableChatTargets = useMemo(() => {
    if (!canChatLaunch || !agent) return [] as AgentRow[];
    const list = chatAgents.filter((a) => !a.host && a.acpChat === true);
    return list.some((a) => a.id === agent.id) ? list : [agent, ...list];
  }, [canChatLaunch, agent, chatAgents]);
  useEffect(() => {
    if (!canChatLaunch) return;
    const nextId = reconcileChatAgentId(chatAgentId, availableChatTargets, agent?.id ?? "");
    if (nextId !== chatAgentId) setChatAgentId(nextId);
  }, [canChatLaunch, chatAgentId, availableChatTargets, agent?.id]);
  const selectedChatAgent = useMemo(() => {
    if (!canChatLaunch || !agent) return null;
    return availableChatTargets.find((a) => a.id === chatAgentId) ?? null;
  }, [canChatLaunch, agent, availableChatTargets, chatAgentId]);
  const canLaunch = Boolean(agent?.launchable || canChatLaunch);
  const effectiveLaunchMode: "terminal" | "chat" = canChatLaunch ? (agent?.launchable ? launchMode : "chat") : "terminal";
  const chatTargetMissing = effectiveLaunchMode === "chat" && resolveChatLaunchTarget(launchProject, launchCwd) === null;
  const chatAgentMissing = effectiveLaunchMode === "chat" && selectedChatAgent === null;
  const isActiveAcp = isAcpPane(activePane);
  const launchVisible = canLaunch && !fullscreen && (showLaunch || panes.length === 0);
  const agentId = agent?.id;
  useEffect(() => {
    const request = ++resumeRequest.current;
    if (!launchVisible || !agentId || effectiveLaunchMode === "chat") {
      setResumable(null);
      return;
    }
    const targetKey = `${aKey}|${host ?? ""}|${launchProject}|${launchCwd.trim()}`;
    if (resumeTarget.current !== targetKey) {
      resumeTarget.current = targetKey;
      setResumable(null);
    }
    const timer = setTimeout(async () => {
      try {
        const target = launchProject ? { projectId: launchProject, host } : { cwd: launchCwd.trim() || "~", host };
        const result = await resumableFor(agentId, target);
        if (request === resumeRequest.current) setResumable(result?.ok ? result.resumable : null);
      } catch {
        if (request === resumeRequest.current) setResumable(null);
      }
    }, 300);
    return () => { clearTimeout(timer); ++resumeRequest.current; };
  }, [launchProject, launchCwd, aKey, host, launchVisible, effectiveLaunchMode]);

  // live view while fullscreen: SSE first (server pushes only when the screen changes),
  // hold live updates while the user is selecting text in the terminal — every re-render
  // nukes the DOM selection, turning copy into a race against the poll. The latest frame
  // waits in a ref and lands the moment the selection is gone. A finger down (long-press
  // selection on iOS/Android fires selectionchange late or never) holds frames too, with
  // a 15 s cap so a stuck touch can't freeze the viewer forever.
  const heldTerm = useRef<string[] | null>(null);
  const holdSince = useRef(0); // 0 = not holding; otherwise the ms timestamp the freeze started
  const touchDown = useRef(false);
  const wheelAt = useRef(0); // Shift+rueda (página) y gestos viejos: evita spam de PageUp/Down
  const wheelGeneration = useRef(0); // invalida drenajes viejos al cambiar pane o desmontar
  const altWheelSession = useRef(initialAltWheelSession(0)); // un solo drenaje comparte este acumulador
  const paneResizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPaneResize = useRef<{ cols: number; rows: number } | null>(null);
  const [paneSizeAttached, setPaneSizeAttached] = useState(false); // tmux con cliente pegado: resize ignorado
  const HOLD_MAX_MS = 15000;
  const selectionInTerm = () => {
    const sel = document.getSelection();
    const el = termRef.current;
    return !!(el && sel && !sel.isCollapsed && sel.anchorNode && el.contains(sel.anchorNode));
  };
  const applyTerm = (event: PaneEvent) => {
    const content = applyPaneEvent(latestTerm.current, event);
    latestTerm.current = content;
    if (selectionInTerm() || touchDown.current) {
      if (holdSince.current === 0) holdSince.current = Date.now();
      if (Date.now() - holdSince.current < HOLD_MAX_MS) { heldTerm.current = content; return; }
    }
    heldTerm.current = null;
    holdSince.current = 0;
    setTerm(content);
  };
  // land whatever was held as soon as neither a selection nor a touch keeps the freeze on
  const releaseHeld = () => {
    if (heldTerm.current === null || selectionInTerm() || touchDown.current) return;
    setTerm(heldTerm.current);
    heldTerm.current = null;
    holdSince.current = 0;
  };
  useEffect(() => {
    const onSel = () => releaseHeld();
    document.addEventListener("selectionchange", onSel);
    return () => document.removeEventListener("selectionchange", onSel);
  }, []);
  const onTermTouchStart = () => { touchDown.current = true; };
  const onTermTouchEnd = () => {
    touchDown.current = false;
    releaseHeld(); // long-press that never produced a selection: resume right away
  };

  // falling back to 900ms polling if the stream errors (old server, proxy, etc.)
  // `altPane`: the pane lives in tmux's alternate screen (codex/zcode TUIs) → no scrollback
  // exists, so the viewer maps scroll to PageUp/PageDown keys instead (see onTermWheel).
  const [altPane, setAltPane] = useState(false);
  const [mouseSgr, setMouseSgr] = useState<boolean | null>(null); // null = aún no sabemos; SGR solo si true
  const [tuiWheel, setTuiWheel] = useState(false); // Herdr: el programa tiene el ratón activo → rueda = páginas del TUI
  useEffect(() => {
    latestTerm.current = [];
    heldTerm.current = null;
    holdSince.current = 0;
    touchDown.current = false; // a finger or gesture from the PREVIOUS pane must not leak in
    wheelAt.current = 0;
    wheelGeneration.current += 1;
    altWheelSession.current = initialAltWheelSession(wheelGeneration.current);
    lastPaneResize.current = null;
    setPaneSizeAttached(false);
    setTerm([]);
    setAltPane(false);
    setMouseSgr(null);
    setTuiWheel(false);
    return () => { touchDown.current = false; wheelAt.current = 0; };
  }, [paneToWatch, fullscreen, host]);

  // Escritorio (pre ≥900 px): fuente fija 11–18 px (A−/A+, localStorage). Móvil: escala como antes hasta 20 px.
  const [userTermFont, setUserTermFont] = useState(() => {
    try {
      const v = parseInt(localStorage.getItem("mt3k.termFont") ?? "13", 10);
      if (!Number.isFinite(v)) return 13;
      return Math.min(18, Math.max(11, v));
    } catch {
      return 13;
    }
  });
  const liveEligible = !!(
    paneToWatch &&
    fullscreen &&
    !isActiveAcp &&
    shouldUseHerdrLive({
      paneId: paneToWatch,
      host,
      allowLive: true,
      serverLive: herdrLive,
      userEnabled: herdrLivePref,
      renderer,
      fallback: false,
    })
  );
  // Ancho de viewport para auto-ajuste en móvil (corte sm 640 px), sin acoplar live-fit a `window`.
  const [sheetViewportW, setSheetViewportW] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1024,
  );
  useEffect(() => {
    const onResize = () => setSheetViewportW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const narrowViewportForFit = isNarrowViewport(sheetViewportW);
  const liveFit = useLiveFit({
    containerRef: previewRef,
    resetKey: `${host ?? ""}|${paneToWatch ?? ""}|${fullscreen ? "1" : "0"}`,
    terminalKey: paneToWatch ? `${host ?? ""}|${paneToWatch}` : null,
    panelFontPx: userTermFont,
    liveEligible,
    canType,
    narrowViewport: narrowViewportForFit,
  });
  const live = usePaneLive({
    paneId: paneToWatch ?? null,
    enabled: liveEligible,
    canType,
    images: kittyImagesPref && herdrLivePref,
    fit: liveFit.active,
    autoFitToken: liveFit.autoFitToken,
    onOpen: liveFit.handleStreamOpen,
    onFitRejected: liveFit.disable,
  });
  const liveActive = isLiveViewActive(liveEligible, live.state);
  const showLiveFallback = shouldShowLiveFallback(liveEligible, live.state);
  const showLiveFit = useLiveFitSync(liveFit, {
    liveEligible,
    liveActive,
    liveState: live.state,
    canType,
    sendResize: live.sendResize,
  });

  usePaneStream({
    paneId: paneToWatch ?? null,
    host,
    enabled: !!(paneToWatch && fullscreen && !isActiveAcp && !liveActive),
    onEvent: applyTerm,
    onAlt: (alt, sgr) => {
      if (alt !== null) setAltPane(alt);
      if (sgr !== null) setMouseSgr(sgr);
    },
    onTuiWheel: setTuiWheel,
  });

  // lock body scroll behind the fullscreen overlay
  useEffect(() => {
    if (!fullscreen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [fullscreen]);

  // keep the terminal scrolled to the latest output — but only if the user hasn't scrolled up to
  // read, and never while they're selecting (a re-layout under an active selection is unreadable)
  useEffect(() => {
    const el = termRef.current;
    if (el && stickToBottom.current && !selectionInTerm() && !touchDown.current) el.scrollTop = el.scrollHeight;
  }, [term, renderer]);

  const [fittedMobileFont, setFittedMobileFont] = useState(11);
  const [termWide, setTermWide] = useState(false);
  const termFont = termWide ? userTermFont : fittedMobileFont;
  const pathPreview = usePathPreview(previewRef, host, `${paneToWatch}|${fullscreen}|${renderer}`);
  // Refs para que el debounce del RO no use fuente/host viejos si el efecto no se re-montó.
  const termFontLive = useRef(termFont);
  const hostLive = useRef(host);
  termFontLive.current = termFont;
  hostLive.current = host;
  const bumpUserFont = (delta: number) => {
    setUserTermFont((f) => {
      const n = Math.min(18, Math.max(11, f + delta));
      try { localStorage.setItem("mt3k.termFont", String(n)); } catch { /* modo privado */ }
      return n;
    });
  };
  const termCols = useMemo(() => {
    if (!term.length || (term.length === 1 && term[0] === "")) return 80;
    return Math.max(60, ...term.map((line) => line.replace(/\x1b(\[[0-9;?]*[a-zA-Z]|\][^\x07\x1b]*(\x07|\x1b\\))/g, "").length));
  }, [term]);
  // Escritorio: resize tmux desde el <pre> (RO + debounce 300 ms) además de abrir/cambiar fuente.
  const queuePaneResize = () => {
    if (paneResizeTimer.current) clearTimeout(paneResizeTimer.current);
    paneResizeTimer.current = setTimeout(() => {
      paneResizeTimer.current = null;
      const pane = paneToWatch;
      const el = renderer === "xterm" ? previewRef.current : termRef.current;
      if (!pane || isHerdrPaneId(pane) || isAcpPaneId(pane) || !el || !fullscreen || el.clientWidth < 900) return; // Herdr/ACP: sin /api/pane-resize
      if (selectionInTerm() || xtermCopyRef.current?.hasSelection() || touchDown.current) return;
      const font = termFontLive.current;
      const h = hostLive.current;
      const lh = measuredLineHeightPx(el, font);
      const cols = Math.min(220, Math.max(80, Math.floor((el.clientWidth - 24) / (0.62 * font))));
      const rows = Math.min(80, Math.max(20, Math.floor(el.clientHeight / lh)));
      const prev = lastPaneResize.current;
      if (prev && prev.cols === cols && prev.rows === rows) return;
      void (async () => {
        const r = await paneResize(pane, cols, rows, h);
        if (r?.skipped === "attached") setPaneSizeAttached(true);
        else if (r?.ok && !r.skipped) {
          lastPaneResize.current = { cols, rows };
          setPaneSizeAttached(false);
        }
      })();
    }, 300);
  };

  useEffect(() => {
    queuePaneResize();
    return () => {
      if (paneResizeTimer.current) clearTimeout(paneResizeTimer.current);
    };
  }, [paneToWatch, fullscreen, termFont, host, renderer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = renderer === "xterm" ? previewRef.current : termRef.current;
    if (!el) return;
    const fit = () => {
      const wide = el.clientWidth >= 900;
      setTermWide(wide);
      if (!wide && renderer === "html") setFittedMobileFont(Math.max(HTML_MIN_FONT_NARROW_PX, Math.min(20, Math.floor((el.clientWidth - 24) / (termCols * 0.62)))));
      if (wide && fullscreen) queuePaneResize();
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [termCols, fullscreen, paneToWatch, renderer]); // eslint-disable-line react-hooks/exhaustive-deps

  // re-stick whenever a different pane opens in fullscreen
  useEffect(() => { stickToBottom.current = true; setScrolledUp(false); }, [paneToWatch, fullscreen, renderer]);

  const onTermScroll = () => {
    const el = termRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48; // px tolerance for momentum/subpixel
    stickToBottom.current = atBottom;
    setScrolledUp((s) => (s === !atBottom ? s : !atBottom));
  };

  const jumpToBottom = () => {
    xtermCopyRef.current?.jumpToBottom();
    const el = termRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickToBottom.current = true;
    setScrolledUp(false);
  };

  const send = async () => {
    if (!activePane || !text.trim() || sending) return;
    setSending(true);
    const r = await sendToPane(activePane.paneId, text, enterOnSend || isHerdrPane(activePane), host); // hc send siempre pulsa Enter
    setSending(false);
    if (r?.ok) { onToast?.(`enviado a ${agent?.name} · ${activePane.label}`, true); setText(""); }
    else { onToast?.(r?.err ? `error: ${r.err}` : `no se pudo enviar a ${agent?.name}`, false); }
  };

  // one-tap quick prompt: sends immediately (with enter) — the whole point is zero typing on the phone
  const sendMacro = async (m: string) => {
    if (!activePane || sending) return;
    setSending(true);
    const r = await sendToPane(activePane.paneId, m, true, host);
    setSending(false);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar", false);
  };

  // Alterna el panel de macros/checkboxes en pantalla angosta y persiste la preferencia.
  const toggleSheetExtras = () => {
    setSheetExtrasOpen((open) => {
      const next = !open;
      try { localStorage.setItem("mt3k.sheetExtrasOpen", String(next)); } catch { /* modo privado */ }
      return next;
    });
  };

  // Ajusta la altura del textarea móvil entre 1 y 4 líneas visibles sin animar layout.
  const autosizeNarrowCompose = () => {
    const el = composeNarrowRef.current;
    if (!el) return;
    el.style.height = "auto";
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 22;
    const pad = parseFloat(getComputedStyle(el).paddingTop) + parseFloat(getComputedStyle(el).paddingBottom);
    const maxH = lh * 4 + pad;
    el.style.height = `${Math.min(el.scrollHeight, maxH)}px`;
  };

  useEffect(() => {
    if (!fullscreen) return;
    autosizeNarrowCompose();
  }, [text, fullscreen]);

  const onComposeKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void send(); }
    else if (e.key === "Enter" && !e.shiftKey && !e.altKey && enterSends && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
  };

  // attach a screenshot or PDF: upload → the host saves it to data/uploads/ → its absolute path
  // lands in the compose box, ready to send (agent CLIs read images/PDFs by path). Works for
  // federated hosts too — ?host= makes the remote panel save the file where ITS agents read it.
  const attachFile = async (file: File) => {
    if (uploading) {
      onToast?.("espera, hay una subida en curso", false);
      return;
    }
    const kind = attachKind(file.name, file.type);
    if (kind === null) {
      onToast?.(`formato no soportado: ${file.name || file.type || "archivo sin nombre"}`, false, 10000);
      return;
    }
    const isPdf = kind === "pdf";
    const isAudio = kind === "audio";
    if (file.size > UPLOAD_MAX_MB * 1024 * 1024) {
      onToast?.(`archivo demasiado grande (máx ${UPLOAD_MAX_MB}MB)`, false, 10000);
      return;
    }
    setUploading(true);
    // the File streams as raw bytes — no FileReader/base64, so 500MB works even on a phone.
    // The server validates the type by extension, so a nameless clipboard paste gets one here.
    const name = attachUploadName(file.name, file.type, kind);
    const r = await uploadFile(name, file, host);
    setUploading(false);
    if (r?.ok && r.path) {
      const intro = isPdf ? "Lee este PDF" : isAudio ? "Aquí tienes un audio" : "Mira este screenshot";
      const ready = isPdf ? "PDF listo" : isAudio ? "audio listo" : "imagen lista";
      setText((t) => (t.trim() ? `${t.trimEnd()}\n${r.path}` : `${intro}: ${r.path}`));
      onToast?.(`${ready} — envía el mensaje para que ${agent?.name} lo lea`, true);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo subir el archivo", false, 10000);
    }
  };

  // desktop nicety: pasting a screenshot (⌘V) into the compose box attaches it
  const onComposePaste = (e: React.ClipboardEvent) => {
    const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith("image/") || i.type === "application/pdf");
    const f = item?.getAsFile();
    if (f) { e.preventDefault(); attachFile(f); }
  };

  // tap a named key into the pane (arrow-key nav in TUI menus: Codex/Claude pickers, etc.)
  const key = async (k: string) => {
    if (!activePane) return;
    const r = await sendKey(activePane.paneId, k, host);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar la tecla", false);
  };

  // Pantalla alterna: SGR solo con mouse_sgr confirmado; si no, PageUp/Down. zcode: aviso sin teclas.
  const altTui = (altPane || tuiWheel) && agent?.id !== "zcode";
  const useSgrWheel = altTui && mouseSgr === true;
  const usePageWheel = altTui && mouseSgr !== true;
  const altWheelAlive = useRef(false);
  useEffect(() => {
    altWheelAlive.current = !!(fullscreen && useSgrWheel);
    return () => {
      wheelGeneration.current += 1;
      altWheelSession.current.generation = wheelGeneration.current;
      altWheelAlive.current = false;
    };
  }, [fullscreen, useSgrWheel, paneToWatch]);
  const onTermWheel = (e: Pick<WheelEvent, "shiftKey" | "deltaY" | "deltaMode">, element?: HTMLElement) => {
    if (!altTui) return;
    const el = element ?? termRef.current;
    if (!el) return;
    // Shift+rueda y los botones ▲▼ siguen siendo página entera en el TUI.
    if (e.shiftKey) {
      const now = Date.now();
      if (now - wheelAt.current < 220) return;
      wheelAt.current = now;
      void key(e.deltaY < 0 ? "PageUp" : "PageDown");
      return;
    }
    if (usePageWheel) {
      const now = Date.now();
      if (now - wheelAt.current < 220) return;
      wheelAt.current = now;
      void key(e.deltaY < 0 ? "PageUp" : "PageDown");
      return;
    }
    if (!useSgrWheel) return;
    const lhRows = measuredLineHeightPx(el, termFont);
    const lhWheel = wheelLineThresholdPx(el, termFont);
    const delta = normalizeWheelDeltaPx(e.deltaY, e.deltaMode, lhRows, el.clientHeight);
    const session = altWheelSession.current;
    accumulateWheelDelta(session, delta);
    void runAltWheelDrain(
      session,
      lhWheel,
      async (k) => { await key(k); },
      () => altWheelAlive.current && session.generation === wheelGeneration.current,
    );
  };

  // one-tap "copy what I'm looking at" — selecting against a live feed can be unwinnable on a
  // phone; this grabs the rendered plain text instead. execCommand ONLY counts as a copy
  // gesture while the tap is still running: pick the path BEFORE any await, and after a
  // rejected clipboard.writeText just report (execCommand there would run outside the gesture).
  const copyScreen = () => {
    const txt = renderer === "xterm"
      ? (xtermCopyRef.current?.getCopyText() ?? "")
      : (termRef.current?.innerText ?? "");
    if (!txt.trim()) { onToast?.("no hay nada que copiar", false); return; }
    if (!window.isSecureContext || !navigator.clipboard?.writeText) {
      // plain http on the LAN: synchronous textarea + execCommand fallback, still inside the tap
      try {
        const ta = document.createElement("textarea");
        ta.value = txt;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        onToast?.(ok ? "pantalla copiada" : "no se pudo copiar — intenta seleccionar a mano", ok);
      } catch { onToast?.("no se pudo copiar", false); }
      return;
    }
    navigator.clipboard.writeText(txt)
      .then(() => onToast?.("pantalla copiada", true))
      .catch(() => onToast?.("no se pudo copiar — intenta seleccionar a mano", false));
  };

  // spin up a fresh tmux session for this agent, then jump straight into its terminal.
  // create=true mkdir -p's a missing free-form path first.
  const launch = async (create = false, projOverride?: string, options?: { fresh?: boolean }) => {
    if (!agent || launching) return;
    setLaunching(true);
    const proj = projOverride ?? launchProject;
    const fp = firstPrompt.trim() ? { firstPrompt: firstPrompt.trim() } : {};
    if (effectiveLaunchMode === "chat") {
      const target = resolveChatLaunchTarget(proj, launchCwd);
      if (!target) {
        setLaunching(false);
        return;
      }
      if (!selectedChatAgent) {
        setLaunching(false);
        onToast?.("error: el agente de chat seleccionado ya no está disponible en este host", false);
        return;
      }
      const initialMsg = firstPrompt.trim();
      const requestedAgent = selectedChatAgent;
      const r = await startAcpChat({ ...target, create, agent: requestedAgent.id });
      setLaunching(false);
      if (r?.ok && r.chat) {
        const chatId = r.chat.id;
        const resolved = resolveStartedChatAgent(requestedAgent.id, r.chat);
        const actualAgentRow =
          availableChatTargets.find((a) => a.id === resolved.actualAgent) ??
          (resolved.actualAgent === agent.id ? agent : null);
        const pane: PaneRef = {
          paneId: r.chat.paneId,
          label: r.chat.label,
          window: "acp",
          cwd: r.chat.cwd,
          title: r.chat.title,
          status: r.chat.status,
          statusSource: "acp",
          backend: "acp",
          agent: resolved.actualAgent,
          alwaysApprove: resolved.alwaysApprove,
          killable: true,
        };
        if (actualAgentRow) {
          try { localStorage.setItem(`mt3k.launch.${agentKey(actualAgentRow)}`, JSON.stringify(target)); } catch { /* private mode */ }
        }
        window.dispatchEvent(new Event("mt3k:refresh-change"));
        if (actualAgentRow && actualAgentRow.id !== agent.id && onSwitchAgent) {
          onSwitchAgent(actualAgentRow, pane);
        } else {
          setLaunched(pane); setPaneId(pane.paneId); setFullscreen(true); setMissingDir(false); setShowLaunch(false); setFirstPrompt("");
        }
        if (resolved.mismatch) {
          onToast?.(
            `error: se pidió abrir chat de ${requestedAgent.name} (${requestedAgent.id}), pero el servidor abrió ${resolved.actualAgent}`,
            false,
          );
        } else {
          onToast?.(`${requestedAgent.name} chat abierto · ${pane.cwd}`, true);
        }
        if (initialMsg) {
          void sendAcpPrompt(chatId, initialMsg).then((pr) => {
            if (!pr?.ok) onToast?.(pr?.err ? `error al enviar mensaje inicial: ${pr.err}` : "no se pudo enviar el mensaje inicial", false);
          });
        }
      } else if (r?.missingDir) {
        setMissingDir(true);
      } else {
        setMissingDir(false);
        onToast?.(r?.err ? `error: ${r.err}` : `no se pudo abrir chat de ${requestedAgent.name}`, false);
      }
      return;
    }
    const opts = proj ? { projectId: proj, create, host, ...fp } : { cwd: launchCwd.trim() || "~", create, host, ...fp };
    const r = await launchAgent(agent.id, { ...opts, ...options });
    setLaunching(false);
    if (r?.ok && r.paneId) {
      const pane: PaneRef = { paneId: r.paneId, label: r.label ?? r.session ?? "", window: r.session ?? "", cwd: r.cwd ?? "", ...(r.backend ? { backend: r.backend } : {}), ...(r.killable ? { killable: true } : {}) };
      setLaunched(pane); setPaneId(r.paneId); setFullscreen(true); setMissingDir(false); setShowLaunch(false); setFirstPrompt("");
      try { localStorage.setItem(`mt3k.launch.${agentKey(agent)}`, JSON.stringify(proj ? { projectId: proj } : { cwd: launchCwd.trim() || "~" })); } catch { /* private mode */ }
      onToast?.(`${agent.name} abierto · ${pane.cwd}${r.resumed ? " · continuada" : ""}`, true);
      if (r.fallback) onToast?.(r.fallback, false); // backend herdr elegido pero sin core: se abrió en tmux
      if (r.warning) onToast?.(r.warning, false);
    } else if (r?.missingDir) {
      setMissingDir(true); // show the "create & open" affordance inline instead of a dead-end error
    } else {
      setMissingDir(false);
      onToast?.(r?.err ? `error: ${r.err}` : `no se pudo abrir ${agent.name}`, false);
    }
  };

  // Focus mode fast-path: tapping an agent with NO session in the focused project just opens
  // one there — no launch form. One shot per agent-open (the ref), so a kill doesn't relaunch.
  const autoLaunchedFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!agent || agent.host || !focusProjectId || !focusPath) return;
    if (autoLaunchedFor.current === aKey) return;
    if (panes.length === 0 && agent.launchable && !launching && projects.some((p) => p.id === focusProjectId)) {
      autoLaunchedFor.current = aKey;
      launch(false, focusProjectId);
    }
  }, [aKey, agent, panes.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // kill a tmux session from the panel (confirm first — it takes the agent down with it)
  const kill = async (pane: PaneRef) => {
    const pid = pane.paneId;
    const plan = killPlan(pane);
    if (!window.confirm(plan.confirm)) return;
    let r = await killPane(pid, host, plan.force);
    // the label changed since the list was read: the server wants the "not opened by the panel" confirmation
    if (needsForceRetry(r, plan.force)) {
      if (!window.confirm(KILL_CONFIRM_HERDR_FOREIGN)) return;
      r = await killPane(pid, host, true);
    }
    if (r?.ok) {
      setKilled((k) => [...k, pid]);
      if (launched?.paneId === pid) setLaunched(null);
      if (paneId === pid) { setPaneId(null); setFullscreen(false); }
      onToast?.("sesión cerrada", false);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo cerrar la sesión", false);
    }
  };

  // leaving fullscreen: back to the picker if there are other sessions, otherwise close the sheet
  // fire up a web-UI agent's server on its host (works for federated hosts via ?host=);
  // once it answers, the status poll flips webOff→webPort and this sheet re-renders the link
  const startWeb = async () => {
    if (!agent || webStarting) return;
    setWebStarting(true);
    const r = await webStart(agent.id, host);
    setWebStarting(false);
    if (r?.ok) onToast?.(`${agent.name} UI web ${r.already ? "ya estaba prendida" : "prendida"}`, true);
    else onToast?.(r?.err ? `error: ${r.err}` : "no se pudo prender la UI web", false);
  };
  const stopWeb = async () => {
    if (!agent || webStarting) return;
    if (!window.confirm(`¿Apagar la UI web de ${agent.name}?`)) return;
    setWebStarting(true);
    const r = await webStop(agent.id, host);
    setWebStarting(false);
    if (r?.ok) onToast?.(`${agent.name} UI web apagada`, false);
    else onToast?.(r?.err ? `error: ${r.err}` : "no se pudo apagar", false);
  };
  // stop+start on its host — dsh pide reinicio después de instalar un plugin
  const restartWeb = async () => {
    if (!agent || webStarting) return;
    setWebStarting(true);
    const r = await webRestart(agent.id, host);
    setWebStarting(false);
    if (r?.ok) onToast?.(`${agent.name} UI web reiniciada`, true);
    else onToast?.(r?.err ? `error: ${r.err}` : "no se pudo reiniciar la UI web", false);
  };

  const exitFullscreen = () => {
    if (panes.length > 1) { setFullscreen(false); setPaneId(null); setText(""); }
    else onClose();
  };

  const renamePane = async (pane: PaneRef) => {
    const next = window.prompt("Nombre de la sesión", pane.name ?? "");
    if (next === null) return;
    const trimmed = next.trim();
    const r = await setPaneLabel(pane.paneId, trimmed, host);
    if (r?.ok) {
      setLabelOverrides((prev) => ({ ...prev, [pane.paneId]: r.name ?? "" }));
      window.dispatchEvent(new Event("mt3k:refresh-change"));
      onToast?.(r.name ? `sesión renombrada a «${r.name}»` : "nombre de sesión borrado", true);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo renombrar la sesión", false);
    }
  };

  if (!agent) return null;

  // web-UI link target: local agents use the address the browser reached the panel with; a
  // federated agent uses its host's configured URL (the browser must reach that hostname —
  // true on this LAN/WG mesh). Our token only rides LOCAL links: a federated host has its own
  // token (never sent to browsers) — its trusted-subnet rules are what let the owner in.
  const fed = agent.host ? fedHosts.find((h) => h.id === agent.host) : undefined;
  const webHostname = agent.host
    ? (() => { try { return fed ? new URL(fed.url).hostname : undefined; } catch { return undefined; } })()
    : window.location.hostname;
  const webUrl = `${agent.webTls ? "https" : "http"}://${webHostname}:${agent.webPort}/${!agent.host && getToken() && !isDeviceToken() ? `?t=${encodeURIComponent(getToken())}` : ""}`;

  // Fullscreen chat ACP: sin xterm ni KeyStrip
  if (fullscreen && activePane && isActiveAcp) {
    return (
      <div className="terminal-sheet fixed inset-0 z-[60] flex flex-col bg-ink-900"
        style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div aria-hidden className="mx-auto my-1 h-1 w-10 shrink-0 rounded-full bg-white/25 sm:hidden" />
        <header className="glass-pop glass-solid flex shrink-0 items-center justify-between gap-2 rounded-2xl px-3 py-1.5"
          style={{ paddingLeft: "calc(0.75rem + env(safe-area-inset-left))", paddingRight: "calc(0.75rem + env(safe-area-inset-right))" }}>
          <div className="flex min-w-0 items-center gap-2">
            <AgentLogo id={agent.id} online={agent.online} className="h-5 w-5 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 truncate font-mono text-xs font-semibold">
                <span className="truncate">{agent.name}</span>
                <ChatBadge />
                <span className="max-w-[45%] shrink-0 truncate font-normal text-sky-200">{host ?? "local"}</span>
              </div>
              <div className="truncate font-mono text-[11px] text-white/65">{activePane.cwd}</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canLaunch && (
              <button type="button" onClick={() => { setFullscreen(false); setPaneId(null); setShowLaunch(true); }} title="abrir otra sesión"
                className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/65 transition hover:border-accent/50 hover:text-accent">
                ＋ nueva
              </button>
            )}
            <button type="button" onClick={() => kill(activePane)} title={killPlan(activePane).title} aria-label="Cerrar chat"
              className="rounded-lg border border-red-400/25 px-2.5 py-1 font-mono text-[11px] text-red-300/80 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200">
              ⏻ cerrar
            </button>
            <button type="button" onClick={exitFullscreen}
              className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/65 transition hover:text-white">
              {panes.length > 1 ? "← sesiones" : "✕ salir"}
            </button>
          </div>
        </header>
        <div className="flex min-h-0 flex-1 flex-col px-2 pb-2 pt-1.5 sm:px-3">
          <ChatView agent={agent} pane={activePane} hideCloseAction onToast={onToast} />
        </div>
      </div>
    );
  }

  // Teclas TUI compartidas entre layout ancho (≥640 px) y compacto (angosto).
  const sheetAgentKeys = (
    <>
      <button type="button" onClick={() => key("Up")} title="Arriba" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-sm text-white/80 transition active:bg-accent/20 active:text-accent">↑</button>
      <button type="button" onClick={() => key("Down")} title="Abajo" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-sm text-white/80 transition active:bg-accent/20 active:text-accent">↓</button>
      <button type="button" onClick={() => key("Left")} title="Izquierda" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-sm text-white/80 transition active:bg-accent/20 active:text-accent">←</button>
      <button type="button" onClick={() => key("Right")} title="Derecha" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-sm text-white/80 transition active:bg-accent/20 active:text-accent">→</button>
      <button type="button" onClick={() => key("Enter")} title="Enter" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-xs text-white/80 transition active:bg-accent/20 active:text-accent">↵</button>
      <button type="button" onClick={() => key("Escape")} title="Escape" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-[11px] text-white/80 transition active:bg-accent/20 active:text-accent">esc</button>
      <button type="button" onClick={() => key("Tab")} title="Tab" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-[11px] text-white/80 transition active:bg-accent/20 active:text-accent">tab</button>
      <button type="button" onClick={() => key("ShiftTab")} title="Shift+Tab: cambia el modo de permisos (yolo / plan / edit…)" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-[11px] text-white/80 transition active:bg-accent/20 active:text-accent">⇧ modo</button>
      {agent?.id === "claude" && <button type="button" onClick={() => key("SendNow")} title="Enviar lo encolado ahora (Claude: ctrl+x ctrl+s / ctrl+enter)" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-[11px] text-white/80 transition active:bg-accent/20 active:text-accent">⚡ ya</button>}
      <button type="button" onClick={copyScreen} title="copiar el texto de la pantalla (salida de emergencia si la selección no coopera)" className="flex-1 rounded-lg border border-ink-line bg-ink-850/60 py-2 font-mono text-[11px] text-white/80 transition active:bg-accent/20 active:text-accent">📋</button>
    </>
  );

  const sheetMacroRow = macros.length > 0 ? (
    <div className="sheet-macros mb-2 flex gap-1.5 overflow-x-auto pb-0.5 sm:mb-2">
      {macros.map((m) => (
        <button key={m} type="button" onClick={() => void sendMacro(m)} disabled={sending}
          className="shrink-0 rounded-full border border-ink-line bg-ink-850/60 px-2.5 py-1 font-mono text-[11px] text-white/60 transition hover:border-accent/50 hover:text-accent disabled:opacity-40">
          ⚡ {m}
        </button>
      ))}
    </div>
  ) : null;

  const sheetEnterChecks = (
    <>
      <label className="flex cursor-pointer items-center gap-2 font-mono text-[11px] text-white/55">
        <input type="checkbox" checked={enterOnSend || isHerdrPane(activePane)} disabled={isHerdrPane(activePane)} title={isHerdrPane(activePane) ? "Herdr siempre pulsa Enter" : undefined} onChange={(e) => setEnterOnSend(e.target.checked)} className="accent-[oklch(62%_0.23_25)]" />
        ↵ en terminal
      </label>
      <label className="flex cursor-pointer items-center gap-2 font-mono text-[11px] text-white/55">
        <input type="checkbox" checked={enterSends} onChange={(e) => {
          setEnterSends(e.target.checked);
          try { localStorage.setItem("mt3k.enterSends", String(e.target.checked)); } catch { /* private mode */ }
        }} className="accent-[oklch(62%_0.23_25)]" />
        Enter envía<span className="hidden sm:inline"> · ⇧↵ nueva línea</span>
      </label>
    </>
  );

  const sheetAttachButton = (
    <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading} title="adjuntar screenshot, PDF o audio"
      className="rounded-lg border border-ink-line px-2.5 py-1.5 font-mono text-sm text-white/70 transition hover:border-accent/50 hover:text-accent disabled:opacity-40">
      {uploading ? "…" : "📎"}
    </button>
  );

  // Fullscreen terminal: big live view + docked compose bar so you can watch and type comfortably (mobile-first).
  if (fullscreen && activePane) {
    return (
      <div className="terminal-sheet fixed inset-0 z-[60] flex flex-col bg-ink-900"
        style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div aria-hidden className="mx-auto my-1 h-1 w-10 shrink-0 rounded-full bg-white/25 sm:hidden" />
        <header className="glass-pop glass-solid flex shrink-0 items-center justify-between gap-2 rounded-2xl px-3 py-1.5"
          style={{ paddingLeft: "calc(0.75rem + env(safe-area-inset-left))", paddingRight: "calc(0.75rem + env(safe-area-inset-right))" }}>
          <div className="flex min-w-0 items-center gap-2">
            <AgentLogo id={agent.id} online={agent.online} className="h-5 w-5 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 truncate font-mono text-xs font-semibold">
                <span className="truncate">{agent.name}</span> <span className="hidden text-white/75 md:inline">{statusLabel(paneStatus(activePane))}</span>
                <span className="max-w-[45%] shrink-0 truncate font-normal text-sky-200">{host ?? "local"}</span>
                {isHerdrPane(activePane) && <HerdrBadge />}
              </div>
              <div className="flex items-center gap-1.5 truncate font-mono text-[11px] text-white/65">
                {activePane.name && <span className="font-semibold text-accent">{activePane.name}</span>}
                <span className="truncate">{activePane.cwd} ({activePane.label})</span>
              </div>
            </div>
          </div>
          <div className="sheet-nav flex shrink-0 items-center gap-1">
            {showLiveFit && <LiveFitButton active={liveFit.active} disabled={live.state.status === "connecting"} onToggle={liveFit.toggle} />}
            <button onClick={exitFullscreen}
              className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/55 transition hover:text-white">
              {panes.length > 1 ? "← sesiones" : "✕ salir"}
            </button>
            <button type="button" aria-expanded={toolsOpen} aria-label="Opciones de terminal"
              className="glass-chip px-2 sm:hidden" onClick={() => setToolsOpen(open => !open)}>•••</button>
          </div>
          <div className={`sheet-actions shrink-0 items-center gap-1.5 ${toolsOpen ? "flex" : "hidden sm:flex"}`}>
            <button type="button" onClick={() => void renamePane(activePane)} disabled={isHerdrPane(activePane)} title={isHerdrPane(activePane) ? HERDR_UNAVAILABLE_TITLE : "renombrar esta sesión"}
              className="rounded-lg border border-ink-line px-2 py-1 font-mono text-[11px] text-white/55 transition hover:border-accent/50 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-ink-line disabled:hover:text-white/55">
              ✎
            </button>
            {termWide && (
              <div className="flex items-center gap-0.5 rounded-lg border border-ink-line px-1 py-0.5 font-mono text-[11px] text-white/55">
                <button type="button" onClick={() => bumpUserFont(-1)} disabled={userTermFont <= 11} title="texto más pequeño"
                  className="px-1.5 transition hover:text-accent disabled:opacity-30">A−</button>
                <span className="min-w-[2ch] text-center text-white/70">{userTermFont}</span>
                <button type="button" onClick={() => bumpUserFont(1)} disabled={userTermFont >= 18} title="texto más grande"
                  className="px-1.5 transition hover:text-accent disabled:opacity-30">A+</button>
              </div>
            )}
            <button type="button" onClick={() => {
              const next = preference === "html" ? "xterm" : "html";
              stickToBottom.current = true;
              setScrolledUp(false);
              setRenderer(next);
            }} title="cambiar renderer de terminal"
              className="rounded-lg border border-ink-line px-2 py-1 font-mono text-[11px] text-white/55 transition hover:border-accent/50 hover:text-accent">
              {preference === "html" ? "xterm" : "html"}
            </button>
            {agent.launchable && (
              <button onClick={() => { setFullscreen(false); setPaneId(null); setShowLaunch(true); }} title="abrir otra sesión"
                className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/55 transition hover:border-accent/50 hover:text-accent">
                ＋ nueva
              </button>
            )}
            <button onClick={() => kill(activePane)} title={killPlan(activePane).title}
              className="rounded-lg border border-red-400/25 px-2.5 py-1 font-mono text-[11px] text-red-300/70 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-red-400/25 disabled:hover:bg-transparent disabled:hover:text-red-300/70">
              ⏻ matar
            </button>
          </div>
        </header>

        {/* sanitized HTML: ansiToHtml escapes all text; spans carry only numeric-derived colors */}
        <div ref={previewRef} className="glass-well relative my-1 flex min-h-0 flex-1 flex-col overflow-hidden" style={renderer === "xterm" ? { fontSize: termFont, lineHeight: 1 } : undefined}>
          {showLiveFallback && (
            <div role="status" aria-live="polite" className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-400/20 bg-amber-400/10 px-3 py-1 font-mono text-[11px] text-amber-200/90">
              <span>en vivo no disponible</span>
              <button
                type="button"
                aria-label="Reintentar terminal en vivo"
                onClick={() => live.retry()}
                className="rounded border border-amber-300/35 px-2 py-0.5 text-[11px] text-amber-100 transition hover:bg-amber-300/15"
              >
                Reintentar
              </button>
            </div>
          )}
          {renderer === "xterm" ? (
            <TerminalBoundary onFailure={() => setFailed(true)}>
            <Suspense fallback={<div className="flex-1 bg-black" />}>
              {liveActive ? (
                <XtermView
                  ref={xtermCopyRef}
                  key={`${host}|${paneToWatch}|live`}
                  fontSize={liveFit.active ? liveFit.fontPx : userTermFont}
                  branches={links.branches}
                  onLinkClick={links.onClick}
                  scrollback={LIVE_SCROLLBACK}
                  onScrolledUp={setScrolledUp}
                  onWidth={(width) => {
                    setTermWide(width >= 900);
                  }}
                  live={{
                    channel: live.channel,
                    interactive: live.state.mode === "interactive",
                    fit: liveFit.active,
                    onFitMetrics: liveFit.onFitMetrics,
                    onMouseInput: live.sendMouseInput,
                    onLiveModes: ({ mouseTracking, altScreen }) => {
                      setTuiWheel(mouseTracking);
                      setAltPane(altScreen);
                      setMouseSgr(mouseTracking);
                    },
                  }}
                />
              ) : (
                <XtermView ref={xtermCopyRef} key={`${host}|${paneToWatch}|snap`} lines={term} fontSize={termFont} branches={links.branches} onLinkClick={links.onClick} onScrolledUp={setScrolledUp} altTui={altTui} onWheel={onTermWheel} onWidth={(width, cols) => {
                  setTermWide(width >= 900);
                  if (width < 900) setFittedMobileFont(Math.max(11, Math.min(20, Math.floor((width - 24) / (cols * 0.62)))));
                }} />
              )}
            </Suspense>
            </TerminalBoundary>
          ) : <>
          <pre ref={termRef} onScroll={onTermScroll} onWheel={(e) => onTermWheel(e)} onClick={links.onClick}
            onTouchStart={onTermTouchStart} onTouchEnd={onTermTouchEnd} onTouchCancel={onTermTouchEnd}
            style={{ fontSize: termFont, backgroundColor: htmlCanvasBg }}
            className={`flex-1 overflow-y-auto overscroll-contain px-3 py-2 font-mono leading-none text-white/90 ${termWide ? "overflow-x-hidden whitespace-pre-wrap break-words" : "overflow-x-auto whitespace-pre [&>span]:whitespace-pre [&>span]:[overflow-wrap:normal]"}`}>
            {term.length > 0 && !(term.length === 1 && term[0] === "")
              ? term.map((line, index) => <TerminalLine key={index} line={line} last={index === term.length - 1} branches={links.branches} />)
              : <span style={{ opacity: .4 }}>cargando terminal…</span>}
          </pre>
          </>}
          <PathPreviewCard {...pathPreview} />
        </div>

        <div className="glass-pop glass-solid sheet-controls shrink-0 rounded-2xl p-2"
          style={{ paddingLeft: "calc(0.75rem + env(safe-area-inset-left))", paddingRight: "calc(0.75rem + env(safe-area-inset-right))" }}>
          {(altPane || tuiWheel || scrolledUp || altTui) && (
            <div className="mb-1 flex items-center gap-2 text-[11px] text-white/75">
              {(altPane || tuiWheel) && <span className="min-w-0 flex-1 truncate">
                {altTui ? (useSgrWheel ? "Rueda por líneas · ⇧ por página" : "Scroll por páginas") : "TUI sin historial"}
                {paneSizeAttached && termWide && " · tamaño fijado por tmux"}
              </span>}
              {altTui && <>
                <button className="glass-chip px-3 py-1" onClick={() => key("PageUp")} title="página arriba (la mueve el TUI)">pg↑</button>
                <button className="glass-chip px-3 py-1" onClick={() => key("PageDown")} title="página abajo (la mueve el TUI)">pg↓</button>
              </>}
              {scrolledUp && <button onClick={jumpToBottom} className="glass-chip ml-auto shrink-0 px-3 py-1 text-sky-200">↓ al final</button>}
            </div>
          )}
          {/* hidden file input behind 📎 — image/* opens galería/cámara on the phone; pdf/audio add Archivos */}
          <input ref={fileRef} type="file" accept="image/*,application/pdf,.pdf,audio/*,.mp3,.m4a,.wav" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void attachFile(f); e.target.value = ""; }} />
          {/* ≥640 px: mismo bloque de controles que antes del encargo compacto */}
          <div className="hidden sm:block">
            <div className="agent-keys mb-1 flex items-center gap-1.5 overflow-x-auto">
              {sheetAgentKeys}
            </div>
            {sheetMacroRow}
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={onComposePaste}
              onKeyDown={onComposeKeyDown}
              rows={2}
              aria-label={`Mensaje a ${agent.name} en ${host ?? "local"}`}
              placeholder={enterSends ? "Mensaje · Enter para enviar" : "Mensaje · ⌘/Ctrl+Enter para enviar"}
              className="glass-field w-full resize-none px-3 py-2 text-base text-white placeholder:text-white/60 focus:border-accent/50 focus:outline-none sm:text-sm" />
            <div className="mt-2 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                {sheetAttachButton}
                {sheetEnterChecks}
              </div>
              <button type="button" onClick={() => void send()} disabled={!text.trim() || sending || uploading}
                className="agent-send px-4 py-2 text-sm font-medium transition hover:bg-accent/30 disabled:opacity-40">
                {sending ? "enviando…" : uploading ? "subiendo…" : "enviar"}
              </button>
            </div>
          </div>
          {/* <640 px: teclas + panel plegable + fila única de composición */}
          <div className="sm:hidden">
            <div className="sheet-keys-row mb-1 flex items-stretch gap-1">
              <div className="agent-keys sheet-keys-scroll min-w-0 flex flex-1 items-center gap-1.5 overflow-x-auto overscroll-x-contain py-0.5">
                {sheetAgentKeys}
              </div>
              <button
                type="button"
                onClick={toggleSheetExtras}
                aria-expanded={sheetExtrasOpen}
                aria-controls="sheet-extras-panel"
                title={sheetExtrasOpen ? "Ocultar macros y opciones de envío" : "Mostrar macros y opciones de envío"}
                className="sheet-extras-toggle shrink-0 rounded-lg border border-ink-line bg-ink-850/60 px-2 font-mono text-[11px] text-white/75 transition active:bg-accent/20 active:text-accent">
                {sheetExtrasOpen ? "▾" : "▸"} extras
              </button>
            </div>
            <div id="sheet-extras-panel" hidden={!sheetExtrasOpen} className="sheet-extras-panel mb-1">
              {sheetMacroRow}
              {/* Angosto: los dos checkboxes en una sola fila para no duplicar alto respecto a master */}
              <div className="sheet-extras-checks flex min-w-0 flex-row items-center gap-3">{sheetEnterChecks}</div>
            </div>
            <div className="sheet-compose-row flex items-end gap-2">
              <textarea
                ref={composeNarrowRef}
                value={text}
                onChange={(e) => { setText(e.target.value); autosizeNarrowCompose(); }}
                onPaste={onComposePaste}
                onKeyDown={onComposeKeyDown}
                rows={1}
                aria-label={`Mensaje a ${agent.name} en ${host ?? "local"}`}
                placeholder={enterSends ? "Mensaje · Enter para enviar" : "Mensaje · ⌘/Ctrl+Enter para enviar"}
                className="glass-field sheet-compose-field min-h-10 min-w-0 flex-1 resize-none px-3 py-2 text-base text-white placeholder:text-white/60 focus:border-accent/50 focus:outline-none" />
              {sheetAttachButton}
              <button type="button" onClick={() => void send()} disabled={!text.trim() || sending || uploading}
                className="agent-send shrink-0 px-4 py-2 text-sm font-medium transition hover:bg-accent/30 disabled:opacity-40">
                {sending ? "…" : uploading ? "…" : "enviar"}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Bottom sheet: only the "no session" message or the session picker. Picking a session opens fullscreen.
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/60" onClick={onClose} />
      <div className="glass-pop glass-solid session-picker fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[92dvh] w-full max-w-lg flex-col overflow-y-auto overscroll-contain rounded-t-[22px] p-4"
        style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom))" }}>
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" />
        <header className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <AgentLogo id={agent.id} logo={agent.logo} online={agent.online} className="h-6 w-6" />
            <div>
              <div className="font-mono text-sm font-semibold">{agent.name}</div>
              <div className="font-mono text-[11px] text-white/45">
                {panes.length === 0
                  ? agent.adapter === "web-external" && agent.url
                    ? "agente web externo — el panel no ve su actividad"
                    : agent.webPort ? `UI web activa · puerto ${agent.webPort}` : agent.running ? "En ejecución · abre una sesión nueva" : "Sin sesiones en este ámbito"
                  : `${panes.length} ${panes.length === 1 ? "sesión" : "sesiones"}`}
              </div>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-xs text-white/55 transition hover:text-white">cerrar</button>
        </header>

        {canLaunch && (showLaunch || panes.length === 0) ? (
            // launch form: no live pane, or "＋ nueva sesión" was tapped with sessions running
            <div className="flex flex-col gap-2">
              <div className="mb-1 flex items-center justify-between">
                <p className="font-mono text-[11px] text-white/45">Abrir una sesión nueva de {agent.name} · ¿dónde?</p>
                {showLaunch && panes.length > 0 && (
                  <button onClick={() => setShowLaunch(false)} className="shrink-0 font-mono text-[11px] text-white/45 transition hover:text-white">← sesiones</button>
                )}
              </div>

              {canChatLaunch && (
                <div role="group" aria-label={`Modo de sesión de ${agent.name}`} className="grid grid-cols-2 gap-1.5 rounded-xl border border-ink-line bg-ink-850/60 p-1 font-mono text-xs">
                  <button
                    type="button"
                    disabled={!agent.launchable}
                    aria-pressed={effectiveLaunchMode === "terminal"}
                    onClick={() => setLaunchMode("terminal")}
                    className={`rounded-lg px-3 py-1.5 transition disabled:opacity-40 ${
                      effectiveLaunchMode === "terminal" ? "bg-accent/20 text-white border border-accent/50" : "text-white/65 hover:text-white"
                    }`}
                  >
                    Terminal
                  </button>
                  <button
                    type="button"
                    aria-pressed={effectiveLaunchMode === "chat"}
                    onClick={() => setLaunchMode("chat")}
                    className={`rounded-lg px-3 py-1.5 transition ${
                      effectiveLaunchMode === "chat" ? "bg-violet-500/25 text-white border border-violet-400/50" : "text-white/65 hover:text-white"
                    }`}
                  >
                    Chat
                  </button>
                </div>
              )}

              {effectiveLaunchMode === "chat" && availableChatTargets.length > 1 && (
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-[11px] text-white/45">Agente de chat</span>
                  <div
                    role="group"
                    aria-label="Agente de chat"
                    className="grid grid-cols-2 gap-1.5 rounded-xl border border-ink-line bg-ink-850/60 p-1 font-mono text-xs"
                  >
                    {availableChatTargets.map((ca) => {
                      const active = selectedChatAgent?.id === ca.id;
                      return (
                        <button
                          key={ca.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setChatAgentId(ca.id)}
                          className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 transition ${
                            active
                              ? "border border-violet-400/50 bg-violet-500/25 text-white"
                              : "text-white/65 hover:text-white"
                          }`}
                        >
                          <AgentLogo id={ca.id} logo={ca.logo} online={ca.online} className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{ca.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {effectiveLaunchMode === "chat" && selectedChatAgent?.id === "grok" && (
                <div className="flex items-center gap-2 font-mono text-[11px] text-white/60">
                  <AlwaysApproveBadge />
                  <span>Grok ejecuta herramientas con aprobación automática</span>
                </div>
              )}

              <button onClick={() => { setLaunchProject(""); setMissingDir(false); }}
                className={`flex items-center justify-between rounded-xl border px-3 py-2.5 text-left font-mono text-xs transition ${launchProject === "" ? "border-accent/60 bg-accent/15 text-white" : "border-ink-line bg-ink-850/50 text-white/70 hover:border-accent/40"}`}>
                <span>📁 Ruta específica</span>
                {launchProject === "" && <span className="text-accent">✓</span>}
              </button>
              {launchProject === "" && (
                <>
                  <input aria-label="Carpeta de trabajo para la nueva sesión" value={launchCwd} onChange={(e) => { setLaunchCwd(e.target.value); setMissingDir(false); }} placeholder={effectiveLaunchMode === "chat" ? "Carpeta explícita (ej. ~/Developer/mi-repo)" : "~"} spellCheck={false} autoCapitalize="off"
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (!chatTargetMissing && !chatAgentMissing) launch(); } }}
                    className="rounded-lg border border-ink-line bg-ink-850/60 px-3 py-2 font-mono text-base text-white placeholder:text-white/60 focus:border-accent/50 focus:outline-none sm:text-sm" />
                  {/* quick-picks: one tap instead of typing a path on the phone */}
                  <div className="flex flex-wrap gap-1.5">
                    {["~", "~/Developer", "~/Desktop"].map((q) => (
                      <button key={q} onClick={() => { setLaunchCwd(q); setMissingDir(false); }}
                        className={`rounded-full border px-2.5 py-1 font-mono text-[11px] transition ${launchCwd === q ? "border-accent/60 bg-accent/15 text-accent" : "border-ink-line bg-ink-850/50 text-white/50 hover:text-white"}`}>
                        {q}
                      </button>
                    ))}
                  </div>
                  {missingDir && (
                    <button onClick={() => launch(true)} disabled={launching}
                      className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-left font-mono text-[11px] text-amber-200 transition hover:bg-amber-400/20 disabled:opacity-40">
                      ＋ esa carpeta no existe — crearla y abrir «{launchCwd.trim() || "~"}»
                    </button>
                  )}
                </>
              )}

              {!host && projects.length > 0 && (
                <>
                  <p className="mt-1 font-mono text-[11px] uppercase tracking-wider text-white/35">o un proyecto trackeado</p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {projects.map((p) => (
                      <button key={p.id} onClick={() => { setLaunchProject(p.id); setMissingDir(false); }}
                        className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-left font-mono text-[11px] transition ${launchProject === p.id ? "border-accent/60 bg-accent/15 text-white" : "border-ink-line bg-ink-850/50 text-white/60 hover:border-accent/40 hover:text-white"}`}>
                        <span className="truncate">{p.name}</span>
                        {launchProject === p.id && <span className="ml-1 shrink-0 text-accent">✓</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {/* optional first message — pasted automatically once the CLI finishes booting */}
              <textarea value={firstPrompt} onChange={(e) => setFirstPrompt(e.target.value)} rows={2}
                placeholder="mensaje inicial (opcional) — se envía solo cuando el agente arranque"
                className="mt-1 glass-field w-full resize-none px-3 py-2 font-mono text-base text-white placeholder:text-white/25 focus:border-accent/50 focus:outline-none sm:text-xs" />

              {/* sticky CTA that says WHERE it will open — always reachable without scrolling back */}
              <div className="sticky bottom-0 -mx-1 mt-1 bg-ink-900/95 px-1 pb-1 pt-2">
                {resumable === true && effectiveLaunchMode !== "chat" ? (
                  <div className="flex gap-2">
                    <button onClick={() => launch()} disabled={launching}
                      className="min-w-0 flex-1 rounded-lg bg-accent/20 px-4 py-2.5 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
                      {launching ? "abriendo…" : `↻ continuar en ${launchProject ? (projects.find((p) => p.id === launchProject)?.name ?? launchProject) : (launchCwd.trim() || "~")}`}
                    </button>
                    <button onClick={() => launch(false, undefined, { fresh: true })} disabled={launching}
                      className="min-w-0 flex-1 rounded-lg border border-ink-line px-4 py-2.5 text-sm font-medium text-white/70 transition hover:border-accent/50 disabled:opacity-40">
                      {launching ? "abriendo…" : `✦ nueva en ${launchProject ? (projects.find((p) => p.id === launchProject)?.name ?? launchProject) : (launchCwd.trim() || "~")}`}
                    </button>
                  </div>
                ) : (
                  <>
                    <button onClick={() => launch()} disabled={launching || chatTargetMissing || chatAgentMissing}
                      className="w-full rounded-lg bg-accent/20 px-4 py-2.5 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
                      {launching
                        ? "abriendo…"
                        : chatAgentMissing
                          ? "💬 agente de chat no disponible"
                          : chatTargetMissing
                            ? "💬 indica una carpeta o elige un proyecto"
                            : `${effectiveLaunchMode === "chat" ? "💬 abrir chat en" : "▶ abrir en"} ${launchProject ? (projects.find((p) => p.id === launchProject)?.name ?? launchProject) : (launchCwd.trim() || "~")}`}
                    </button>
                    {chatTargetMissing && (
                      <p className="mt-1 text-center font-mono text-[11px] text-amber-200/85">
                        Para abrir un chat, escribe una carpeta explícita o elige un proyecto trackeado.
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
        ) : panes.length === 0 ? (
          agent.adapter === "web-external" && agent.url ? (
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center font-mono text-xs text-white/65">
                Este agente vive en su propia web; el panel no ve su actividad ni si iniciaste sesión allí.
              </p>
              <a href={agent.url} target="_blank" rel="noopener noreferrer"
                className="rounded-full border border-accent/40 bg-gradient-to-b from-accent/40 to-accent/20 px-5 py-2 font-mono text-sm font-medium text-white shadow-[0_0_20px_-8px] shadow-accent transition hover:from-accent/50 active:scale-95">
                abrir {agent.name} ↗
              </a>
            </div>
          ) : agent.webPort && webHostname ? (
            // web-UI agent (e.g. DeepSeek Harness): its interactive surface is a local web app.
            // location.hostname keeps the link valid however you reached the panel (LAN, WG, localhost)
            // — as long as that tool's server binds beyond 127.0.0.1.
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center font-mono text-xs text-white/65">Este agente vive en su propia UI web (puerto {agent.webPort}).{agent.webTls ? " Cert self-signed: acepta el aviso del navegador la primera vez." : ""}</p>
              {/* webPort is the panel's authed proxy — ?t= mints the cookie that auths every follow-up request */}
              <div className="flex items-center gap-2">
                <a href={webUrl} target="_blank" rel="noopener noreferrer"
                  className="rounded-full border border-accent/40 bg-gradient-to-b from-accent/40 to-accent/20 px-5 py-2 font-mono text-sm font-medium text-white shadow-[0_0_20px_-8px] shadow-accent transition hover:from-accent/50 active:scale-95">
                  abrir UI web ↗
                </a>
                <button onClick={restartWeb} disabled={webStarting} title="parar y volver a arrancar (ej. tras instalar un plugin de dsh)"
                  className="rounded-full border border-ink-line bg-white/[0.06] px-4 py-2 font-mono text-sm text-white/70 transition hover:border-accent/50 hover:text-accent active:scale-95 disabled:opacity-50">
                  {webStarting ? "…" : "⟳ reiniciar"}
                </button>
                <button onClick={stopWeb} disabled={webStarting} title="apagar la UI web en su host"
                  className="rounded-full border border-red-400/25 bg-white/[0.04] px-3 py-2 font-mono text-sm text-red-300/70 transition hover:border-red-400/60 hover:bg-red-400/10 active:scale-95 disabled:opacity-50">
                  ⏻
                </button>
              </div>
            </div>
          ) : (
          agent.webOff ? (
            // installed web-UI agent whose server is down → one tap turns it on, on ITS host
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center font-mono text-xs text-white/65">La UI web de {agent.name} está apagada en {agent.host ?? "esta máquina"}.</p>
              <button onClick={startWeb} disabled={webStarting}
                className="rounded-full border border-emerald-400/40 bg-gradient-to-b from-emerald-400/30 to-emerald-400/10 px-5 py-2 font-mono text-sm font-medium text-emerald-100 transition hover:from-emerald-400/40 active:scale-95 disabled:opacity-50">
                {webStarting ? "prendiendo… (~10s)" : "▶ prender UI web"}
              </button>
            </div>
          ) : (
          <p className="py-6 text-center font-mono text-xs text-white/65">
            {agent.online ? "Este agente es una app (GUI) y no se puede abrir en tmux." : "Agente offline."}
          </p>
          )
          )
        ) : (
          // session picker — pick which tmux pane to open in fullscreen
          <div className="flex flex-col gap-2">
            <p className="mb-1 font-mono text-[11px] text-white/45">¿a cuál sesión?</p>
            {panes.map((p) => {
              const st = paneStatus(p);
              const tone = statusTone(st);
              const rowCls = tone === "amber" ? "border-amber-400/40 bg-amber-400/5" : tone === "emerald" ? "border-emerald-400/30 bg-emerald-400/5" : tone === "sky" ? "border-sky-400/40 bg-sky-400/5" : "border-ink-line bg-ink-850/50";
              return (
              <div key={p.paneId} className="flex items-stretch gap-1.5">
                <button onClick={() => { setPaneId(p.paneId); setFullscreen(true); }}
                  className={`min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-left transition hover:border-accent/40 hover:bg-ink-850 ${rowCls}`}>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 truncate font-mono text-xs text-white">
                      {p.name && <span className="mr-1.5 font-semibold text-accent">{p.name}</span>}
                      {isHerdrPane(p) && <span className="mr-1.5"><HerdrBadge /></span>}
                      {isAcpPane(p) && <span className="mr-1.5"><ChatBadge /></span>}
                      <span>{p.cwd}</span>
                    </div>
                    {/* same state pill as the mosaic tiles: trabajando / esperando input / terminó / idle */}
                    <span title={p.statusRule} className={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] ${PICKER_TONE_CLS[tone]}`}>{statusLabel(st)}</span>
                  </div>
                  <div className="font-mono text-[11px] text-white/65">{p.label} · {p.paneId}</div>
                </button>
                {/* rename from the picker too: on the phone this list is where sessions are chosen */}
                <button onClick={() => renamePane(p)} disabled={isHerdrPane(p) || isAcpPane(p)} title={isHerdrPane(p) ? HERDR_UNAVAILABLE_TITLE : isAcpPane(p) ? "no disponible para sesiones de chat ACP" : p.name ? "cambiar el nombre de la sesión" : "ponerle nombre a la sesión"}
                  className="shrink-0 rounded-xl border border-ink-line px-3 font-mono text-xs text-white/55 transition hover:border-accent/50 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-ink-line disabled:hover:text-white/55">
                  ✎
                </button>
                <button onClick={() => kill(p)} title={isHerdrPane(p) || isAcpPane(p) ? killPlan(p).title : "matar esta sesión"}
                  className="shrink-0 rounded-xl border border-red-400/25 px-3 font-mono text-xs text-red-300/70 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-red-400/25 disabled:hover:bg-transparent disabled:hover:text-red-300/70">
                  ✕
                </button>
              </div>
              );
            })}
            {canLaunch && (
              <button onClick={() => setShowLaunch(true)}
                className="rounded-xl border border-dashed border-ink-line px-3 py-2.5 text-left font-mono text-xs text-white/50 transition hover:border-accent/50 hover:text-accent">
                ＋ abrir otra sesión
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
