import { ChatIcon } from "../lib/chat-icon";
import { useChatMention } from "./ChatMention";
import { ChatUsage } from "./ChatUsage";
import { PaneSettingChips } from "./PaneSettingChips";
import { CLAUDE_PANE_MODES, readClaudePaneMode, type ClaudePaneMode } from "../lib/claude-pane-mode";
import { usePaneChat } from "./PaneChatView";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentRow, PaneRef, PaneEvent } from "../lib/api";
import { sendToPane, sendKey, getPane, getMacros, uploadFile, UPLOAD_MAX_MB, paneResize } from "../lib/api";
import { applyPaneEvent } from "../lib/pane-stream";
import { HERDR_UNAVAILABLE_TITLE, isHerdrPane, isHerdrPaneId, killPlan } from "../lib/herdr-pane";
import { HerdrBadge } from "./HerdrBadge";
import { usePaneStream } from "../lib/use-pane-stream";
import { attachKind, attachUploadName } from "../lib/attach-kind";
import { paneStatus, statusLabel } from "../lib/pane-status";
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
import { detectTerminalCanvasBgFromLines } from "../lib/terminal-canvas-bg";
import { useLiveFit, useLiveFitSync } from "../lib/use-live-fit";
import { isNarrowViewport } from "../lib/live-fit";
import { usePaneLive } from "../lib/use-pane-live";
import { LiveFitButton } from "./LiveFitButton";
import type { XtermViewHandle } from "./XtermView";

import { isAcpPaneId } from "../lib/acp-chat";

const XtermView = lazy(() => import("./XtermView"));

type Props = {
  agent: AgentRow;
  activePane: PaneRef;
  herdrLive: boolean;
  canType: boolean;
  onToast?: (text: string, live: boolean, ms?: number) => void;
  onOpenPath?: (path: string, host?: string) => void;
  sheet?: {
    enterOnSend: boolean;
    setEnterOnSend: (enabled: boolean) => void;
    onExit: () => void;
    hasMultiplePanes: boolean;
    onRename: (pane: PaneRef) => void;
    onKill: (pane: PaneRef) => void;
    onLaunch: () => void;
  };
};

// Narrow screens, HTML renderer: lines keep their terminal width (pan sideways) instead of
// wrapping, so the font may shrink below the old 11 px floor before the pan kicks in.
const HTML_MIN_FONT_NARROW_PX = 8;
const SENT_GRACE_MS = 10000; // how long a sent message counts as work before the polled status confirms it


export default function TerminalViewer({ agent, activePane, herdrLive, canType, onToast, onOpenPath, sheet }: Props) {
  const host = agent.host;
  const paneToWatch = activePane.paneId;
  const [text, setText] = useState("");
  const [embedEnterOnSend, setEmbedEnterOnSend] = useState(true);
  const enterOnSend = sheet?.enterOnSend ?? embedEnterOnSend;
  const setEnterOnSend = sheet?.setEnterOnSend ?? setEmbedEnterOnSend;
  const [enterSends, setEnterSends] = useState(() => {
    try { return localStorage.getItem("mt3k.enterSends") !== "false"; }
    catch { return true; }
  });
  // En angosto: macros + checkboxes viven en un panel plegable (cerrado por defecto salvo localStorage).
  const [sheetExtrasOpen, setSheetExtrasOpen] = useState(() => {
    try { return localStorage.getItem("mt3k.sheetExtrasOpen") === "true"; }
    catch { return false; }
  });
  const [composerCollapsed, setComposerCollapsed] = useState(() => {
    try { return localStorage.getItem("mt3k.sheetComposerCollapsed") === "true"; }
    catch { return false; }
  });
  const composerRef = useRef<HTMLDivElement>(null);
  const toggleComposer = () => {
    if (!composerCollapsed && document.activeElement instanceof HTMLElement &&
      composerRef.current?.contains(document.activeElement)) document.activeElement.blur();
    const collapsed = !composerCollapsed;
    setComposerCollapsed(collapsed);
    try { localStorage.setItem("mt3k.sheetComposerCollapsed", String(collapsed)); } catch { /* modo privado */ }
  };
  const composerHidden = Boolean(sheet && composerCollapsed);
  const [sending, setSending] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [term, setTerm] = useState<string[]>([]);
  const latestTerm = useRef<string[]>([]);
  const [macros, setMacros] = useState<string[]>([]); // one-tap quick prompts for the compose bar
  const [uploading, setUploading] = useState(false); // screenshot upload in flight
  const fileRef = useRef<HTMLInputElement>(null); // hidden file input behind the 📎 button
  const composeNarrowRef = useRef<HTMLTextAreaElement>(null); // textarea de una línea en móvil (crece hasta 4)
  const [preference, setRenderer] = useTermRenderer();
  const [herdrLivePref] = useHerdrLive();
  const [kittyImagesPref] = useKittyImages();
  const [failed, setFailed] = useState(false);
  const renderer: TermRenderer = failed ? "html" : preference;
  const htmlCanvasBg = useMemo(() => {
    if (renderer !== "html") return undefined;
    return detectTerminalCanvasBgFromLines(term) ?? "var(--terminal-bg)";
  }, [term, renderer]);
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => setFailed(false), [preference]);
  const termRef = useRef<HTMLPreElement>(null);
  const xtermCopyRef = useRef<XtermViewHandle>(null);
  const stickToBottom = useRef(true); // auto-scroll only while the user is at the bottom — scrolling up must not fight the live feed
  const [scrolledUp, setScrolledUp] = useState(false); // mirrors stickToBottom for the "↓ al final" pill

  useEffect(() => {
    getMacros().then((r) => { if (r?.macros) setMacros(r.macros); });
  }, []);
  useEffect(() => setToolsOpen(false), [paneToWatch]);
  const links = useTerminalLinks({ cwd: activePane.cwd, host, onOpenPath });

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
  }, [paneToWatch, host]);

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
  // The pane status arrives by polling, so right after a send the chat would look idle for a few seconds.
  // A sent message counts as work until the real status says so, or the grace period runs out.
  const paneWorking = paneStatus(activePane) === "working";
  const [sentTo, setSentTo] = useState<{ pane: string; at: number }>();
  useEffect(() => {
    if (!sentTo) return;
    if (paneWorking) { setSentTo(undefined); return; }
    const timer = setTimeout(() => setSentTo(undefined), Math.max(0, SENT_GRACE_MS - (Date.now() - sentTo.at)));
    return () => clearTimeout(timer);
  }, [sentTo, paneWorking]);
  const working = paneWorking || sentTo?.pane === paneToWatch;
  // "Steer" on a queued bubble is the same chord as "Send now": Claude Code delivers what is queued at once.
  const chat = usePaneChat(paneToWatch, host, working, agent.id === "claude" && canType ? () => key("SendNow") : undefined,
    paneStatus(activePane) === "blocked");
  const paneState = paneStatus(activePane);
  // "done" is a finished turn nobody has opened yet: the prompt is as free as when the status says "idle".
  const paneSettled = paneState === "idle" || paneState === "done";
  const canSelectMode = chat.active && canType && agent.id === "claude" && paneSettled && !working;
  const modeTarget = JSON.stringify([host, paneToWatch]);
  const [settingTargets, setSettingTargets] = useState<string[]>([]);
  const settingBusy = settingTargets.includes(modeTarget);
  const modeGuard = useRef({ target: modeTarget, enabled: canSelectMode });
  modeGuard.current = { target: modeTarget, enabled: canSelectMode };
  useEffect(() => () => { modeGuard.current.enabled = false; }, []);
  const [paneMode, setPaneMode] = useState<ClaudePaneMode>();
  const [modeChanging, setModeChanging] = useState(false);
  useEffect(() => {
    setPaneMode(undefined);
    if (!canSelectMode) return;
    let cancelled = false;
    void getPane(paneToWatch, host, true).then(result => {
      if (!cancelled && result?.ok) setPaneMode(readClaudePaneMode(result.content, result.styled));
    });
    return () => { cancelled = true; };
  }, [modeTarget, canSelectMode, host, paneToWatch]);

  const changeMode = async (target: ClaudePaneMode) => {
    if (!canSelectMode || !paneMode || modeChanging || settingBusy || target === "bypass permissions on") return;
    setModeChanging(true);
    const stillIdle = () => modeGuard.current.target === modeTarget && modeGuard.current.enabled;
    const read = async () => {
      const result = await getPane(paneToWatch, host, true);
      return result?.ok ? readClaudePaneMode(result.content, result.styled) : undefined;
    };
    try {
      let mode = await read();
      const visited = new Set<ClaudePaneMode>();
      while (mode && mode !== target && !visited.has(mode) && stillIdle()) {
        if (await read() !== mode || !stillIdle()) break;
        visited.add(mode);
        const sent = await sendKey(paneToWatch, "ShiftTab", host);
        if (!sent?.ok) break;
        const previous = mode;
        for (let attempt = 0; attempt < 4 && mode === previous && stillIdle(); attempt++) {
          await new Promise(resolve => window.setTimeout(resolve, 180));
          mode = await read();
        }
      }
      if (stillIdle()) setPaneMode(mode);
      if (mode !== target || !stillIdle()) onToast?.("No se pudo confirmar el modo de permisos", false);
    } finally {
      setModeChanging(false);
    }
  };
  const liveEligible = !chat.active && !!(
    paneToWatch &&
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
  const sheetRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = sheetRoot.current;
    const viewport = window.visualViewport;
    if (!element || !viewport || !narrowViewportForFit) return;
    const accommodateKeyboard = () => {
      // Some mobile browsers shrink only the visual viewport when the keyboard
      // opens. Pinching should continue to zoom the existing sheet.
      const keyboard = Math.abs(viewport.scale - 1) < 0.01 && viewport.height < window.innerHeight - 1;
      element.style.height = keyboard ? `${Math.floor(viewport.height)}px` : "";
      element.style.top = keyboard ? `${viewport.offsetTop}px` : "";
    };
    accommodateKeyboard();
    viewport.addEventListener("resize", accommodateKeyboard);
    viewport.addEventListener("scroll", accommodateKeyboard);
    return () => {
      viewport.removeEventListener("resize", accommodateKeyboard);
      viewport.removeEventListener("scroll", accommodateKeyboard);
      element.style.height = "";
      element.style.top = "";
    };
  }, [narrowViewportForFit, Boolean(sheet)]);
  const bottomAnchor = Boolean(sheet);
  const liveFit = useLiveFit({
    containerRef: previewRef,
    resetKey: `${host ?? ""}|${paneToWatch ?? ""}`,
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
    enabled: !chat.active && !!(paneToWatch && !liveActive),
    onEvent: applyTerm,
    onAlt: (alt, sgr) => {
      if (alt !== null) setAltPane(alt);
      if (sgr !== null) setMouseSgr(sgr);
    },
    onTuiWheel: setTuiWheel,
  });

  // keep the terminal scrolled to the latest output — but only if the user hasn't scrolled up to
  // read, and never while they're selecting (a re-layout under an active selection is unreadable)
  useEffect(() => {
    const el = termRef.current;
    if (el && stickToBottom.current && !selectionInTerm() && !touchDown.current) el.scrollTop = el.scrollHeight;
  }, [term, renderer]);

  const [fittedMobileFont, setFittedMobileFont] = useState(11);
  const [termWide, setTermWide] = useState(false);
  const termFont = termWide ? userTermFont : fittedMobileFont;
  const pathPreview = usePathPreview(previewRef, host, `${paneToWatch}|${renderer}`);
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
      if (!pane || isHerdrPaneId(pane) || isAcpPaneId(pane) || !el || el.clientWidth < 900) return; // Herdr/ACP: sin /api/pane-resize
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
  }, [paneToWatch, termFont, host, renderer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = renderer === "xterm" ? previewRef.current : termRef.current;
    if (!el) return;
    const fit = () => {
      const wide = el.clientWidth >= 900;
      setTermWide(wide);
      if (!wide && renderer === "html") setFittedMobileFont(Math.max(HTML_MIN_FONT_NARROW_PX, Math.min(20, Math.floor((el.clientWidth - 24) / (termCols * 0.62)))));
      if (wide) queuePaneResize();
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [termCols, paneToWatch, renderer]); // eslint-disable-line react-hooks/exhaustive-deps

  // re-stick whenever a different pane opens in fullscreen
  useEffect(() => { stickToBottom.current = true; setScrolledUp(false); }, [paneToWatch, renderer]);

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
    if (!activePane || !text.trim() || sending || settingBusy) return;
    setSending(true);
    const submits = enterOnSend || isHerdrPane(activePane); // hc send siempre pulsa Enter
    const r = await sendToPane(activePane.paneId, text, submits, host);
    setSending(false);
    if (r?.ok && submits) setSentTo({ pane: paneToWatch, at: Date.now() });
    if (r?.ok) { onToast?.(`enviado a ${agent?.name} · ${activePane.label}`, true); setText(""); }
    else { onToast?.(r?.err ? `error: ${r.err}` : `no se pudo enviar a ${agent?.name}`, false); }
  };

  // one-tap quick prompt: sends immediately (with enter) — the whole point is zero typing on the phone
  const sendMacro = async (m: string) => {
    if (!activePane || sending || settingBusy) return;
    setSending(true);
    const r = await sendToPane(activePane.paneId, m, true, host);
    setSending(false);
    if (r?.ok) setSentTo({ pane: paneToWatch, at: Date.now() });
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
    autosizeNarrowCompose();
  }, [text]);

  const chatFieldRef = useRef<HTMLTextAreaElement>(null);
  const mention = useChatMention({ text, setText, field: chatFieldRef, cwd: activePane.cwd, host });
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
    if (!activePane || settingBusy) return;
    const r = await sendKey(activePane.paneId, k, host);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar la tecla", false);
    else window.dispatchEvent(new CustomEvent("pane-key", { detail: { paneId: activePane.paneId, host } })); // the chat re-reads the screen at once
  };

  // Pantalla alterna: SGR solo con mouse_sgr confirmado; si no, PageUp/Down. zcode: aviso sin teclas.
  const altTui = (altPane || tuiWheel) && agent?.id !== "zcode";
  const useSgrWheel = altTui && mouseSgr === true;
  const usePageWheel = altTui && mouseSgr !== true;
  const altWheelAlive = useRef(false);
  useEffect(() => {
    altWheelAlive.current = useSgrWheel;
    return () => {
      wheelGeneration.current += 1;
      altWheelSession.current.generation = wheelGeneration.current;
      altWheelAlive.current = false;
    };
  }, [useSgrWheel, paneToWatch]);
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
      {uploading ? "…" : chat.active ? <ChatIcon name="attach" /> : "📎"}
    </button>
  );

    return (
      <div ref={sheet ? sheetRoot : undefined} className={sheet ? "terminal-sheet fixed inset-0 z-[60] flex flex-col bg-ink-900" : "flex min-h-0 min-w-0 flex-1 flex-col bg-ink-900"}
        style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
        {sheet ? <>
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
            {chat.toggle}
            <button onClick={sheet.onExit}
              className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/55 transition hover:text-white">
              {sheet.hasMultiplePanes ? "← sesiones" : "✕ salir"}
            </button>
            <button type="button" aria-expanded={toolsOpen} aria-label="Opciones de terminal"
              className="glass-chip px-2 sm:hidden" onClick={() => setToolsOpen(open => !open)}>•••</button>
          </div>
          <div className={`sheet-actions shrink-0 items-center gap-1.5 ${toolsOpen ? "flex" : "hidden sm:flex"}`}>
            {toolsOpen && chat.active && <p className="chat-menu-hint">El historial del chat puede tardar unos segundos en actualizarse.</p>}
            <button type="button" onClick={() => void sheet.onRename(activePane)} disabled={isHerdrPane(activePane)} title={isHerdrPane(activePane) ? HERDR_UNAVAILABLE_TITLE : "renombrar esta sesión"}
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
              <button onClick={sheet.onLaunch} title="abrir otra sesión"
                className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/55 transition hover:border-accent/50 hover:text-accent">
                ＋ nueva
              </button>
            )}
            <button onClick={() => sheet.onKill(activePane)} title={killPlan(activePane).title}
              className="rounded-lg border border-red-400/25 px-2.5 py-1 font-mono text-[11px] text-red-300/70 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-red-400/25 disabled:hover:bg-transparent disabled:hover:text-red-300/70">
              ⏻ matar
            </button>
          </div>
        </header>
        </> : (
          <header className="flex shrink-0 items-center gap-2 px-3 py-1.5 font-mono text-xs">
            <span className="min-w-0 flex-1 truncate">{activePane.name || activePane.label || agent.name}</span>
            <span className="text-white/75">{statusLabel(paneStatus(activePane))}</span>
            {showLiveFit && <LiveFitButton active={liveFit.active} disabled={live.state.status === "connecting"} onToggle={liveFit.toggle} />}
            {chat.toggle}
          </header>
        )}

        {/* sanitized HTML: ansiToHtml escapes all text; spans carry only numeric-derived colors */}
        {chat.active && <ChatUsage agentId={agent.id} />}
        {chat.view}
        <div ref={previewRef} className="glass-well relative mt-1 flex min-h-0 flex-1 flex-col overflow-hidden sm:mb-1" style={chat.active ? { display: "none" } : renderer === "xterm" ? { fontSize: termFont, lineHeight: 1 } : undefined}>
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
            <Suspense fallback={<div className="flex-1 bg-[var(--terminal-bg)]" />}>
              {liveActive ? (
                <XtermView
                  ref={xtermCopyRef}
                  key={`${host}|${paneToWatch}|live`}
                  fontSize={liveFit.active ? liveFit.fontPx : userTermFont}
                  branches={links.branches}
                  onLinkClick={links.onClick}
                  scrollback={LIVE_SCROLLBACK}
                  bottomAnchor={bottomAnchor}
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
                <XtermView ref={xtermCopyRef} key={`${host}|${paneToWatch}|snap`} lines={term} fontSize={termFont} bottomAnchor={bottomAnchor} branches={links.branches} onLinkClick={links.onClick} onScrolledUp={setScrolledUp} altTui={altTui} onWheel={onTermWheel} onWidth={(width, cols) => {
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
            <span className={bottomAnchor ? "flex min-h-full flex-col justify-end" : "contents"}>
              <span className={!termWide ? "whitespace-pre [&>span]:whitespace-pre [&>span]:[overflow-wrap:normal]" : undefined}>
                {term.length > 0 && !(term.length === 1 && term[0] === "")
                  ? term.map((line, index) => <TerminalLine key={index} line={line} last={index === term.length - 1} branches={links.branches} />)
                  : <span style={{ opacity: .4 }}>cargando terminal…</span>}
              </span>
            </span>
          </pre>
          </>}
          <PathPreviewCard {...pathPreview} />
        </div>

        <div className={chat.active ? "chat-dock font-mono" : "shrink-0"}>
          {sheet && <div className={`flex justify-center ${composerHidden ? "glass-pop glass-solid rounded-xl" : ""}`}>
            <button type="button"
              className="grid min-h-[44px] min-w-16 place-items-center rounded-xl text-white/55 transition hover:text-white focus-visible:outline focus-visible:outline-accent"
              aria-expanded={!composerHidden} aria-controls="terminal-sheet-composer"
              aria-label={composerHidden ? "Mostrar controles de envío" : "Plegar controles de envío"}
              title={composerHidden ? "Mostrar controles de envío" : "Plegar controles de envío"}
              onClick={toggleComposer}>
              <span aria-hidden className="h-1 w-7 rounded-full bg-current" />
            </button>
          </div>}
          <div ref={composerRef} id={sheet ? "terminal-sheet-composer" : undefined}
            className={chat.active ? "chat-controls" : "glass-pop glass-solid sheet-controls shrink-0 rounded-2xl p-2"}
            style={{ display: composerHidden ? "none" : undefined, paddingLeft: "calc(0.75rem + env(safe-area-inset-left))", paddingRight: "calc(0.75rem + env(safe-area-inset-right))" }}>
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
          {chat.active ? <div className="pane-chat-composer" data-pet={working ? "typing" : paneState === "blocked" ? "failed" : "idle"}>
            <div className="chat-segments">
              <span className="pane-chat-chip pane-chat-agent">{agent.name}</span>
              <PaneSettingChips key={modeTarget} paneId={paneToWatch} host={host}
                model={chat.metadata?.model} effort={chat.metadata?.effort}
                onBusy={busy => setSettingTargets(targets => busy ? [...targets, modeTarget] : targets.filter(target => target !== modeTarget))}
                disabledReason={!["claude", "codex"].includes(agent.id) ? "Este agente no admite cambios de sesión"
                  : !canType ? "Este dispositivo no puede escribir en la sesión"
                  : modeChanging ? "Se está cambiando el modo de permisos"
                  : working || paneState === "working" ? "La sesión está trabajando"
                  : paneState === "blocked" ? "Resuelve el diálogo en la terminal"
                  : !paneSettled ? "La sesión debe estar inactiva" : undefined} />
              {paneMode && canSelectMode ? <select aria-label="Modo de permisos"
                className="pane-chat-chip chat-permission bg-transparent max-w-full" value={paneMode} disabled={modeChanging || settingBusy}
                onChange={e => void changeMode(e.target.value as ClaudePaneMode)}>
                {paneMode === "bypass permissions on" && <option value={paneMode} disabled>Omitir permisos</option>}
                {CLAUDE_PANE_MODES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select> : chat.metadata?.mode && <span className="pane-chat-chip chat-permission" title={
                working ? "La sesión está trabajando" : paneState === "blocked"
                  ? "Resuelve el diálogo en la terminal" : "El modo actual no se pudo verificar en la terminal"
              }>{chat.metadata.mode}</span>}
            </div>
            {/* A blocked session waits on a dialog: its keys come up on their own, without opening the extras. */}
            {paneState === "blocked" && !working && canType && <div className="agent-keys chat-blocked-keys flex items-center gap-1.5 overflow-x-auto">{sheetAgentKeys}</div>}
            {mention.menu}
            <div className="chat-entry"><span aria-hidden>❯</span><textarea ref={chatFieldRef} className="bg-transparent" value={text} onChange={e => setText(e.target.value)} onPaste={onComposePaste}
              onKeyDown={event => { if (!mention.onKeyDown(event)) onComposeKeyDown(event); }} onSelect={mention.track} rows={2}
              aria-label={`Mensaje a ${agent.name} en ${host ?? "local"}`}
              placeholder="Escribe un mensaje. @ para archivos"
              /></div>
            <div className="chat-toolbar">
              {sheetAttachButton}
              <button type="button" className="chat-extra" title="Más controles" aria-label="Más controles" aria-expanded={sheetExtrasOpen}
                aria-controls="chat-compose-extras" onClick={toggleSheetExtras}><ChatIcon name="options" /></button>
              <div className="ml-auto flex items-center gap-2">
                {working && agent.id === "claude" && <button type="button" className="chat-sendnow" onClick={() => key("SendNow")}
                  title="Enviar lo encolado ahora">↳ Send now</button>}
                {working && <button type="button" className="chat-stop" disabled={!canType || settingBusy} aria-label="Interrumpir (Escape)" title="Interrumpir (Escape)" onClick={() => key("Escape")}>■</button>}
                <button type="button" onClick={() => void send()} disabled={!text.trim() || sending || uploading || settingBusy}
                  className="chat-send">
                  {sending ? "enviando…" : uploading ? "subiendo…" : "[↑ Send]"}
                </button>
              </div>
            </div>
            <div id="chat-compose-extras" hidden={!sheetExtrasOpen}>
              <div className="agent-keys flex gap-1.5 overflow-x-auto py-2">{sheetAgentKeys}</div>
              {sheetMacroRow}
              <div className="flex flex-wrap gap-3">{sheetEnterChecks}</div>
            </div>
          </div> : <>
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
              <button type="button" onClick={() => void send()} disabled={!text.trim() || sending || uploading || settingBusy}
                className="agent-send px-4 py-2 text-sm font-medium transition hover:bg-accent/30 disabled:opacity-40">
                {sending ? "enviando…" : uploading ? "subiendo…" : "enviar"}
              </button>
            </div>
          </div>
          {/* <640 px: teclas + panel plegable + fila única de composición */}
          <div className="term-composer font-mono sm:hidden">
            <div className="agent-keys sheet-keys-scroll term-keys flex items-center gap-1.5 overflow-x-auto overscroll-x-contain">
              {sheetAgentKeys}
            </div>
            <div className="chat-entry">
              <span aria-hidden>❯</span>
              <textarea
                ref={composeNarrowRef}
                value={text}
                onChange={(e) => { setText(e.target.value); autosizeNarrowCompose(); }}
                onPaste={onComposePaste}
                onKeyDown={onComposeKeyDown}
                rows={1}
                aria-label={`Mensaje a ${agent.name} en ${host ?? "local"}`}
                placeholder="Escribe un mensaje"
                className="sheet-compose-field bg-transparent" />
              <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
                title="adjuntar screenshot, PDF o audio" aria-label="Adjuntar screenshot, PDF o audio">
                {uploading ? "…" : <ChatIcon name="attach" />}
              </button>
              <button type="button" onClick={toggleSheetExtras} aria-expanded={sheetExtrasOpen} aria-controls="sheet-extras-panel"
                title={sheetExtrasOpen ? "Ocultar macros y opciones de envío" : "Mostrar macros y opciones de envío"}
                aria-label={sheetExtrasOpen ? "Ocultar macros y opciones de envío" : "Mostrar macros y opciones de envío"}>
                <ChatIcon name="options" />
              </button>
              <button type="button" onClick={() => void send()} disabled={!text.trim() || sending || uploading || settingBusy}
                className="chat-send">
                {sending ? "enviando…" : uploading ? "subiendo…" : "[↑ Send]"}
              </button>
            </div>
            <div id="sheet-extras-panel" hidden={!sheetExtrasOpen} className="sheet-extras-panel">
              {sheetMacroRow}
              <div className="sheet-extras-checks flex min-w-0 flex-row items-center gap-3">{sheetEnterChecks}</div>
            </div>
          </div>
          </>}
          </div>
        </div>
      </div>
    );
}
