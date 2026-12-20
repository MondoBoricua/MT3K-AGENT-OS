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
export const LIVE_HEADLESS_COLS = 200;
export const LIVE_HEADLESS_ROWS = 120;
export const LIVE_FIT_MOBILE_FONT_PX = 13;
export const LIVE_FIT_NARROW_PX = LIVE_MOBILE_BREAKPOINT_PX;
export const LIVE_FIT_DEBOUNCE_MS = 150;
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

const LIVE_AUTO_FIT_TOKEN_RE = /^[a-f0-9]{32}$/;

/** Valida el formato del token opaco de concesión automática enviado en el evento `open`. */
export function isValidAutoFitToken(token: unknown): token is string {
  return typeof token === "string" && LIVE_AUTO_FIT_TOKEN_RE.test(token);
}

/** Tamaño sin cabeza de Herdr Core (ningún visor interactivo controla la terminal). */
export function isHeadlessTerminalSize(cols: number, rows: number): boolean {
  return cols === LIVE_HEADLESS_COLS && rows === LIVE_HEADLESS_ROWS;
}

export type AutoFitDecisionInput = {
  cols: number;
  rows: number;
  headless?: boolean | null;
  autoFitToken?: string | null;
  mode: LiveMode;
  fit: boolean;
  observeReason?: string | null;
  canType: boolean;
  userOptedOut: boolean;
};

/**
 * Decide si «Ajustar a esta pantalla» debe activarse automáticamente con el evento `open` actual:
 * solo cuando el visor puede escribir, el usuario no lo apagó para esa terminal,
 * el stream abrió en modo interactivo sin `fit` ni coordinación `fit_active`/`fit_restoring`,
 * el servidor emitió un `autoFitToken` válido (servidor viejo sin token → no auto-ajustar)
 * y la terminal está en tamaño sin cabeza (`headless: true`).
 */
export function shouldAutoFit(input: AutoFitDecisionInput): boolean {
  if (!input.canType || input.userOptedOut) return false;
  if (input.mode !== "interactive" || input.fit) return false;
  if (input.observeReason === "fit_active" || input.observeReason === "fit_restoring") return false;
  if (!isValidAutoFitToken(input.autoFitToken)) return false;
  if (typeof input.headless === "boolean") return input.headless;
  return isHeadlessTerminalSize(input.cols, input.rows);
}

/** Pantalla angosta: mismo corte sm (640 px) que los controles compactos del panel. */
export function isNarrowViewport(viewportWidthPx: number): boolean {
  return Number.isFinite(viewportWidthPx) && viewportWidthPx > 0 && viewportWidthPx < LIVE_FIT_NARROW_PX;
}

export type NarrowAutoFitDecisionInput = {
  narrowViewport: boolean;
  mode: LiveMode;
  fit: boolean;
  observeReason?: string | null;
  canType: boolean;
  userOptedOut: boolean;
};

/**
 * En móvil, activa «Ajustar a esta pantalla» por la ruta manual (sin token) cuando el `open`
 * es interactivo sin `fit` y el auto-ajuste por token no aplica.
 */
export function shouldAutoFitOnNarrowViewport(input: NarrowAutoFitDecisionInput): boolean {
  if (!input.narrowViewport) return false;
  if (!input.canType || input.userOptedOut) return false;
  if (input.mode !== "interactive" || input.fit) return false;
  if (input.observeReason === "fit_active" || input.observeReason === "fit_restoring") return false;
  return true;
}

const AUTO_FIT_OPT_OUT_MAX = 512;

export type AutoFitOptOutStore = {
  isOptedOut: (terminalKey: string | null | undefined) => boolean;
  optOut: (terminalKey: string | null | undefined) => void;
  clearOptOut: (terminalKey: string | null | undefined) => void;
  reset: () => void;
};

/**
 * Recuerda en memoria (nunca en localStorage) las terminales para las que el usuario
 * apagó el ajuste manualmente durante esta sesión de página.
 */
export function createAutoFitOptOutStore(): AutoFitOptOutStore {
  const optedOut = new Set<string>();
  return {
    isOptedOut(terminalKey) {
      return Boolean(terminalKey && optedOut.has(terminalKey));
    },
    optOut(terminalKey) {
      if (!terminalKey) return;
      if (optedOut.has(terminalKey)) return;
      if (optedOut.size >= AUTO_FIT_OPT_OUT_MAX) {
        const oldest = optedOut.values().next().value;
        if (oldest !== undefined) optedOut.delete(oldest);
      }
      optedOut.add(terminalKey);
    },
    clearOptOut(terminalKey) {
      if (terminalKey) optedOut.delete(terminalKey);
    },
    reset() {
      optedOut.clear();
    },
  };
}

/** Estado de opt-out en memoria para toda la página (hoja, Espacios y mosaico). */
export const pageAutoFitOptOut = createAutoFitOptOutStore();

export type LiveFitSessionState = {
  key: string;
  active: boolean;
  autoFitToken: string | null;
  blockedKey: string | null;
};

export type LiveFitContext = {
  resetKey: string;
  terminalKey: string | null;
  liveEligible: boolean;
  canType: boolean;
  /** Ancho de viewport < 640 px; lo provee el hook/componente, no se lee `window` aquí. */
  narrowViewport: boolean;
};

export type LiveFitOpenSignal = {
  cols: number;
  rows: number;
  headless?: boolean | null;
  autoFitToken?: string | null;
  mode: LiveMode;
  fit: boolean;
  observeReason?: string | null;
  requestedFit: boolean;
};

export function initialLiveFitSession(resetKey: string): LiveFitSessionState {
  return { key: resetKey, active: false, autoFitToken: null, blockedKey: null };
}

/** Única fuente de verdad de si «Ajustar a esta pantalla» está activo para el contexto actual. */
export function isLiveFitSessionActive(
  state: LiveFitSessionState,
  ctx: Pick<LiveFitContext, "resetKey" | "liveEligible" | "canType">,
): boolean {
  return ctx.liveEligible && ctx.canType && state.key === ctx.resetKey && state.active;
}

/** Alinea la sesión cuando cambia `resetKey` o cuando el visor pierde elegibilidad o `canType`. */
export function reconcileLiveFitSession(
  state: LiveFitSessionState,
  ctx: Pick<LiveFitContext, "resetKey" | "liveEligible" | "canType">,
): LiveFitSessionState {
  if (state.key !== ctx.resetKey) {
    return { key: ctx.resetKey, active: false, autoFitToken: null, blockedKey: null };
  }
  if (!ctx.liveEligible || !ctx.canType) {
    if (!state.active && state.autoFitToken === null) return state;
    return { ...state, active: false, autoFitToken: null };
  }
  return state;
}

export function toggleLiveFitSession(
  state: LiveFitSessionState,
  ctx: LiveFitContext,
  optOutStore: AutoFitOptOutStore,
): LiveFitSessionState {
  const aligned = reconcileLiveFitSession(state, ctx);
  if (!ctx.liveEligible || !ctx.canType) return aligned;
  const nextActive = !isLiveFitSessionActive(aligned, ctx);
  if (nextActive) {
    optOutStore.clearOptOut(ctx.terminalKey);
    // Encendido manual: nunca envía `auto=<token>`.
    return { key: ctx.resetKey, active: true, autoFitToken: null, blockedKey: null };
  }
  optOutStore.optOut(ctx.terminalKey);
  return { ...aligned, key: ctx.resetKey, active: false, autoFitToken: null };
}

export function rejectLiveFitSession(
  state: LiveFitSessionState,
  ctx: Pick<LiveFitContext, "resetKey" | "liveEligible" | "canType">,
): LiveFitSessionState {
  const aligned = reconcileLiveFitSession(state, ctx);
  // Apaga sin marcar opt-out y bloquea reintentos automáticos en este `resetKey`.
  return { ...aligned, key: ctx.resetKey, active: false, autoFitToken: null, blockedKey: ctx.resetKey };
}

/**
 * Aplica el evento `open` de la conexión actual sobre una única fuente de verdad.
 * Siempre reconcilia primero contra `ctx`, de modo que un cambio de sesión (`resetKey`)
 * o de elegibilidad nunca deja estado obsoleto que bloquee el auto-ajuste del siguiente terminal.
 */
export function applyLiveFitStreamOpen(
  state: LiveFitSessionState,
  ctx: LiveFitContext,
  ev: LiveFitOpenSignal,
  optOutStore: AutoFitOptOutStore,
): LiveFitSessionState {
  const aligned = reconcileLiveFitSession(state, ctx);
  if (
    !ctx.liveEligible ||
    isLiveFitSessionActive(aligned, ctx) ||
    ev.requestedFit ||
    aligned.blockedKey === ctx.resetKey
  ) {
    return aligned;
  }
  const userOptedOut = optOutStore.isOptedOut(ctx.terminalKey);
  if (
    shouldAutoFit({
      cols: ev.cols,
      rows: ev.rows,
      headless: ev.headless,
      autoFitToken: ev.autoFitToken,
      mode: ev.mode,
      fit: ev.fit,
      observeReason: ev.observeReason,
      canType: ctx.canType,
      userOptedOut,
    })
  ) {
    return { ...aligned, key: ctx.resetKey, active: true, autoFitToken: ev.autoFitToken ?? null };
  }
  if (
    shouldAutoFitOnNarrowViewport({
      narrowViewport: ctx.narrowViewport,
      mode: ev.mode,
      fit: ev.fit,
      observeReason: ev.observeReason,
      canType: ctx.canType,
      userOptedOut,
    })
  ) {
    // Igual que el botón manual, pero sin borrar opt-out ni reutilizar token del servidor.
    return { ...aligned, key: ctx.resetKey, active: true, autoFitToken: null };
  }
  return aligned;
}

/** Construye la ruta de GET /api/pane-live (añade fit=1 y opcionalmente auto=<token> solo en modo interactive). */
export function buildPaneLivePath(opts: {
  paneId: string;
  mode: LiveMode;
  images?: boolean;
  fit?: boolean;
  autoFitToken?: string | null;
  token?: string;
}): string {
  const imagesQ = opts.images ? "&images=1" : "";
  const fitQ = opts.mode === "interactive" && opts.fit === true ? "&fit=1" : "";
  const autoQ =
    fitQ && isValidAutoFitToken(opts.autoFitToken) ? `&auto=${encodeURIComponent(opts.autoFitToken)}` : "";
  const tokenQ = opts.token ? `&t=${encodeURIComponent(opts.token)}` : "";
  return `/api/pane-live?id=${encodeURIComponent(opts.paneId)}&mode=${encodeURIComponent(opts.mode)}${imagesQ}${fitQ}${autoQ}${tokenQ}`;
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
