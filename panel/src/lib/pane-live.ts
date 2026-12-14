/**
 * Lógica pura del visor en vivo de Herdr Core (terminal.attach vía SSE):
 * - elegibilidad (local hc:, ajuste del usuario, capacidad del servidor, renderer xterm)
 * - decodificación/codificación base64 de chunks crudos
 * - filtro estricto de reportes de ratón SGR/X10 (idéntico al servidor; sin URXVT ni teclado)
 * - máquina de estados de la conexión, predicados UI (`isLiveViewActive` / `shouldShowLiveFallback`)
 * - parser SSE incremental con eventos con nombre
 * - cola acotada de bytes + resize (con coalescencia de resizes antes de montar)
 */
import { KITTY_PLACEHOLDER_BLANK, createKittyPlaceholderFilter } from "./kitty-placeholder.ts";
import type { KittyImageEvent } from "./kitty-images.ts";

export const LIVE_SCROLLBACK = 5000;
export const LIVE_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
export const LIVE_DEFAULT_COLS = 80;
export const LIVE_DEFAULT_ROWS = 24;
export const LIVE_MIN_FONT_DESKTOP = 8;
export const LIVE_MIN_FONT_MOBILE = 7;
export const LIVE_MOBILE_BREAKPOINT_PX = 640;
export const LIVE_DEFAULT_CHAR_RATIO = 0.62;
export const LIVE_DEFAULT_LINE_RATIO = 1.22;

export function liveMinFontPx(viewportWidthPx: number): number {
  return Number.isFinite(viewportWidthPx) && viewportWidthPx > 0 && viewportWidthPx < LIVE_MOBILE_BREAKPOINT_PX
    ? LIVE_MIN_FONT_MOBILE
    : LIVE_MIN_FONT_DESKTOP;
}

export type LiveFontFitInput = {
  availW: number;
  availH: number;
  cols: number;
  rows: number;
  maxFontPx: number;
  minFontPx: number;
  charRatio?: number;
  lineRatio?: number;
};

/**
 * Calcula el tamaño de letra (pasos de 0.5 px) para que toda la rejilla cols×rows
 * quepa en (availW, availH) sin recortar la última fila ni desbordar a lo ancho.
 * `maxFontPx` (A−/A+) actúa como tope superior; `minFontPx` como piso legible.
 */
export function computeLiveFontSize(input: LiveFontFitInput): number {
  const minPx = Number.isFinite(input.minFontPx) && input.minFontPx > 0 ? input.minFontPx : LIVE_MIN_FONT_DESKTOP;
  const maxPx = Number.isFinite(input.maxFontPx) && input.maxFontPx > 0 ? Math.max(minPx, input.maxFontPx) : Math.max(minPx, 13);
  if (!(input.availW > 0) || !(input.availH > 0) || !(input.cols > 0) || !(input.rows > 0)) {
    return maxPx;
  }
  const charRatio = input.charRatio && input.charRatio > 0 ? input.charRatio : LIVE_DEFAULT_CHAR_RATIO;
  const lineRatio = input.lineRatio && input.lineRatio > 0 ? input.lineRatio : LIVE_DEFAULT_LINE_RATIO;
  const byW = input.availW / (input.cols * charRatio);
  const byH = input.availH / (input.rows * lineRatio);
  const raw = Math.min(maxPx, byW, byH);
  const stepped = Math.floor(raw * 2) / 2;
  return Math.max(minPx, Math.min(maxPx, stepped));
}

export type ObserveWheelInput = {
  interactive: boolean;
  mouseTracking: boolean;
  baseY: number;
  viewportY: number;
  deltaY: number;
  wrapCanScrollVertically: boolean;
};

/**
 * En modo observe con mouse tracking activo, decide si la rueda debe mover el scrollback de xterm
 * (incluyendo pantalla alternativa con baseY=0 cuando el contenedor no desborda, evitando fugas y sin POST)
 * o dejar que el contenedor con desbordamiento vertical haga scroll sin enviar reportes de ratón.
 */
export function observeWheelAction(input: ObserveWheelInput): "passthrough" | "xterm-scroll" | "wrap-scroll" {
  if (input.interactive || !input.mouseTracking || input.deltaY === 0) return "passthrough";
  if (input.baseY > 0) {
    const canScrollXterm =
      (input.deltaY < 0 && input.viewportY > 0) ||
      (input.deltaY > 0 && input.viewportY < input.baseY);
    if (canScrollXterm || !input.wrapCanScrollVertically) return "xterm-scroll";
    return "wrap-scroll";
  }
  return input.wrapCanScrollVertically ? "wrap-scroll" : "xterm-scroll";
}

export type ObserveLiveTouchMoveInput = {
  deltaX: number;
  deltaY: number;
  baseY: number;
  viewportY: number;
  /** True cuando el wrapper en vivo desborda en vertical (rejilla más alta que el hueco). */
  wrapCanScrollVertically: boolean;
  /** True cuando la rejilla escalada es más ancha que el contenedor. */
  wrapCanScrollHorizontally: boolean;
};

export type ObserveLiveTouchMoveResult = "ignore" | "xterm-scroll" | "wrap-horizontal" | "wrap-vertical";

const TOUCH_AXIS_DOMINANCE = 1.25;

/**
 * En móvil, el primer movimiento decide si el gesto mueve el scrollback de xterm
 * (prioridad cuando hay historial) o desplaza el wrapper (pan horizontal de rejilla ancha,
 * o vertical solo en el borde del scrollback cuando el wrapper aún puede rodar).
 */
export function observeLiveTouchMove(input: ObserveLiveTouchMoveInput): ObserveLiveTouchMoveResult {
  const ax = Math.abs(input.deltaX);
  const ay = Math.abs(input.deltaY);
  if (ax < 2 && ay < 2) return "ignore";
  if (ax > ay * TOUCH_AXIS_DOMINANCE && input.wrapCanScrollHorizontally) return "wrap-horizontal";
  if (ay < 2) return "ignore";
  const wheelLike = observeWheelAction({
    interactive: false,
    mouseTracking: true,
    baseY: input.baseY,
    viewportY: input.viewportY,
    deltaY: input.deltaY,
    wrapCanScrollVertically: input.wrapCanScrollVertically,
  });
  if (wheelLike === "xterm-scroll") return "xterm-scroll";
  if (wheelLike === "wrap-scroll" && input.wrapCanScrollVertically) return "wrap-vertical";
  if (input.baseY > 0) return "xterm-scroll";
  return input.wrapCanScrollVertically ? "wrap-vertical" : "ignore";
}

/** Convierte píxeles verticales del dedo en líneas de scrollback (signo = mismo que deltaPx). */
export function touchPixelsToScrollLines(deltaPx: number, rowHeightPx: number): number {
  if (!Number.isFinite(deltaPx) || deltaPx === 0) return 0;
  const rh = Number.isFinite(rowHeightPx) && rowHeightPx > 0 ? rowHeightPx : 16;
  const raw = deltaPx / rh;
  if (Math.abs(raw) < 0.15) return 0;
  return Math.round(raw);
}

const HC_LOCAL_ID_RE = /^hc:t[0-9]{1,6}[a-z]?$/;

export function isLocalHcPaneId(paneId?: string | null, host?: string | null): boolean {
  return !host && typeof paneId === "string" && HC_LOCAL_ID_RE.test(paneId);
}

export function shouldUseHerdrLive(opts: {
  paneId?: string | null;
  host?: string | null;
  allowLive: boolean;
  serverLive: boolean;
  userEnabled: boolean;
  renderer: "html" | "xterm";
  fallback: boolean;
}): boolean {
  return (
    opts.allowLive &&
    opts.serverLive &&
    opts.userEnabled &&
    opts.renderer === "xterm" &&
    !opts.fallback &&
    isLocalHcPaneId(opts.paneId, opts.host)
  );
}

/** Decodifica base64 de un evento SSE `data` a bytes crudos para `term.write(Uint8Array)`. */
export function decodeBase64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Codifica bytes Latin-1 (salida de xterm onData/onBinary) a base64 para POST /api/pane-live-input. */
export function encodeLatin1ToBase64(text: string): string {
  if (!text) return "";
  let bin = "";
  for (let i = 0; i < text.length; i++) {
    bin += String.fromCharCode(text.charCodeAt(i) & 0xff);
  }
  return btoa(bin);
}

/**
 * True únicamente si el payload de xterm consiste exclusivamente en uno o más reportes de ratón
 * SGR (`ESC [ < Pb ; Px ; Py (M|m)`) o X10 (`ESC [ M` + 3 bytes 0x20..0xff).
 * Coincide exactamente con la validación del servidor (sin URXVT ni teclado).
 */
export function isTerminalMouseReport(data: string): boolean {
  if (typeof data !== "string" || data.length === 0) return false;
  let i = 0;
  while (i < data.length) {
    if (i + 3 >= data.length || data.charCodeAt(i) !== 0x1b || data.charCodeAt(i + 1) !== 0x5b) {
      return false;
    }
    const tag = data.charCodeAt(i + 2);
    if (tag === 0x4d) {
      // X10: ESC [ M + 3 bytes en rango 0x20..0xff
      if (i + 6 > data.length) return false;
      for (let k = 3; k < 6; k++) {
        const c = data.charCodeAt(i + k);
        if (c < 0x20 || c > 0xff) return false;
      }
      i += 6;
      continue;
    }
    if (tag === 0x3c) {
      // SGR: ESC [ < Pb ; Px ; Py (M|m)
      i += 3;
      const nums: number[] = [];
      for (let part = 0; part < 3; part++) {
        let val = 0;
        let digits = 0;
        while (i < data.length) {
          const ch = data.charCodeAt(i);
          if (ch < 0x30 || ch > 0x39) break;
          val = val * 10 + (ch - 0x30);
          digits += 1;
          i += 1;
          if (digits > 4) return false;
        }
        if (digits === 0) return false;
        nums.push(val);
        if (part < 2) {
          if (i >= data.length || data.charCodeAt(i) !== 0x3b) return false;
          i += 1;
        }
      }
      if (i >= data.length) return false;
      const end = data.charCodeAt(i);
      if (end !== 0x4d && end !== 0x6d) return false;
      i += 1;
      const [pb, px, py] = nums;
      if (pb > 255 || px < 1 || px > 9999 || py < 1 || py > 9999) return false;
      continue;
    }
    return false;
  }
  return true;
}

export type LiveMode = "observe" | "interactive";
export type LiveStatus = "idle" | "connecting" | "open" | "ended" | "fallback";

export type LiveState = {
  status: LiveStatus;
  hasPaint: boolean;
  sid: string | null;
  cols: number;
  rows: number;
  mode: LiveMode;
  fit: boolean;
  observeReason: string | null;
  preservingLive: boolean;
  reason: string | null;
};

export type LiveAction =
  | { type: "reset" }
  | { type: "start"; mode: LiveMode; preserveLive?: boolean }
  | { type: "open"; sid: string; cols: number; rows: number; mode: LiveMode; fit?: boolean; observeReason?: string | null }
  | { type: "paint" }
  | { type: "resize"; cols: number; rows: number }
  | { type: "close"; reason: string; terminalEnded: boolean }
  | { type: "error"; reason: string };

export function initialLiveState(): LiveState {
  return {
    status: "idle",
    hasPaint: false,
    sid: null,
    cols: LIVE_DEFAULT_COLS,
    rows: LIVE_DEFAULT_ROWS,
    mode: "observe",
    fit: false,
    observeReason: null,
    preservingLive: false,
    reason: null,
  };
}

export function reduceLiveState(state: LiveState, action: LiveAction): LiveState {
  switch (action.type) {
    case "reset":
      return initialLiveState();
    case "start": {
      const canPreserve =
        action.preserveLive === true &&
        ((state.status === "open" && state.hasPaint) || state.preservingLive);
      if (canPreserve) {
        return {
          ...state,
          status: "connecting",
          hasPaint: false,
          sid: null,
          mode: action.mode,
          fit: false,
          observeReason: null,
          preservingLive: true,
          reason: null,
        };
      }
      return {
        ...initialLiveState(),
        status: "connecting",
        hasPaint: false,
        mode: action.mode,
      };
    }
    case "open":
      return {
        status: "open",
        hasPaint: false,
        sid: action.sid,
        cols: action.cols > 0 ? action.cols : state.cols,
        rows: action.rows > 0 ? action.rows : state.rows,
        mode: action.mode,
        fit: action.fit === true,
        observeReason: action.observeReason ?? null,
        preservingLive: state.preservingLive,
        reason: null,
      };
    case "paint":
      if (state.status !== "open" || (state.hasPaint && !state.preservingLive)) return state;
      return { ...state, hasPaint: true, preservingLive: false };
    case "resize":
      if (state.status !== "open" && state.status !== "connecting") return state;
      return {
        ...state,
        cols: action.cols > 0 ? action.cols : state.cols,
        rows: action.rows > 0 ? action.rows : state.rows,
      };
    case "close":
      if (action.terminalEnded) {
        return {
          ...state,
          status: "ended",
          sid: null,
          fit: false,
          observeReason: null,
          preservingLive: false,
          reason: action.reason || "exited",
        };
      }
      return {
        ...state,
        status: "fallback",
        sid: null,
        fit: false,
        observeReason: null,
        preservingLive: false,
        reason: action.reason || "closed",
      };
    case "error":
      return {
        ...state,
        status: "fallback",
        sid: null,
        fit: false,
        observeReason: null,
        preservingLive: false,
        reason: action.reason || "error",
      };
    default:
      return state;
  }
}

/**
 * Predicado de vista en vivo: solo cambia a XtermView en vivo tras `open` Y primer pintado
 * (mientras conecta inicialmente o si la sesión termina/cae sigue el flujo de instantáneas;
 * al reconectar por alternar `fit`, `preservingLive` mantiene montada la vista en vivo sin parpadeo).
 */
export function isLiveViewActive(liveEligible: boolean, state: LiveState): boolean {
  if (!liveEligible) return false;
  if (state.status === "open" && state.hasPaint) return true;
  return state.preservingLive && (state.status === "connecting" || state.status === "open");
}

/** Muestra el aviso "en vivo no disponible" solo ante fallo/cierre no debido al fin del terminal. */
export function shouldShowLiveFallback(liveEligible: boolean, state: LiveState): boolean {
  return liveEligible && state.status === "fallback";
}

/** Parser incremental SSE con soporte de eventos con nombre (`event: open|data|resize|close`). */
export function createNamedSseParser(onEvent: (event: string, data: string) => void) {
  let buf = "";

  const push = (chunkText: string) => {
    buf += chunkText.replace(/\r\n/g, "\n");
    for (;;) {
      const sep = buf.indexOf("\n\n");
      if (sep === -1) break;
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          event = line.slice(6).trim() || "message";
        } else if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
      if (dataLines.length > 0) {
        onEvent(event, dataLines.join("\n"));
      }
    }
  };

  const flush = () => {
    if (!buf.trim()) {
      buf = "";
      return;
    }
    push("\n\n");
  };

  return { push, flush };
}

export type LiveByteSink = {
  write: (bytes: Uint8Array) => void;
  resize: (cols: number, rows: number) => void;
  reset: () => void;
  image?: (ev: KittyImageEvent) => void;
};

type QueuedOp =
  | { kind: "data"; bytes: Uint8Array }
  | { kind: "resize"; cols: number; rows: number }
  | { kind: "image"; ev: KittyImageEvent; bytes: number }
  | { kind: "reset" };

export type LiveByteChannel = {
  pushRaw: (bytes: Uint8Array) => void;
  pushResize: (cols: number, rows: number) => void;
  pushImage: (ev: KittyImageEvent) => void;
  setBlankPlaceholders: (blank: boolean) => void;
  reset: () => void;
  attach: (sink: LiveByteSink) => () => void;
  size: () => { cols: number; rows: number };
};

/**
 * Canal ordenado entre el SSE en vivo y el componente lazy `XtermView`.
 * Almacena con cota las operaciones que lleguen antes de que xterm termine de montarse,
 * colapsa resizes consecutivos sin flicker y aplica el filtro stateful de placeholders Kitty.
 */
export function createLiveByteChannel(opts?: {
  maxQueuedBytes?: number;
  blankKittyPlaceholders?: boolean;
}): LiveByteChannel {
  const maxQueuedBytes = opts?.maxQueuedBytes ?? LIVE_QUEUE_MAX_BYTES;
  let blankEnabled = opts?.blankKittyPlaceholders ?? KITTY_PLACEHOLDER_BLANK;
  let filter = createKittyPlaceholderFilter({ enabled: blankEnabled });
  let sink: LiveByteSink | null = null;
  let queue: QueuedOp[] = [];
  let queuedBytes = 0;
  let curCols = LIVE_DEFAULT_COLS;
  let curRows = LIVE_DEFAULT_ROWS;

  function trimQueue() {
    while (queuedBytes > maxQueuedBytes && queue.length > 0) {
      const dropped = queue.shift();
      if (dropped?.kind === "data") queuedBytes -= dropped.bytes.length;
      else if (dropped?.kind === "image") queuedBytes -= dropped.bytes;
    }
  }

  return {
    pushRaw(raw: Uint8Array) {
      if (raw.length === 0) return;
      const bytes = filter.push(raw);
      if (bytes.length === 0) return;
      if (sink) {
        sink.write(bytes);
        return;
      }
      queue.push({ kind: "data", bytes });
      queuedBytes += bytes.length;
      trimQueue();
    },
    pushResize(cols: number, rows: number) {
      if (cols <= 0 || rows <= 0) return;
      curCols = cols;
      curRows = rows;
      if (sink) {
        sink.resize(cols, rows);
        return;
      }
      // Colapsa resizes consecutivos en la cola (sin datos intermedios) al tamaño más reciente
      if (queue.length > 0 && queue[queue.length - 1].kind === "resize") {
        queue[queue.length - 1] = { kind: "resize", cols, rows };
      } else {
        queue.push({ kind: "resize", cols, rows });
      }
    },
    pushImage(ev: KittyImageEvent) {
      if (sink) {
        sink.image?.(ev);
        return;
      }
      const bytes = !ev.paused && !("clear" in ev && ev.clear) && ev.pngB64 ? ev.pngB64.length : 64;
      queue.push({ kind: "image", ev, bytes });
      queuedBytes += bytes;
      trimQueue();
    },
    setBlankPlaceholders(blank: boolean) {
      if (blank === blankEnabled) return;
      blankEnabled = blank;
      filter = createKittyPlaceholderFilter({ enabled: blankEnabled });
    },
    reset() {
      filter.reset();
      queue = [];
      queuedBytes = 0;
      if (sink) {
        sink.reset();
      }
    },
    attach(nextSink: LiveByteSink) {
      sink = nextSink;
      const pending = queue;
      queue = [];
      queuedBytes = 0;
      // Si la cola no empieza con resize, aplica primero el tamaño actual; si empieza con resize,
      // ese resize establece la geometría exacta para los datos siguientes sin flicker intermedio.
      if (pending.length === 0 || pending[0].kind !== "resize") {
        nextSink.resize(curCols, curRows);
      }
      for (const op of pending) {
        if (op.kind === "reset") nextSink.reset();
        else if (op.kind === "resize") nextSink.resize(op.cols, op.rows);
        else if (op.kind === "image") nextSink.image?.(op.ev);
        else nextSink.write(op.bytes);
      }
      return () => {
        if (sink === nextSink) sink = null;
      };
    },
    size: () => ({ cols: curCols, rows: curRows }),
  };
}
