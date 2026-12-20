import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  LIVE_FIT_CHAR_RATIO,
  LIVE_FIT_DEBOUNCE_MS,
  LIVE_FIT_LINE_RATIO,
  LIVE_FIT_METRICS_FALLBACK_MS,
  applyLiveFitStreamOpen,
  canShowLiveFitControl,
  computeLiveFitGrid,
  createDebouncedLiveResize,
  initialLiveFitSession,
  isLiveFitSessionActive,
  isNarrowViewport,
  liveFitFontSize,
  pageAutoFitOptOut,
  reconcileLiveFitSession,
  rejectLiveFitSession,
  toggleLiveFitSession,
  type DebouncedLiveResize,
  type LiveFitContext,
  type LiveFitMetrics,
  type LiveFitSessionState,
  type LiveFitSize,
} from "./live-fit";
import type { LiveState } from "./pane-live";
import type { LiveOpenEvent } from "./use-pane-live";

function measureLiveBox(container: HTMLElement | null): { availW: number; availH: number; viewportW: number } | null {
  if (!container) return null;
  const liveWrap = container.querySelector<HTMLElement>('[data-live="1"]');
  const target = liveWrap ?? container;
  const cs = getComputedStyle(target);
  const winW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : target.clientWidth;
  const viewportW = Math.min(winW, target.clientWidth);
  const padL = parseFloat(cs.paddingLeft) || (liveWrap ? 0 : 12);
  const padR = parseFloat(cs.paddingRight) || (liveWrap ? 0 : 12);
  const padT = parseFloat(cs.paddingTop) || (liveWrap ? 0 : 8);
  const padB = parseFloat(cs.paddingBottom) || (liveWrap || isNarrowViewport(viewportW) ? 0 : 8);
  const availW = Math.max(0, target.clientWidth - padL - padR);
  const availH = Math.max(0, target.clientHeight - padT - padB);
  if (availW <= 0 || availH <= 0) return null;
  return { availW, availH, viewportW };
}

export type LiveFitController = {
  active: boolean;
  autoFitToken: string | null;
  fontPx: number;
  containerRef: RefObject<HTMLElement | null>;
  metricsVersion: number;
  hasMeasuredMetrics: boolean;
  toggle: () => void;
  disable: () => void;
  handleStreamOpen: (ev: LiveOpenEvent) => void;
  measureGrid: () => LiveFitSize | null;
  onFitMetrics: (metrics: LiveFitMetrics) => void;
};

/**
 * Estado local en memoria (nunca en localStorage) del modo «Ajustar a esta pantalla».
 * Se activa automáticamente al recibir `open` en una terminal Herdr sin cabeza si nadie más
 * la controla y el usuario no lo apagó para esa terminal durante esta sesión de página.
 */
export function useLiveFit(opts: {
  containerRef: RefObject<HTMLElement | null>;
  resetKey: string;
  terminalKey?: string | null;
  panelFontPx: number;
  liveEligible: boolean;
  canType: boolean;
  /** Viewport angosto (<640 px); en sheet móvil se pasa explícito; por defecto false (mosaico/escritorio). */
  narrowViewport?: boolean;
}): LiveFitController {
  const { containerRef, resetKey, terminalKey, panelFontPx, liveEligible, canType, narrowViewport = false } = opts;
  const ctx: LiveFitContext = {
    resetKey,
    terminalKey: terminalKey ?? resetKey,
    liveEligible,
    canType,
    narrowViewport,
  };
  const [rawSession, setRawSession] = useState<LiveFitSessionState>(() => initialLiveFitSession(resetKey));
  const session = reconcileLiveFitSession(rawSession, ctx);
  const active = isLiveFitSessionActive(session, ctx);
  const [viewportW, setViewportW] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1024));
  const [metricsVersion, setMetricsVersion] = useState(0);
  const [hasMeasuredMetrics, setHasMeasuredMetrics] = useState(false);
  const metricsRef = useRef<{ charRatio: number; lineRatio: number; fontPx: number | null }>({
    charRatio: LIVE_FIT_CHAR_RATIO,
    lineRatio: LIVE_FIT_LINE_RATIO,
    fontPx: null,
  });
  const panelFontRef = useRef(panelFontPx);
  panelFontRef.current = panelFontPx;
  const ctxRef = useRef<LiveFitContext>(ctx);
  ctxRef.current = ctx;
  const sessionRef = useRef<LiveFitSessionState>(session);
  sessionRef.current = session;

  useEffect(() => {
    setRawSession((prev) => {
      const next = reconcileLiveFitSession(prev, ctxRef.current);
      sessionRef.current = next;
      return next === prev ? prev : next;
    });
  }, [resetKey, liveEligible, canType, narrowViewport]);

  const measureGrid = useCallback((): LiveFitSize | null => {
    const box = measureLiveBox(containerRef.current);
    if (!box) return null;
    setViewportW((prev) => (prev === box.viewportW ? prev : box.viewportW));
    const fontPx = liveFitFontSize(box.viewportW, panelFontRef.current);
    return computeLiveFitGrid({
      availW: box.availW,
      availH: box.availH,
      fontPx,
      charRatio: metricsRef.current.charRatio,
      lineRatio: metricsRef.current.lineRatio,
    });
  }, [containerRef]);

  const onFitMetrics = useCallback((metrics: LiveFitMetrics) => {
    const prev = metricsRef.current;
    const nextFont = metrics.fontPx ?? prev.fontPx;
    const changed =
      Math.abs(prev.charRatio - metrics.charRatio) >= 0.005 ||
      Math.abs(prev.lineRatio - metrics.lineRatio) >= 0.005 ||
      prev.fontPx !== nextFont;
    metricsRef.current = {
      charRatio: metrics.charRatio,
      lineRatio: metrics.lineRatio,
      fontPx: nextFont,
    };
    setHasMeasuredMetrics(true);
    if (changed) {
      setMetricsVersion((v) => v + 1);
    }
  }, []);

  const toggle = useCallback(() => {
    const next = toggleLiveFitSession(sessionRef.current, ctxRef.current, pageAutoFitOptOut);
    if (next.active) {
      const box = measureLiveBox(containerRef.current);
      if (box) setViewportW(box.viewportW);
    }
    sessionRef.current = next;
    setRawSession(next);
  }, [containerRef]);

  const disable = useCallback(() => {
    const next = rejectLiveFitSession(sessionRef.current, ctxRef.current);
    sessionRef.current = next;
    setRawSession(next);
  }, []);

  const handleStreamOpen = useCallback(
    (ev: LiveOpenEvent) => {
      const prev = sessionRef.current;
      const next = applyLiveFitStreamOpen(prev, ctxRef.current, ev, pageAutoFitOptOut);
      if (next === prev) return;
      if (next.active) {
        const box = measureLiveBox(containerRef.current);
        if (box) setViewportW(box.viewportW);
      }
      sessionRef.current = next;
      setRawSession(next);
    },
    [containerRef],
  );

  const fontPx = liveFitFontSize(viewportW, panelFontPx);

  return {
    active,
    autoFitToken: active ? session.autoFitToken : null,
    fontPx,
    containerRef,
    metricsVersion,
    hasMeasuredMetrics,
    toggle,
    disable,
    handleStreamOpen,
    measureGrid,
    onFitMetrics,
  };
}

/**
 * Sincroniza el tamaño del contenedor con POST /api/pane-live-resize mientras
 * «Ajustar a esta pantalla» está activo: envía el primer resize tras recibir `open`
 * y tener las métricas reales de la celda (sin usar ratios por defecto salvo timeout
 * de seguridad), y aplica debounce en cambios posteriores de contenedor/viewport.
 */
export function useLiveFitSync(
  fit: LiveFitController,
  opts: {
    liveEligible: boolean;
    liveActive: boolean;
    liveState: LiveState;
    canType: boolean;
    sendResize: (cols: number, rows: number) => void;
  },
): boolean {
  const { liveEligible, liveActive, liveState, canType, sendResize } = opts;
  const sendRef = useRef(sendResize);
  sendRef.current = sendResize;
  const liveSizeRef = useRef<LiveFitSize>({ cols: liveState.cols, rows: liveState.rows });
  liveSizeRef.current = { cols: liveState.cols, rows: liveState.rows };
  const debouncerRef = useRef<DebouncedLiveResize | null>(null);
  const initialSentSidRef = useRef<string | null>(null);

  useEffect(() => {
    if (!fit.active || liveState.status !== "open" || !liveState.sid || !liveState.fit || liveState.mode !== "interactive") {
      debouncerRef.current?.cancel();
      debouncerRef.current = null;
      if (!fit.active) initialSentSidRef.current = null;
      return;
    }

    const currentSid = liveState.sid;
    const debouncer = createDebouncedLiveResize(
      (size) => {
        sendRef.current(size.cols, size.rows);
      },
      { delayMs: LIVE_FIT_DEBOUNCE_MS },
    );
    // Para el primer resize de este sid no precargamos el tamaño original del terminal como enviado:
    // así siempre se manda el primer POST /api/pane-live-resize aunque coincida o difiera.
    if (initialSentSidRef.current === currentSid) {
      debouncer.setLastSent(liveSizeRef.current);
    }
    debouncerRef.current = debouncer;

    const sendInitialNow = () => {
      const next = fit.measureGrid();
      if (!next) return;
      initialSentSidRef.current = currentSid;
      debouncer.schedule(next);
      debouncer.flush();
    };

    const scheduleMeasure = () => {
      if (initialSentSidRef.current !== currentSid) {
        if (fit.hasMeasuredMetrics) sendInitialNow();
        return;
      }
      const next = fit.measureGrid();
      if (next) debouncer.schedule(next);
    };

    const el = fit.containerRef.current;
    const ro = el ? new ResizeObserver(scheduleMeasure) : null;
    if (el && ro) {
      ro.observe(el);
      const terminal = el.querySelector<HTMLElement>('[data-live="1"]');
      if (terminal) ro.observe(terminal);
    }

    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    vv?.addEventListener("resize", scheduleMeasure);
    window.addEventListener("resize", scheduleMeasure);

    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    if (initialSentSidRef.current !== currentSid) {
      if (fit.hasMeasuredMetrics) {
        sendInitialNow();
      } else {
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          if (initialSentSidRef.current !== currentSid) sendInitialNow();
        }, LIVE_FIT_METRICS_FALLBACK_MS);
      }
    } else {
      scheduleMeasure();
    }

    return () => {
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      ro?.disconnect();
      vv?.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("resize", scheduleMeasure);
      debouncer.cancel();
      if (debouncerRef.current === debouncer) debouncerRef.current = null;
    };
  }, [
    fit.active,
    liveActive,
    fit.containerRef,
    fit.fontPx,
    fit.measureGrid,
    fit.metricsVersion,
    fit.hasMeasuredMetrics,
    liveState.status,
    liveState.sid,
    liveState.fit,
    liveState.mode,
  ]);

  // Mantiene lastSent sincronizado con cambios de tamaño confirmados por el servidor tras el envío inicial.
  useEffect(() => {
    if (
      fit.active &&
      liveState.status === "open" &&
      liveState.sid &&
      initialSentSidRef.current === liveState.sid &&
      debouncerRef.current
    ) {
      debouncerRef.current.setLastSent({ cols: liveState.cols, rows: liveState.rows });
    }
  }, [fit.active, liveState.status, liveState.sid, liveState.cols, liveState.rows]);

  return canShowLiveFitControl({
    liveEligible,
    liveActive,
    liveStatus: liveState.status,
    liveMode: liveState.mode,
    observeReason: liveState.observeReason,
    canType,
    fitActive: fit.active,
  });
}
