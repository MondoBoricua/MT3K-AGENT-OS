import { usePaneChat } from "./PaneChatView";
import { basenamePath } from "../lib/agents-spaces";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { paneResize, sendKey, setPaneLabel, type PaneEvent } from "../lib/api";
import { measuredLineHeightPx } from "../lib/alt-pane-wheel";
import type { Session } from "../lib/mosaic-presets";
import { paneStatus, statusLabel, statusTone } from "../lib/pane-status";
import { applyPaneEvent } from "../lib/pane-stream";
import { usePaneStream } from "../lib/use-pane-stream";
import AgentLogo from "./AgentLogo";
import { AlwaysApproveBadge, ChatBadge } from "./ChatBadge";
import { HerdrBadge } from "./HerdrBadge";
import { acpChatIdFromPaneId, chatDisplayState, isAcpPane, paneInitialAlwaysApprove } from "../lib/acp-chat";
import { useAcpChatStream } from "../lib/use-acp-chat";
import { HERDR_UNAVAILABLE_TITLE, isHerdrPane } from "../lib/herdr-pane";
import { TerminalLine } from "./TerminalLines";
import { useTerminalLinks } from "../lib/use-terminal-links";
import { usePathPreview } from "../lib/use-path-preview";
import { PathPreviewCard } from "./PathPreviewCard";

import { useTermRenderer, useHerdrLive, useKittyImages, TerminalBoundary, type TermRenderer } from "../lib/term-renderer";
import { LIVE_SCROLLBACK, isLiveViewActive, shouldShowLiveFallback, shouldUseHerdrLive } from "../lib/pane-live";
import { TERMINAL_DEFAULT_CANVAS_BG, detectTerminalCanvasBgFromLines, resolvedTerminalCanvasBg } from "../lib/terminal-canvas-bg";
import { useLiveFit, useLiveFitSync } from "../lib/use-live-fit";
import { usePaneLive } from "../lib/use-pane-live";
import { LiveFitButton } from "./LiveFitButton";
import type { XtermViewHandle } from "./XtermView";
const XtermView = lazy(() => import("./XtermView"));
/** Una página por gesto de rueda: evita una ráfaga de teclas con el trackpad. */
const TUI_WHEEL_GAP_MS = 220;

type Props = {
  slotNumber?: number;
  session: Session;
  focused: boolean;
  tickMs: number;
  onFocus: () => void;
  onExpand: () => void;
  onRemove?: () => void;
  onToast?: (text: string, live: boolean, ms?: number) => void;
  onOpenPath?: (path: string, host?: string) => void;
  /** Vista Espacios: oculta quitar del mosaico */
  hideRemove?: boolean;
  /** Vista Espacios: el expandir vive fuera del tile */
  hideHeaderExpand?: boolean;
  /** Llena el alto del contenedor padre (flex) */
  fillHeight?: boolean;
  /** Tamaño de letra de la terminal (por defecto el del mosaico) */
  fontPx?: number;
  /** Permite terminal en vivo (Herdr Core); activo en Espacios y Mosaico */
  allowLive?: boolean;
  /** El servidor anuncia soporte de terminal en vivo */
  serverLive?: boolean;
  /** El llamador puede escribir/enviar eventos de ratón */
  canType?: boolean;
};

const TONE_CLS = {
  emerald: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
  amber: "border-amber-400/40 bg-amber-400/10 text-amber-200",
  sky: "border-sky-400/40 bg-sky-400/10 text-sky-200",
  muted: "border-ink-line bg-ink-850/60 text-white/50",
} as const;

const TILE_FONT_PX = 12;

/** Vista compacta de solo lectura para un chat ACP dentro del Mosaico (sin xterm ni pane-stream). */
function AcpCompactTile({ slotNumber, session, focused, onFocus, onExpand, onRemove, hideRemove, hideHeaderExpand, fillHeight }: Props) {
  const { agent, pane } = session;
  const chatId = acpChatIdFromPaneId(pane.paneId);
  const initialAlwaysApprove = paneInitialAlwaysApprove(pane);
  const { state, connected } = useAcpChatStream({
    chatId,
    host: agent.host,
    enabled: true,
    defaults: { agentId: pane.agent ?? "", agentName: agent.name, alwaysApprove: initialAlwaysApprove },
  });
  const isAlwaysApprove = state.alwaysApprove;
  const st = paneStatus(pane);
  const tone = statusTone(st);
  const badge = chatDisplayState(state, connected);
  const lastMsg = [...state.items].reverse().find((it) => it.kind === "message" || it.kind === "user" || it.kind === "tool");

  return (
    <div
      onClick={onFocus}
      className={`mosaic-tile glass-well hud-frame hud-frame--${st} flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border ${
        fillHeight ? "h-full min-h-0 flex-1" : ""
      } ${focused ? "hud-focused" : ""}`}
    >
      <header className="hud-bar flex shrink-0 items-center justify-between gap-2 border-b px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {slotNumber && <b className="text-xs text-white/70">{slotNumber}</b>}
          <AgentLogo id={agent.id} logo={agent.logo} online={agent.online} className="h-4 w-4 shrink-0" />
          <strong className="truncate text-xs" title={agent.name + " · " + pane.cwd}>
            {state.title || pane.name || basenamePath(pane.cwd) || agent.name}
          </strong>
          <small className="max-w-[34%] shrink-0 truncate font-mono text-[11px] text-sky-200">{agent.host ?? "local"}</small>
          <ChatBadge />
          {isAlwaysApprove && <AlwaysApproveBadge />}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span title={pane.statusRule || statusLabel(st)} className={`rounded-full border px-2 py-0.5 font-mono text-[11px] ${TONE_CLS[tone]}`}>
            <span className="pane-state">{statusLabel(st)}</span>
            <span aria-hidden className="pane-symbol">{statusLabel(st).split(" ")[0]}</span>
          </span>
          {!hideHeaderExpand && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onExpand(); }}
              title="abrir chat completo"
              aria-label="abrir chat completo"
              className="rounded border border-ink-line px-1.5 py-0.5 font-mono text-xs text-white/60 transition hover:border-accent/50 hover:text-accent"
            >
              ⤢
            </button>
          )}
          {!hideRemove && onRemove && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onRemove(); }}
              title="quitar del mosaico"
              aria-label="quitar del mosaico"
              className="rounded border border-ink-line px-1.5 py-0.5 font-mono text-xs text-white/60 transition hover:border-red-400/50 hover:text-red-300"
            >
              ✕
            </button>
          )}
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs text-white/80">
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-white/55">
          <span>{state.model}</span>
          {state.mode !== "—" && <span>· {state.mode}</span>}
          <span>· {badge.label}</span>
        </div>
        {state.openAsks > 0 && (
          <div className="rounded-lg border border-amber-400/40 bg-amber-400/15 px-2.5 py-1.5 font-mono text-[11px] text-amber-100">
            ⏳ Hay {state.openAsks} permiso{state.openAsks === 1 ? "" : "s"} pendiente{state.openAsks === 1 ? "" : "s"} — amplía para responder.
          </div>
        )}
        <div className="glass flex-1 rounded-xl p-2.5 text-xs leading-relaxed text-white/85 whitespace-pre-wrap break-words">
          {lastMsg
            ? lastMsg.kind === "tool"
              ? `🔧 ${lastMsg.title} (${lastMsg.status})${lastMsg.command ? ` · ${lastMsg.command}` : ""}`
              : lastMsg.text.slice(-500)
            : state.lastPreview || "Sin mensajes todavía."}
        </div>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onExpand(); }}
          className="self-start rounded-lg border border-accent/45 bg-accent/15 px-2.5 py-1 font-mono text-[11px] text-accent transition hover:bg-accent/25"
        >
          Abrir chat completo ⤢
        </button>
      </div>
    </div>
  );
}

export default function PaneTile(props: Props) {
  if (isAcpPane(props.session.pane)) return <AcpCompactTile {...props} />;
  return <TerminalPaneTile {...props} />;
}

function TerminalPaneTile({ slotNumber, session, focused, tickMs, onFocus, onExpand, onRemove, onToast, onOpenPath, hideRemove, hideHeaderExpand, fillHeight, fontPx = TILE_FONT_PX, allowLive = false, serverLive = false, canType = true }: Props) {
  const { agent, pane } = session;
  const host = agent.host;
  const links = useTerminalLinks({ cwd: pane.cwd, host, onOpenPath });
  const [term, setTerm] = useState<string[]>([]);
  const [localName, setLocalName] = useState<string | null>(null);
  const latestTerm = useRef<string[]>([]);
  const termRef = useRef<HTMLPreElement>(null);
  const [preference] = useTermRenderer();
  const [herdrLivePref] = useHerdrLive();
  const [kittyImagesPref] = useKittyImages();
  const [failed, setFailed] = useState(false);
  const renderer: TermRenderer = failed ? "html" : preference;
  const htmlCanvasBg = useMemo(() => {
    if (renderer !== "html") return TERMINAL_DEFAULT_CANVAS_BG;
    return resolvedTerminalCanvasBg(detectTerminalCanvasBgFromLines(term));
  }, [term, renderer]);
  const previewRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XtermViewHandle>(null);
  useEffect(() => setFailed(false), [preference]);
  const pathPreview = usePathPreview(previewRef, host, `${pane.paneId}|${renderer}`);
  const stickToBottom = useRef(true);
  const [scrolledUp, setScrolledUp] = useState(false);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastResize = useRef<{ cols: number; rows: number } | null>(null);
  // Herdr con ratón activo en el programa (Grok): la rueda pasa página DENTRO del agente, como en la app de Herdr.
  const [tuiWheel, setTuiWheel] = useState(false);
  const wheelAt = useRef(0);

  useEffect(() => {
    latestTerm.current = [];
    setTerm([]);
    setLocalName(null);
    stickToBottom.current = true;
    setScrolledUp(false);
    lastResize.current = null;
    setTuiWheel(false);
    wheelAt.current = 0;
  }, [pane.paneId, host]);

  useEffect(() => {
    setLocalName(null);
  }, [pane.name]);

  const displayName = localName !== null ? (localName || undefined) : pane.name;

  const handleRename = async () => {
    const next = window.prompt("Nombre de la sesión", displayName ?? "");
    if (next === null) return;
    const r = await setPaneLabel(pane.paneId, next.trim(), host);
    if (r?.ok) {
      setLocalName(r.name ?? "");
      window.dispatchEvent(new Event("mt3k:refresh-change"));
      onToast?.(r.name ? `sesión renombrada a «${r.name}»` : "nombre de sesión borrado", true);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo renombrar la sesión", false);
    }
  };

  const onEvent = (ev: PaneEvent) => {
    const next = applyPaneEvent(latestTerm.current, ev);
    latestTerm.current = next;
    setTerm(next);
  };

  const chat = usePaneChat(pane.paneId, host, paneStatus(pane) === "working");
  const liveEligible = !chat.active && shouldUseHerdrLive({
    paneId: pane.paneId,
    host,
    allowLive,
    serverLive,
    userEnabled: herdrLivePref,
    renderer,
    fallback: false,
  });
  const liveFit = useLiveFit({
    containerRef: previewRef,
    resetKey: `${host ?? ""}|${pane.paneId}`,
    terminalKey: `${host ?? ""}|${pane.paneId}`,
    panelFontPx: fontPx,
    liveEligible,
    canType,
  });
  const live = usePaneLive({
    paneId: pane.paneId,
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
    paneId: pane.paneId,
    host,
    enabled: !chat.active && !liveActive,
    tickMs,
    onEvent,
    onTuiWheel: setTuiWheel,
  });

  const onTuiWheelEvent = (e: Pick<WheelEvent, "deltaY">) => {
    if (e.deltaY === 0) return;
    const now = Date.now();
    if (now - wheelAt.current < TUI_WHEEL_GAP_MS) return;
    wheelAt.current = now;
    void sendKey(pane.paneId, e.deltaY < 0 ? "PageUp" : "PageDown", host).then((r) => {
      if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar la tecla", false);
    });
  };

  useEffect(() => { stickToBottom.current = true; setScrolledUp(false); }, [renderer]);

  useEffect(() => {
    const el = termRef.current;
    if (el && stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [term, renderer]);

  useEffect(() => {
    const measure = () => renderer === "xterm" ? previewRef.current : termRef.current;
    const el = measure();
    if (!el) return;
    const scheduleResize = () => {
      if (resizeTimer.current) clearTimeout(resizeTimer.current);
      resizeTimer.current = setTimeout(() => {
        resizeTimer.current = null;
        const pre = measure();
        if (isHerdrPane(pane) || !pre || pre.clientWidth <= 0 || pre.clientHeight <= 0) return; // Herdr: sin /api/pane-resize
        const lh = measuredLineHeightPx(pre, fontPx);
        const cols = Math.min(220, Math.max(60, Math.floor((pre.clientWidth - 24) / (0.62 * fontPx))));
        const rows = Math.min(80, Math.max(20, Math.floor(pre.clientHeight / lh)));
        const prev = lastResize.current;
        if (prev && prev.cols === cols && prev.rows === rows) return;
        void paneResize(pane.paneId, cols, rows, host).then((r) => {
          if (r?.ok && !r.skipped) {
            lastResize.current = { cols, rows };
          }
        });
      }, 300);
    };
    scheduleResize();
    const ro = new ResizeObserver(scheduleResize);
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (resizeTimer.current) clearTimeout(resizeTimer.current);
    };
  }, [pane.paneId, host, renderer, fontPx]);

  const onScroll = () => {
    const el = termRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    stickToBottom.current = atBottom;
    setScrolledUp((prev) => (prev === !atBottom ? prev : !atBottom));
  };

  const jumpToBottom = (e: React.MouseEvent) => {
    e.stopPropagation();
    xtermRef.current?.jumpToBottom();
    const el = termRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickToBottom.current = true;
    setScrolledUp(false);
  };

  const st = paneStatus(pane);
  const tone = statusTone(st);

  return (
    <div
      onClick={onFocus}
      className={`mosaic-tile glass-well hud-frame hud-frame--${st} flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border ${
        fillHeight ? "h-full min-h-0 flex-1" : ""
      } ${focused ? "hud-focused" : ""}`}
    >
      <header className="hud-bar flex shrink-0 items-center justify-between gap-2 border-b px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {slotNumber && <b className="text-xs text-white/70">{slotNumber}</b>}
          <AgentLogo id={agent.id} logo={agent.logo} online={agent.online} className="h-4 w-4 shrink-0" />
          <strong className="truncate text-xs" title={agent.name + " · " + pane.cwd}>
            {displayName || basenamePath(pane.cwd) || agent.name}
          </strong>
          <small className="max-w-[34%] shrink-0 truncate font-mono text-[11px] text-sky-200">{host ?? "local"}</small>
          {isHerdrPane(pane) && <HerdrBadge />}
          <span className="hidden truncate text-[11px] text-white/65 xl:block">{agent.name} · {pane.cwd}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {scrolledUp && <button type="button" onClick={jumpToBottom} className="glass-chip px-2 text-xs text-sky-200" title="Ir al final">
            ↓ <span className="sr-only">al final</span>
          </button>}
          {showLiveFit && <LiveFitButton active={liveFit.active} disabled={live.state.status === "connecting"} onToggle={liveFit.toggle} compact />}
          <span title={pane.statusRule || statusLabel(st)} className={`rounded-full border px-2 py-0.5 font-mono text-[11px] ${TONE_CLS[tone]}`}>
            <span className="pane-state">{statusLabel(st)}</span>
            <span aria-hidden className="pane-symbol">{statusLabel(st).split(" ")[0]}</span>
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void handleRename();
            }}
            disabled={isHerdrPane(pane)}
            title={isHerdrPane(pane) ? HERDR_UNAVAILABLE_TITLE : "renombrar sesión"}
            aria-label="renombrar sesión"
            className="rounded border border-ink-line px-1.5 py-0.5 font-mono text-xs text-white/60 transition hover:border-accent/50 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-ink-line disabled:hover:text-white/60"
          >
            ✎
          </button>
          {!hideHeaderExpand && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onExpand();
              }}
              title="ampliar a pantalla completa"
              aria-label="ampliar a pantalla completa"
              className="rounded border border-ink-line px-1.5 py-0.5 font-mono text-xs text-white/60 transition hover:border-accent/50 hover:text-accent"
            >
              ⤢
            </button>
          )}
          {!hideRemove && onRemove && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              title="quitar del mosaico"
              aria-label="quitar del mosaico"
              className="rounded border border-ink-line px-1.5 py-0.5 font-mono text-xs text-white/60 transition hover:border-red-400/50 hover:text-red-300"
            >
              ✕
            </button>
          )}
        </div>
      </header>

      {chat.view}
      <div ref={previewRef} data-tui-wheel={tuiWheel ? "1" : undefined} className="relative flex min-h-0 flex-1 flex-col" style={chat.active ? { display: "none" } : renderer === "xterm" ? { fontSize: fontPx, lineHeight: 1 } : undefined}>
        {showLiveFallback && (
          <div role="status" aria-live="polite" className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-400/20 bg-amber-400/10 px-2.5 py-1 font-mono text-[11px] text-amber-200/90">
            <span>en vivo no disponible</span>
            <button
              type="button"
              aria-label="Reintentar terminal en vivo"
              onClick={(e) => { e.stopPropagation(); live.retry(); }}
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
                  key={`${host}|${pane.paneId}|live`}
                  ref={xtermRef}
                  fontSize={liveFit.active ? liveFit.fontPx : fontPx}
                  branches={links.branches}
                  onLinkClick={links.onClick}
                  scrollback={LIVE_SCROLLBACK}
                  onScrolledUp={setScrolledUp}
                  live={{
                    channel: live.channel,
                    interactive: live.state.mode === "interactive",
                    fit: liveFit.active,
                    onFitMetrics: liveFit.onFitMetrics,
                    onMouseInput: live.sendMouseInput,
                    onLiveModes: ({ mouseTracking }) => setTuiWheel(mouseTracking),
                  }}
                />
              ) : (
                <XtermView key={`${host}|${pane.paneId}|snap`} ref={xtermRef} lines={term} fontSize={fontPx}
                  branches={links.branches} onLinkClick={links.onClick} scrollback={500}
                  onScrolledUp={setScrolledUp} altTui={tuiWheel} onWheel={onTuiWheelEvent} />
              )}
            </Suspense>
          </TerminalBoundary>
        ) : <pre
          ref={termRef}
          onScroll={onScroll}
          onClick={links.onClick}
          style={{ fontSize: fontPx, backgroundColor: htmlCanvasBg }}
          className="flex-1 overflow-y-auto overscroll-contain overflow-x-hidden whitespace-pre-wrap break-words px-2.5 py-2 font-mono leading-none text-white/90"
        >
          {term.length > 0 && !(term.length === 1 && term[0] === "")
            ? term.map((line, idx) => <TerminalLine key={idx} line={line} last={idx === term.length - 1} branches={links.branches} />)
            : <span className="opacity-40">cargando terminal…</span>}
        </pre>}
        <PathPreviewCard {...pathPreview} />
      </div>
    </div>
  );
}
