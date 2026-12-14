/**
 * Lógica pura del modo «Ajustar a esta pantalla» en terminales Herdr Core en vivo:
 * - límites de rejilla (alineados con el servidor: cols 20–300, rows 8–200)
 * - elección de tamaño de letra legible sin escalado (13 px en pantalla angosta; la del panel en escritorio)
 * - cálculo y clamp de cols×rows a partir del hueco disponible y las métricas de celda
 * - debounce con coalescencia (el último gana) y supresión de envíos redundantes
 * - visibilidad del control en cabecera
 */
import {
  LIVE_DEFAULT_CHAR_RATIO,
  LIVE_DEFAULT_LINE_RATIO,
  LIVE_MOBILE_BREAKPOINT_PX,
  type LiveMode,
  type LiveStatus,
} from "./pane-live.ts";

export const LIVE_FIT_MIN_COLS = 20;
export const LIVE_FIT_MAX_COLS = 300;
export const LIVE_FIT_MIN_ROWS = 8;
export const LIVE_FIT_MAX_ROWS = 200;
export const LIVE_FIT_MOBILE_FONT_PX = 13;
export const LIVE_FIT_NARROW_PX = LIVE_MOBILE_BREAKPOINT_PX;
export const LIVE_FIT_DEBOUNCE_MS = 180;
export const LIVE_FIT_METRICS_FALLBACK_MS = 250;
export const LIVE_FIT_CHAR_RATIO = LIVE_DEFAULT_CHAR_RATIO;
export const LIVE_FIT_LINE_RATIO = LIVE_DEFAULT_LINE_RATIO;

export type LiveFitSize = {
  cols: number;
  rows: number;
};

export type LiveFitGridInput = {
  availW: number;
  availH: number;
  fontPx: number;
  charRatio?: number;
  lineRatio?: number;
};

export type LiveFitMetrics = {
  charRatio: number;
  lineRatio: number;
  fontPx?: number;
};

export function clampLiveFitSize(cols: number, rows: number): LiveFitSize {
  const safeCols = Number.isFinite(cols) ? Math.floor(cols) : LIVE_FIT_MIN_COLS;
  const safeRows = Number.isFinite(rows) ? Math.floor(rows) : LIVE_FIT_MIN_ROWS;
  return {
    cols: Math.max(LIVE_FIT_MIN_COLS, Math.min(LIVE_FIT_MAX_COLS, safeCols)),
    rows: Math.max(LIVE_FIT_MIN_ROWS, Math.min(LIVE_FIT_MAX_ROWS, safeRows)),
  };
}

/**
 * Letra legible con «Ajustar a esta pantalla» activo:
 * constante en pantalla angosta (13 px) y la normal del panel en escritorio.
 */
export function liveFitFontSize(viewportWidthPx: number, panelFontPx: number): number {
  if (Number.isFinite(viewportWidthPx) && viewportWidthPx > 0 && viewportWidthPx < LIVE_FIT_NARROW_PX) {
    return LIVE_FIT_MOBILE_FONT_PX;
  }
  return Number.isFinite(panelFontPx) && panelFontPx >= 8 ? panelFontPx : LIVE_FIT_MOBILE_FONT_PX;
}

/** Calcula cols×rows enteros que caben en (availW, availH) sin escalar la letra. */
export function computeLiveFitGrid(input: LiveFitGridInput): LiveFitSize | null {
  if (!(input.availW > 0) || !(input.availH > 0) || !(input.fontPx > 0)) {
    return null;
  }
  const charRatio = input.charRatio && input.charRatio > 0 ? input.charRatio : LIVE_FIT_CHAR_RATIO;
  const lineRatio = input.lineRatio && input.lineRatio > 0 ? input.lineRatio : LIVE_FIT_LINE_RATIO;
  const cols = Math.floor(input.availW / (input.fontPx * charRatio));
  const rows = Math.floor(input.availH / (input.fontPx * lineRatio));
  return clampLiveFitSize(cols, rows);
}

export function sameLiveFitSize(a: LiveFitSize | null | undefined, b: LiveFitSize | null | undefined): boolean {
  if (!a || !b) return false;
  return a.cols === b.cols && a.rows === b.rows;
}

/**
 * El botón «Ajustar a esta pantalla» solo aparece en terminales hc: en vivo
 * cuando el dispositivo puede escribir (canType) y el stream no está degradado por falta de permiso.
 */
export function canShowLiveFitControl(opts: {
  liveEligible: boolean;
  liveActive: boolean;
  liveStatus: LiveStatus;
  liveMode: LiveMode;
  observeReason?: string | null;
  canType: boolean;
  fitActive: boolean;
}): boolean {
  if (!opts.liveEligible || !opts.canType) return false;
  if (opts.liveStatus === "fallback" || opts.liveStatus === "ended") return false;
  const coordinatedObserve =
    opts.liveMode === "observe" &&
    (opts.observeReason === "fit_active" || opts.observeReason === "fit_restoring");
  if (opts.liveMode !== "interactive" && !coordinatedObserve) return false;
  return opts.liveActive || opts.fitActive;
}

/** Códigos HTTP de /api/pane-live-resize ante los que el cliente apaga fit sin reintentar. */
export function shouldDisableFitOnResizeStatus(status: number | null | undefined): boolean {
  return status === 403 || status === 404 || status === 409;
}

/**
 * Decide si el evento `open` de una conexión recién abierta rechaza `fit`.
 * Solo se evalúa sobre el `open` de una conexión iniciada con `requestedFit: true`,
 * nunca sobre el estado `open` previo de una conexión anterior sin `fit`.
 */
export function shouldDisableFitOnOpen(opts: {
  requestedFit: boolean;
  openedFit: boolean;
  openedMode: LiveMode;
}): boolean {
  return opts.requestedFit && (!opts.openedFit || opts.openedMode !== "interactive");
}

/** Construye la ruta de GET /api/pane-live (añade fit=1 solo en modo interactive). */
export function buildPaneLivePath(opts: {
  paneId: string;
  mode: LiveMode;
  images?: boolean;
  fit?: boolean;
  token?: string;
}): string {
  const imagesQ = opts.images ? "&images=1" : "";
  const fitQ = opts.mode === "interactive" && opts.fit === true ? "&fit=1" : "";
  const tokenQ = opts.token ? `&t=${encodeURIComponent(opts.token)}` : "";
  return `/api/pane-live?id=${encodeURIComponent(opts.paneId)}&mode=${encodeURIComponent(opts.mode)}${imagesQ}${fitQ}${tokenQ}`;
}

export type DebouncedLiveResize = {
  schedule: (size: LiveFitSize) => void;
  setLastSent: (size: LiveFitSize | null) => void;
  cancel: () => void;
  flush: () => void;
};

/**
 * Debouncer para POST /api/pane-live-resize: coalesciona ráfagas (rotación, teclado)
 * y omite el envío si el tamaño final coincide con el último ya enviado o abierto.
 */
export function createDebouncedLiveResize(
  onSend: (size: LiveFitSize) => void,
  opts?: {
    delayMs?: number;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  },
): DebouncedLiveResize {
  const delayMs = opts?.delayMs ?? LIVE_FIT_DEBOUNCE_MS;
  const setTimer = opts?.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts?.clearTimer ?? ((id) => clearTimeout(id));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: LiveFitSize | null = null;
  let lastSent: LiveFitSize | null = null;

  const commit = () => {
    timer = null;
    const next = pending;
    pending = null;
    if (!next || sameLiveFitSize(next, lastSent)) return;
    lastSent = next;
    onSend(next);
  };

  return {
    schedule(size: LiveFitSize) {
      const clamped = clampLiveFitSize(size.cols, size.rows);
      if (sameLiveFitSize(clamped, lastSent)) {
        pending = null;
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        return;
      }
      pending = clamped;
      if (timer !== null) clearTimer(timer);
      if (delayMs <= 0) {
        commit();
        return;
      }
      timer = setTimer(commit, delayMs);
    },
    setLastSent(size: LiveFitSize | null) {
      lastSent = size ? clampLiveFitSize(size.cols, size.rows) : null;
      if (pending && sameLiveFitSize(pending, lastSent)) {
        pending = null;
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
      }
    },
    cancel() {
      pending = null;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
    flush() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      commit();
    },
  };
}
