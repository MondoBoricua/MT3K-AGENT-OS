import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Terminal, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { ansiToHtml, type BranchTitles } from "../lib/ansi";
import {
  LIVE_DEFAULT_CHAR_RATIO,
  LIVE_DEFAULT_LINE_RATIO,
  LIVE_SCROLLBACK,
  computeLiveFontSize,
  isTerminalMouseReport,
  liveMinFontPx,
  observeLiveTouchMove,
  observeWheelAction,
  touchPixelsToScrollLines,
  type LiveByteChannel,
  type ObserveLiveTouchMoveResult,
} from "../lib/pane-live";
import {
  KITTY_CLIENT_IMAGE_CACHE_MAX,
  KITTY_CLIENT_IMAGE_MAX_BYTES,
  KITTY_CLIENT_IMAGE_MAX_DIM,
  KITTY_CLIENT_IMAGE_META_MAX,
  KITTY_CLIENT_MAX_DECODE_QUEUE,
  KITTY_CLIENT_MAX_INFLIGHT_DECODES,
  KITTY_PLACEHOLDER_STR,
  createKittyClientStore,
  isPureKittyPlaceholderText,
  scanKittyPlaceholders,
  type KittyPlacement,
} from "../lib/kitty-images";
import { snapshotLine, snapshotCols, trimTrailingSnapshotBlankLines, xtermFrame } from "../lib/xterm-frame";
import {
  createCanvasBgThrottle,
  detectTerminalCanvasBgFromBuffer,
} from "../lib/terminal-canvas-bg";

/** Imperativo pa'l botón 📋: selección de xterm o pantalla visible. */
export type XtermViewHandle = {
  getCopyText: () => string;
  jumpToBottom: () => void;
  hasSelection: () => boolean;
};

export type XtermLiveProps = {
  channel: LiveByteChannel;
  interactive: boolean;
  fit?: boolean;
  onFitMetrics?: (metrics: { charRatio: number; lineRatio: number; fontPx?: number }) => void;
  onMouseInput?: (data: string) => void;
  onMouseMode?: (active: boolean) => void;
  onLiveModes?: (modes: { mouseTracking: boolean; altScreen: boolean }) => void;
};

type Props = {
  lines?: readonly string[];
  fontSize: number;
  branches: BranchTitles;
  onLinkClick: React.MouseEventHandler<HTMLElement>;
  scrollback?: number;
  bottomAnchor?: boolean;
  onScrolledUp?: (up: boolean) => void;
  altTui?: boolean;
  onWheel?: (event: WheelEvent, element: HTMLElement) => void;
  onWidth?: (width: number, cols: number) => void;
  live?: XtermLiveProps;
};

const XTERM_THEME = {
  black: "#1c1c1c", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510",
  blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#cccccc",
  brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543",
  brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff",
};

function terminalTheme(background?: string | null) {
  const css = getComputedStyle(document.documentElement);
  const color = (name: string) => css.getPropertyValue(`--terminal-${name}`).trim();
  return {
    ...XTERM_THEME,
    background: background ?? color("bg"),
    foreground: color("fg"),
    cursor: color("cursor"),
    selectionBackground: color("selection"),
  };
}

const XtermView = forwardRef<XtermViewHandle, Props>(function XtermView(props, ref) {
  const wrapper = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const isLive = Boolean(props.live);
  const liveChannel = props.live?.channel;
  const [ready, setReady] = useState(false);
  const [canvasBg, setCanvasBg] = useState(() => terminalTheme().background);
  const canvasBgRef = useRef(canvasBg);
  useEffect(() => {
    const el = wrapper.current!;
    const check = () => { if (el.clientWidth > 0 && el.clientHeight > 0) setReady(true); };
    const observer = new ResizeObserver(check);
    observer.observe(el);
    check();
    return () => observer.disconnect();
  }, []);
  const termApi = useRef<Terminal | null>(null);
  const detectedBackground = useRef<string | null>(null);
  const applyTerminalTheme = (detected: string | null) => {
    detectedBackground.current = detected;
    const theme = terminalTheme(detected);
    canvasBgRef.current = theme.background;
    setCanvasBg(theme.background);
    if (termApi.current) termApi.current.options.theme = theme;
  };
  useEffect(() => {
    const observer = new MutationObserver(() => applyTerminalTheme(detectedBackground.current));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  const latest = useRef(props);
  latest.current = props;
  const update = useRef<() => void>(() => {});

  const liveCursorBottom = useRef<() => void>(() => {});

  useImperativeHandle(ref, () => ({
    jumpToBottom: () => {
      termApi.current?.scrollToBottom();
      liveCursorBottom.current();
    },
    hasSelection: () => !!termApi.current?.hasSelection(),
    getCopyText: () => {
      const term = termApi.current;
      if (!term) return "";
      const picked = term.getSelection();
      if (picked) return picked.replace(/\u{10EEEE}\p{M}*/gu, " ");
      const { viewportY } = term.buffer.active;
      const rows: string[] = [];
      for (let row = 0; row < term.rows; row++) {
        const bufLine = term.buffer.active.getLine(viewportY + row);
        if (bufLine) rows.push(bufLine.translateToString(true).replace(/\u{10EEEE}\p{M}*/gu, " ").replace(/\s+$/g, ""));
      }
      return rows.join("\n").replace(/\s+$/g, "");
    },
  }), []);

  useEffect(() => {
    if (!ready) return;
    const wrap = wrapper.current!;
    const el = container.current!;
    if (!wrap.clientWidth || !wrap.clientHeight) { setReady(false); return; }

    // --- Modo en vivo (Herdr terminal.attach): bytes crudos, rejilla autoritativa del core, fuente ajustada al contenedor ---
    if (isLive && liveChannel) {
      const initSize = liveChannel.size();
      const wrapBox = () => {
        const cs = getComputedStyle(wrap);
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        const padT = parseFloat(cs.paddingTop) || 0;
        const padB = parseFloat(cs.paddingBottom) || 0;
        return {
          padT,
          padB,
          availW: Math.max(0, wrap.clientWidth - padL - padR),
          availH: Math.max(0, wrap.clientHeight - padT - padB),
        };
      };
      const initBox = wrapBox();
      const initMinFont = liveMinFontPx(Math.min(window.innerWidth, wrap.clientWidth));
      const initFont = latest.current.live?.fit
        ? latest.current.fontSize
        : computeLiveFontSize({
            availW: initBox.availW,
            availH: initBox.availH,
            cols: initSize.cols,
            rows: initSize.rows,
            maxFontPx: latest.current.fontSize,
            minFontPx: initMinFont,
          });
      const term = new Terminal({
        cols: initSize.cols,
        rows: initSize.rows,
        disableStdin: !latest.current.live?.interactive,
        scrollback: latest.current.scrollback ?? LIVE_SCROLLBACK,
        convertEol: false,
        allowProposedApi: true,
        fontFamily: getComputedStyle(el).fontFamily,
        fontSize: initFont,
        fontWeightBold: "600",
        theme: terminalTheme(detectedBackground.current),
      });
      termApi.current = term;
      let cleanup: (() => void) | undefined;
      const canvasThrottle = createCanvasBgThrottle(applyTerminalTheme);
      const scheduleCanvasBg = () => {
        canvasThrottle.schedule(() =>
          detectTerminalCanvasBgFromBuffer(term.buffer.active, { rows: term.rows, cols: term.cols }),
        );
      };
      try {
        term.loadAddon(new Unicode11Addon());
        term.loadAddon(new WebLinksAddon((_, url) => /^https?:\/\//i.test(url) && window.open(url, "_blank", "noopener,noreferrer")));
        term.unicode.activeVersion = "11";
        term.open(el);
        // Sin entrada directa de teclado (el composer sigue siendo la vía para escribir);
        // únicamente los reportes de ratón del propio xterm salen por onData/onBinary.
        term.attachCustomKeyEventHandler(() => false);
        if (term.textarea) {
          term.textarea.readOnly = true;
          term.textarea.tabIndex = -1;
        }
        // En modo observe con mouse tracking activo, la rueda mueve el scrollback propio de xterm
        // (o el contenedor si este desborda y xterm está en el borde) y nunca envía reportes al core.
        const observeWheel = (event: WheelEvent) => {
          if (event.ctrlKey || event.metaKey || event.deltaY === 0) return;
          const action = observeWheelAction({
            interactive: Boolean(latest.current.live?.interactive),
            mouseTracking: term.modes.mouseTrackingMode !== "none",
            baseY: term.buffer.active.baseY,
            viewportY: term.buffer.active.viewportY,
            deltaY: event.deltaY,
            wrapCanScrollVertically: wrap.scrollHeight > wrap.clientHeight + 2,
          });
          if (action !== "xterm-scroll") return;
          event.preventDefault();
          event.stopPropagation();
          const lines =
            event.deltaMode === WheelEvent.DOM_DELTA_LINE
              ? Math.round(event.deltaY)
              : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                ? Math.round(event.deltaY * term.rows)
                : Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / 30));
          if (lines !== 0) term.scrollLines(lines);
        };
        el.addEventListener("wheel", observeWheel, { capture: true, passive: false });
        // En celular el wrapper con overflow robaba el gesto vertical; aquí enrutamos como la rueda pero con touch.
        let touchAxis: ObserveLiveTouchMoveResult | null = null;
        let touchLastX = 0;
        let touchLastY = 0;
        let touchRowRemainder = 0;
        const publishViewportY = () => {
          wrap.dataset.xtermViewportY = String(term.buffer.active.viewportY);
          wrap.dataset.xtermBaseY = String(term.buffer.active.baseY);
        };
        const touchRowHeightPx = () => {
          const screenEl = el.querySelector<HTMLElement>(".xterm-screen");
          const curFont = typeof term.options.fontSize === "number" ? term.options.fontSize : initFont;
          if (screenEl && term.rows > 0) return screenEl.offsetHeight / term.rows;
          return curFont * lineRatio;
        };
        const onTouchStart = (event: TouchEvent) => {
          if (event.touches.length !== 1) {
            touchAxis = null;
            return;
          }
          touchAxis = null;
          touchRowRemainder = 0;
          touchLastX = event.touches[0].clientX;
          touchLastY = event.touches[0].clientY;
        };
        const onTouchMove = (event: TouchEvent) => {
          if (event.touches.length !== 1) return;
          const point = event.touches[0];
          const dx = point.clientX - touchLastX;
          const dy = point.clientY - touchLastY;
          touchLastX = point.clientX;
          touchLastY = point.clientY;
          if (dx === 0 && dy === 0) return;
          const wrapCanScrollVertically = wrap.scrollHeight > wrap.clientHeight + 2;
          const wrapCanScrollHorizontally = wrap.scrollWidth > wrap.clientWidth + 2;
          if (!touchAxis) {
            touchAxis = observeLiveTouchMove({
              deltaX: dx,
              // El dedo arrastra el contenido: bajar el dedo equivale a rueda hacia arriba.
              deltaY: -dy,
              baseY: term.buffer.active.baseY,
              viewportY: term.buffer.active.viewportY,
              wrapCanScrollVertically,
              wrapCanScrollHorizontally,
            });
            if (touchAxis === "ignore") return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (touchAxis === "wrap-horizontal") {
            wrap.scrollLeft -= dx;
            return;
          }
          if (touchAxis === "wrap-vertical") {
            ignoringWrapScroll = true;
            wrap.scrollTop -= dy;
            ignoringWrapScroll = false;
            onWrapScroll();
            return;
          }
          stickWrap = false;
          touchRowRemainder += dy;
          const rh = touchRowHeightPx();
          const whole = touchPixelsToScrollLines(touchRowRemainder, rh);
          if (whole !== 0) {
            touchRowRemainder -= whole * rh;
            term.scrollLines(-whole);
            publishViewportY();
            scheduleOverlaySync(true);
          }
        };
        const onTouchEnd = () => {
          touchAxis = null;
          touchRowRemainder = 0;
        };
        wrap.addEventListener("touchstart", onTouchStart, { passive: true });
        wrap.addEventListener("touchmove", onTouchMove, { passive: false });
        wrap.addEventListener("touchend", onTouchEnd, { passive: true });
        wrap.addEventListener("touchcancel", onTouchEnd, { passive: true });
        term.attachCustomWheelEventHandler((event) => {
          if (event.ctrlKey || event.metaKey) return false;
          if (!latest.current.live?.interactive && term.modes.mouseTrackingMode !== "none") return false;
          return true;
        });

        let disposed = false;
        let lastMouse: boolean | null = null;
        let lastAlt: boolean | null = null;
        let stickWrap = true;
        let ignoringWrapScroll = false;
        let fitRaf = 0;
        let charRatio = LIVE_DEFAULT_CHAR_RATIO;
        let lineRatio = LIVE_DEFAULT_LINE_RATIO;
        let lastOuterW = -1;
        let lastOuterH = -1;
        let lastFitCols = -1;
        let lastFitRows = -1;
        let lastFitMax = -1;
        let lastFitMode = false;

        // --- Capa de gráficos Kitty (solo modo en vivo) ---
        type OverlayEntry = {
          canvas: HTMLCanvasElement;
          lastCss: string;
          lastPixW: number;
          lastPixH: number;
          lastDpr: number;
          lastHash: string | null;
          lastBg: string;
          lastOriginKey: string;
        };
        let overlayRoot: HTMLDivElement | null = null;
        let overlayRaf = 0;
        let overlayNeedsLayout = false;
        let lastPlacements: KittyPlacement[] = [];
        const overlayCanvases = new Map<string, OverlayEntry>();

        const clearOverlays = () => {
          lastPlacements = [];
          for (const rec of overlayCanvases.values()) {
            rec.canvas.remove();
          }
          overlayCanvases.clear();
        };

        const hidePlaceholderSpans = (screenEl: HTMLElement) => {
          const rowsEl = screenEl.querySelector<HTMLElement>(".xterm-rows");
          if (!rowsEl) return;
          for (let r = 0; r < rowsEl.children.length; r++) {
            const rowEl = rowsEl.children[r] as HTMLElement;
            if (!rowEl.textContent || !rowEl.textContent.includes(KITTY_PLACEHOLDER_STR)) continue;
            const spans = rowEl.children;
            for (let s = 0; s < spans.length; s++) {
              const span = spans[s] as HTMLElement;
              const txt = span.textContent;
              if (txt && isPureKittyPlaceholderText(txt)) {
                span.style.color = "transparent";
                span.style.textDecorationColor = "transparent";
              }
            }
          }
        };

        const scheduleOverlaySync = (rescan = true) => {
          if (disposed) return;
          if (rescan) overlayNeedsLayout = true;
          if (overlayRaf) return;
          overlayRaf = requestAnimationFrame(() => {
            overlayRaf = 0;
            const doRescan = overlayNeedsLayout;
            overlayNeedsLayout = false;
            renderOverlays(doRescan);
          });
        };

        const kittyStore = createKittyClientStore<ImageBitmap>({
          maxEntries: KITTY_CLIENT_IMAGE_CACHE_MAX,
          maxMeta: KITTY_CLIENT_IMAGE_META_MAX,
          maxImageBytes: KITTY_CLIENT_IMAGE_MAX_BYTES,
          maxImageDim: KITTY_CLIENT_IMAGE_MAX_DIM,
          maxInflight: KITTY_CLIENT_MAX_INFLIGHT_DECODES,
          maxQueue: KITTY_CLIENT_MAX_DECODE_QUEUE,
          decode: async (bytes) => {
            if (typeof createImageBitmap !== "function") return null;
            const bmp = await createImageBitmap(new Blob([bytes.slice()], { type: "image/png" }));
            if (
              bmp.width < 1 ||
              bmp.height < 1 ||
              bmp.width > KITTY_CLIENT_IMAGE_MAX_DIM ||
              bmp.height > KITTY_CLIENT_IMAGE_MAX_DIM
            ) {
              try { bmp.close(); } catch { /* ya cerrado */ }
              return null;
            }
            return bmp;
          },
          onEvict: (bmp) => {
            try { bmp.close(); } catch { /* ya cerrado */ }
          },
          onChange: () => {
            scheduleOverlaySync(lastPlacements.length === 0);
          },
        });

        // `rescan=true` re-escanea term.buffer.active (solo tras onRender/scroll/resize/fuente, nunca a mitad de CSI ?2026h);
        // `rescan=false` repinta solo los bitmaps en las colocaciones ya comprometidas (frames de animación sin salto).
        const renderOverlays = (rescan: boolean) => {
          if (disposed) return;
          const screenEl = el.querySelector<HTMLElement>(".xterm-screen");
          if (!screenEl || term.cols <= 0 || term.rows <= 0) return;
          const screenW = parseFloat(screenEl.style.width) || screenEl.offsetWidth;
          const screenH = parseFloat(screenEl.style.height) || screenEl.offsetHeight;
          if (!(screenW > 0) || !(screenH > 0)) return;
          const cellW = screenW / term.cols;
          const cellH = screenH / term.rows;
          if (!(cellW > 0) || !(cellH > 0)) return;

          const metaById = kittyStore.getMetaById();
          let placements = lastPlacements;
          if (rescan) {
            const buf = term.buffer.active;
            placements = scanKittyPlaceholders(
              buf,
              buf.viewportY,
              term.rows,
              term.cols,
              metaById,
              canvasBgRef.current,
            );
            lastPlacements = placements;
          }
          if (placements.length === 0) {
            if (overlayCanvases.size > 0) clearOverlays();
            return;
          }

          hidePlaceholderSpans(screenEl);

          if (!overlayRoot || overlayRoot.parentElement !== screenEl) {
            overlayRoot?.remove();
            overlayRoot = document.createElement("div");
            overlayRoot.className = "mt3k-kitty-overlay";
            overlayRoot.setAttribute("aria-hidden", "true");
            Object.assign(overlayRoot.style, {
              position: "absolute",
              inset: "0",
              pointerEvents: "none",
              userSelect: "none",
              overflow: "hidden",
              zIndex: "3",
            });
            screenEl.appendChild(overlayRoot);
          }

          const dpr = Math.min(window.devicePixelRatio || 1, 3);
          const paused = kittyStore.isPaused();
          const seen = new Set<string>();

          for (const p of placements) {
            seen.add(p.key);
            const visLeft = p.minCol * cellW;
            const visTop = p.minRow * cellH;
            const visW = (p.maxCol - p.minCol + 1) * cellW;
            const visH = (p.maxRow - p.minRow + 1) * cellH;
            const cssKey = `${visLeft.toFixed(2)},${visTop.toFixed(2)},${visW.toFixed(2)},${visH.toFixed(2)}`;

            let rec = overlayCanvases.get(p.key);
            if (!rec) {
              const canvas = document.createElement("canvas");
              canvas.dataset.kittyImage = String(p.imageId);
              Object.assign(canvas.style, {
                position: "absolute",
                pointerEvents: "none",
                userSelect: "none",
                imageRendering: "pixelated",
                display: "block",
              });
              overlayRoot.appendChild(canvas);
              rec = {
                canvas,
                lastCss: "",
                lastPixW: 0,
                lastPixH: 0,
                lastDpr: 0,
                lastHash: null,
                lastBg: "",
                lastOriginKey: "",
              };
              overlayCanvases.set(p.key, rec);
            }

            if (rec.lastCss !== cssKey) {
              rec.canvas.style.left = `${visLeft}px`;
              rec.canvas.style.top = `${visTop}px`;
              rec.canvas.style.width = `${visW}px`;
              rec.canvas.style.height = `${visH}px`;
              rec.lastCss = cssKey;
            }

            const pixW = Math.max(1, Math.round(visW * dpr));
            const pixH = Math.max(1, Math.round(visH * dpr));
            const meta = paused ? undefined : metaById.get(p.imageId);
            const bmp = meta ? kittyStore.peekValue(meta.hash) : undefined;
            const drawHash = bmp && meta ? meta.hash : null;
            const originKey = `${p.originCol},${p.originRow},${p.minCol},${p.minRow},${p.totalCols},${p.totalRows}`;

            if (
              rec.lastPixW === pixW &&
              rec.lastPixH === pixH &&
              rec.lastDpr === dpr &&
              rec.lastHash === drawHash &&
              rec.lastBg === p.bgColor &&
              rec.lastOriginKey === originKey
            ) {
              continue;
            }

            if (rec.canvas.width !== pixW) rec.canvas.width = pixW;
            if (rec.canvas.height !== pixH) rec.canvas.height = pixH;
            const ctx = rec.canvas.getContext("2d");
            if (ctx) {
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
              ctx.fillStyle = p.bgColor;
              ctx.fillRect(0, 0, visW, visH);
              if (bmp) {
                const fullW = p.totalCols * cellW;
                const fullH = p.totalRows * cellH;
                const fullLeft = p.originCol * cellW;
                const fullTop = p.originRow * cellH;
                const scale = Math.min(fullW / bmp.width, fullH / bmp.height);
                const drawW = bmp.width * scale;
                const drawH = bmp.height * scale;
                const offX = (fullW - drawW) / 2;
                const offY = (fullH - drawH) / 2;
                ctx.imageSmoothingEnabled = false;
                ctx.drawImage(bmp, fullLeft - visLeft + offX, fullTop - visTop + offY, drawW, drawH);
              }
            }
            rec.lastPixW = pixW;
            rec.lastPixH = pixH;
            rec.lastDpr = dpr;
            rec.lastHash = drawHash;
            rec.lastBg = p.bgColor;
            rec.lastOriginKey = originKey;
          }

          for (const [k, rec] of overlayCanvases.entries()) {
            if (!seen.has(k)) {
              rec.canvas.remove();
              overlayCanvases.delete(k);
            }
          }
        };

        const lastNonEmptyViewportRow = () => {
          const buf = term.buffer.active;
          for (let r = term.rows - 1; r >= 0; r--) {
            const line = buf.getLine(buf.viewportY + r);
            if (line && line.translateToString(true).length > 0) return r;
          }
          return 0;
        };

        const desiredWrapScrollTop = () => {
          const maxTop = Math.max(0, wrap.scrollHeight - wrap.clientHeight);
          if (maxTop <= 2) return 0;
          const buf = term.buffer.active;
          const bottomRow = Math.max(buf.cursorY, lastNonEmptyViewportRow());
          if (bottomRow >= term.rows - 1) return maxTop;
          const { padT, padB } = wrapBox();
          const screenEl = el.querySelector<HTMLElement>(".xterm-screen");
          const curFont = typeof term.options.fontSize === "number" ? term.options.fontSize : initFont;
          const rowH = screenEl && term.rows > 0 ? screenEl.offsetHeight / term.rows : curFont * lineRatio;
          const targetPx = padT + Math.ceil((bottomRow + 1) * rowH) + padB;
          return Math.min(maxTop, Math.max(0, targetPx - wrap.clientHeight));
        };

        const isWrapScrolledUp = () => {
          const desired = desiredWrapScrollTop();
          if (desired <= 2) return false;
          return wrap.scrollTop < desired - 24;
        };

        const followBottomInWrap = () => {
          const desired = desiredWrapScrollTop();
          if (Math.abs(wrap.scrollTop - desired) < 1) return;
          ignoringWrapScroll = true;
          wrap.scrollTop = desired;
          ignoringWrapScroll = false;
        };

        const measureCellRatios = () => {
          const screenEl = el.querySelector<HTMLElement>(".xterm-screen");
          const curFont = typeof term.options.fontSize === "number" ? term.options.fontSize : initFont;
          if (!screenEl || screenEl.offsetWidth <= 0 || screenEl.offsetHeight <= 0 || term.cols <= 0 || term.rows <= 0 || curFont <= 0) {
            return null;
          }
          const cr = (screenEl.offsetWidth / term.cols) / curFont;
          const lr = (screenEl.offsetHeight / term.rows) / curFont;
          if (cr >= 0.4 && cr <= 1.2) charRatio = cr;
          if (lr >= 0.8 && lr <= 2.5) lineRatio = lr;
          latest.current.live?.onFitMetrics?.({ charRatio, lineRatio, fontPx: curFont });
          return screenEl;
        };

        const applyFontPx = (px: number) => {
          if (term.options.fontSize !== px) {
            term.options.fontSize = px;
            term.refresh(0, term.rows - 1);
            scheduleOverlaySync();
          }
          el.dataset.liveFont = String(px);
        };

        const clampMeasuredOverflow = (minPx: number) => {
          const { availW, availH } = wrapBox();
          if (availW <= 0 || availH <= 0) return;
          for (let step = 0; step < 6; step++) {
            const screenEl = measureCellRatios();
            const curFont = typeof term.options.fontSize === "number" ? term.options.fontSize : initFont;
            if (!screenEl || curFont <= minPx) break;
            if (screenEl.offsetWidth <= availW && screenEl.offsetHeight <= availH) break;
            const recomputed = computeLiveFontSize({
              availW,
              availH,
              cols: term.cols,
              rows: term.rows,
              maxFontPx: Math.min(latest.current.fontSize, curFont - 0.5),
              minFontPx: minPx,
              charRatio,
              lineRatio,
            });
            const next = Math.max(minPx, Math.min(curFont - 0.5, recomputed));
            if (next === curFont) break;
            applyFontPx(next);
          }
        };

        const fitLiveFont = (force: boolean) => {
          if (disposed) return;
          const outerW = wrap.offsetWidth;
          const outerH = wrap.offsetHeight;
          const maxFont = latest.current.fontSize;
          const isFit = Boolean(latest.current.live?.fit);
          if (
            !force &&
            outerW === lastOuterW &&
            outerH === lastOuterH &&
            term.cols === lastFitCols &&
            term.rows === lastFitRows &&
            maxFont === lastFitMax &&
            isFit === lastFitMode
          ) {
            return;
          }
          lastOuterW = outerW;
          lastOuterH = outerH;
          lastFitCols = term.cols;
          lastFitRows = term.rows;
          lastFitMax = maxFont;
          lastFitMode = isFit;

          const { availW, availH } = wrapBox();
          if (availW <= 0 || availH <= 0) return;
          if (isFit) {
            if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = 0; }
            applyFontPx(maxFont);
            measureCellRatios();
            if (stickWrap && !term.getSelection()) followBottomInWrap();
            scheduleOverlaySync();
            return;
          }
          measureCellRatios();
          const minPx = liveMinFontPx(Math.min(window.innerWidth, wrap.clientWidth));
          const target = computeLiveFontSize({
            availW,
            availH,
            cols: term.cols,
            rows: term.rows,
            maxFontPx: maxFont,
            minFontPx: minPx,
            charRatio,
            lineRatio,
          });
          applyFontPx(target);
          clampMeasuredOverflow(minPx);
          if (stickWrap && !term.getSelection()) followBottomInWrap();

          if (fitRaf) cancelAnimationFrame(fitRaf);
          fitRaf = requestAnimationFrame(() => {
            fitRaf = 0;
            if (disposed) return;
            const curMin = liveMinFontPx(Math.min(window.innerWidth, wrap.clientWidth));
            clampMeasuredOverflow(curMin);
            if (stickWrap && !term.getSelection()) followBottomInWrap();
            scheduleOverlaySync();
          });
        };

        const onWrapScroll = () => {
          if (disposed || ignoringWrapScroll) return;
          stickWrap = !isWrapScrolledUp();
          latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY || !stickWrap);
        };
        wrap.addEventListener("scroll", onWrapScroll, { passive: true });
        liveCursorBottom.current = () => {
          stickWrap = true;
          followBottomInWrap();
          latest.current.onScrolledUp?.(false);
        };

        const syncLiveState = () => {
          if (disposed) return;
          if (stickWrap && !term.getSelection()) followBottomInWrap();
          publishViewportY();
          latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY || isWrapScrolledUp());
          const mouse = term.modes.mouseTrackingMode !== "none";
          const alt = term.buffer.active.type === "alternate";
          if (mouse !== lastMouse || alt !== lastAlt) {
            lastMouse = mouse;
            lastAlt = alt;
            latest.current.live?.onMouseMode?.(mouse);
            latest.current.live?.onLiveModes?.({ mouseTracking: mouse, altScreen: alt });
          }
        };

        const scroll = term.onScroll(() => {
          if (!disposed) {
            latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY || isWrapScrolledUp());
            scheduleOverlaySync();
            scheduleCanvasBg();
          }
        });
        const renderDisp = term.onRender(() => {
          if (!disposed) {
            scheduleOverlaySync();
            scheduleCanvasBg();
          }
        });
        const dataDisp = term.onData((data) => {
          if (disposed) return;
          if (latest.current.live?.interactive && isTerminalMouseReport(data)) {
            latest.current.live.onMouseInput?.(data);
          }
        });
        const binDisp = term.onBinary((data) => {
          if (disposed) return;
          if (latest.current.live?.interactive && isTerminalMouseReport(data)) {
            latest.current.live.onMouseInput?.(data);
          }
        });

        const detachChannel = liveChannel.attach({
          write(bytes) {
            if (disposed) return;
            term.write(bytes, () => {
              syncLiveState();
              scheduleCanvasBg();
            });
          },
          resize(cols, rows) {
            if (disposed) return;
            term.write("", () => {
              if (disposed) return;
              if (term.cols !== cols || term.rows !== rows) {
                const buffer = term.buffer.active;
                const follow = buffer.viewportY === buffer.baseY && !term.getSelection();
                term.resize(cols, rows);
                if (follow) term.scrollToBottom();
              }
              fitLiveFont(true);
              latest.current.onWidth?.(wrap.clientWidth, term.cols);
              syncLiveState();
            });
          },
          image(ev) {
            kittyStore.applyEvent(ev);
          },
          reset() {
            if (disposed) return;
            kittyStore.clear();
            clearOverlays();
            term.reset();
            syncLiveState();
            scheduleCanvasBg();
          },
        });

        const syncOptions = () => {
          if (disposed) return;
          const { live } = latest.current;
          const wantDisable = !live?.interactive;
          if (term.options.disableStdin !== wantDisable) {
            term.options.disableStdin = wantDisable;
            if (term.textarea) term.textarea.readOnly = true;
          }
          fitLiveFont(true);
          latest.current.onWidth?.(wrap.clientWidth, term.cols);
        };
        update.current = syncOptions;
        const observer = new ResizeObserver(() => {
          if (disposed) return;
          fitLiveFont(false);
          latest.current.onWidth?.(wrap.clientWidth, term.cols);
        });
        observer.observe(wrap);
        if (document.fonts?.ready) {
          void document.fonts.ready.then(() => {
            if (!disposed) fitLiveFont(true);
          });
        }
        syncOptions();

        cleanup = () => {
          disposed = true;
          canvasThrottle.dispose();
          if (fitRaf) cancelAnimationFrame(fitRaf);
          if (overlayRaf) cancelAnimationFrame(overlayRaf);
          clearOverlays();
          overlayRoot?.remove();
          overlayRoot = null;
          kittyStore.dispose();
          termApi.current = null;
          liveCursorBottom.current = () => {};
          wrap.removeEventListener("scroll", onWrapScroll);
          wrap.removeEventListener("touchstart", onTouchStart);
          wrap.removeEventListener("touchmove", onTouchMove);
          wrap.removeEventListener("touchend", onTouchEnd);
          wrap.removeEventListener("touchcancel", onTouchEnd);
          el.removeEventListener("wheel", observeWheel, { capture: true });
          detachChannel();
          observer.disconnect();
          scroll.dispose();
          renderDisp.dispose();
          dataDisp.dispose();
          binDisp.dispose();
          update.current = () => {};
          term.dispose();
        };
        return cleanup;
      } catch (error) {
        if (cleanup) cleanup();
        else { termApi.current = null; term.dispose(); }
        throw error;
      }
    }

    // --- Modo instantáneas (tmux, h9, remotos o cuando en vivo está apagado/caído) ---
    if (!el.clientWidth || !el.clientHeight) { setReady(false); return; }
    const term = new Terminal({
      disableStdin: true,
      scrollback: latest.current.scrollback ?? 2000,
      allowProposedApi: true,
      fontFamily: getComputedStyle(el).fontFamily,
      fontSize: latest.current.fontSize,
      fontWeightBold: "600",
      theme: terminalTheme(detectedBackground.current),
    });
    termApi.current = term;
    let cleanup: (() => void) | undefined;
    const canvasThrottle = createCanvasBgThrottle(applyTerminalTheme);
    const scheduleCanvasBg = () => {
      canvasThrottle.schedule(() =>
        detectTerminalCanvasBgFromBuffer(term.buffer.active, { rows: term.rows, cols: term.cols }),
      );
    };
    try {
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new Unicode11Addon());
      term.loadAddon(new WebLinksAddon((_, url) => /^https?:\/\//i.test(url) && window.open(url, "_blank", "noopener,noreferrer")));
      term.unicode.activeVersion = "11";
      term.open(el);
      let disposed = false;
      let busy = false;
      let previous: readonly string[] | null = null;
      let widest = 80;
      let shrinkTarget = 0;
      let shrinkSince = 0;
      let shrinkTimer: ReturnType<typeof setTimeout> | undefined;

      // xterm 6 mueve su historial desde el elemento desplazable del viewport, que no consulta el manejador
      // personalizado: con un TUI dueño de la rueda se corta el evento en captura, antes de que llegue a xterm.
      const captureWheel = (event: WheelEvent) => {
        // zoom del navegador (ctrl/⌘ + rueda, pellizco) y gestos horizontales no son del TUI
        if (!latest.current.altTui || event.ctrlKey || event.metaKey || event.deltaY === 0) return;
        event.preventDefault();
        event.stopPropagation();
        latest.current.onWheel?.(event, el);
      };
      el.addEventListener("wheel", captureWheel, { capture: true, passive: false });
      term.attachCustomWheelEventHandler(event => !latest.current.altTui || event.ctrlKey || event.metaKey || event.deltaY === 0);

      // Reuse the exact HTML matcher on the last committed ANSI snapshot.
      // The inert template is never inserted into the document.
      const template = document.createElement("template");
      // A virtual anchor forwards the native link hover to the existing delegated
      // preview hook without intercepting xterm selection or pointer hit testing.
      let hoverAnchor: HTMLAnchorElement | undefined;
      let hoverValid: (() => boolean) | undefined;
      let leaveTimer: ReturnType<typeof setTimeout> | undefined;
      const clearHover = () => { clearTimeout(leaveTimer); hoverAnchor?.remove(); hoverAnchor = undefined; hoverValid = undefined; };
      // snapshot row behind buffer row y (1-based), anchored to the bottom of the last written frame
      const rawAt = (y: number) => {
        const buffer = term.buffer.active;
        return previous?.[y - 1 - (buffer.baseY + buffer.cursorY - (previous?.length ?? 0) + 1)];
      };
      const scroll = term.onScroll(() => {
        clearHover();
        latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY);
        scheduleCanvasBg();
      });
      const provider = term.registerLinkProvider({
        provideLinks(y, callback) {
          const buffer = term.buffer.active;
          const row = buffer.getLine(y - 1);
          const raw = rawAt(y);
          // A link stays usable across ticks while its own row is unchanged (a clock elsewhere must not kill it).
          const current = () => !busy && rawAt(y) === raw;
          if (busy || !row || raw === undefined) return callback(undefined);
          template.innerHTML = ansiToHtml(snapshotLine(raw), { branches: latest.current.branches });
          const plain = template.content.textContent ?? "";
          if (plain.trimEnd() !== row.translateToString(true).trimEnd()) return callback(undefined);
          // Map UTF-16 offsets to actual xterm cells, including wide/combined glyphs.
          const cells: number[] = [];
          for (let col = 0; col < row.length; col++) {
            const cell = row.getCell(col);
            if (!cell?.getWidth()) continue;
            const chars = cell.getChars() || " ";
            for (let i = 0; i < chars.length; i++) cells.push(col + 1);
          }
          const links: ILink[] = [];
          for (const anchor of template.content.querySelectorAll<HTMLAnchorElement>("a[data-fs-path], a[data-git-branch]")) {
            const range = document.createRange();
            range.setStart(template.content, 0);
            range.setEndBefore(anchor);
            const start = range.toString().length;
            const label = anchor.textContent ?? "";
            const first = cells[start];
            const last = cells[start + label.length - 1];
            if (!label || !first || !last) continue;
            const path = anchor.getAttribute("data-fs-path");
            const line = anchor.getAttribute("data-fs-line");
            const branch = anchor.getAttribute("data-git-branch");
            links.push({
              text: label,
              range: { start: { x: first, y }, end: { x: last + (row.getCell(last - 1)?.getWidth() ?? 1) - 1, y } },
              hover(event) {
                if (!path || !current() || term.getSelection() || event.buttons) return;
                // xterm re-announces the same link after every repaint: keep the anchor, or the card would blink
                if (hoverAnchor && hoverAnchor.dataset.fsPath === path && (hoverAnchor.dataset.fsLine ?? "") === (line ?? "")) {
                  clearTimeout(leaveTimer);
                  hoverValid = current;
                  return;
                }
                clearHover();
                const target = document.createElement("a");
                target.hidden = true;
                target.dataset.fsPath = path;
                if (line) target.dataset.fsLine = line;
                el.appendChild(target);
                hoverAnchor = target;
                hoverValid = current;
                target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: event.clientX, clientY: event.clientY }));
              },
              leave(event) {
                if (!hoverAnchor) return;
                const anchor = hoverAnchor, relatedTarget = event.relatedTarget;
                clearTimeout(leaveTimer);
                leaveTimer = setTimeout(() => {
                  if (hoverAnchor !== anchor) return;
                  anchor.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget }));
                  clearHover();
                }, 60);
              },
              activate(event) {
                if (!current() || term.getSelection()) return;
                event.preventDefault();
                // Delegate through the existing React click handler, never an href.
                const target = document.createElement("a");
                target.hidden = true;
                if (path) { target.dataset.fsPath = path; if (line) target.dataset.fsLine = line; }
                else if (branch) target.dataset.gitBranch = branch;
                el.parentElement!.appendChild(target);
                try { target.click(); } finally { target.remove(); }
              },
            });
          }
          callback(links.length ? links : undefined);
        },
      });

      const render = () => {
        if (disposed || busy || term.getSelection() || !el.clientWidth || !el.clientHeight) return;
        const { lines = [], fontSize, onWidth } = latest.current;
        const trimmed = trimTrailingSnapshotBlankLines(lines);
        const { viewportY, baseY } = term.buffer.active;
        const atBottom = viewportY === baseY;
        term.options.fontSize = fontSize;
        const wanted = Math.max(80, snapshotCols(trimmed));
        // Grow immediately; shrink only after the same smaller width persists
        // for 250ms, including when no further snapshots arrive.
        if (wanted >= widest) {
          widest = wanted;
          shrinkTarget = 0;
          clearTimeout(shrinkTimer);
        } else if (wanted !== shrinkTarget) {
          shrinkTarget = wanted;
          shrinkSince = Date.now();
          clearTimeout(shrinkTimer);
          shrinkTimer = setTimeout(render, 250);
        } else if (Date.now() - shrinkSince >= 250) {
          widest = wanted;
          shrinkTarget = 0;
        } else {
          // the timer fired early: wait out the remainder instead of staying wide
          clearTimeout(shrinkTimer);
          shrinkTimer = setTimeout(render, 250 - (Date.now() - shrinkSince));
        }
        onWidth?.(el.parentElement!.clientWidth, widest);
        const dims = fit.proposeDimensions();
        if (!dims) return;
        const cols = Math.max(widest, dims.cols);
        const rows = latest.current.bottomAnchor && trimmed.length
          ? Math.max(1, Math.min(dims.rows, trimmed.length))
          : dims.rows;
        if (cols !== term.cols || rows !== term.rows) {
          clearHover();
          term.resize(cols, rows);
          previous = null;
        }
        const bytes = xtermFrame(previous, lines, term.rows);
        if (!bytes) return;
        busy = true;
        term.write(bytes, () => {
          if (disposed) return;
          previous = trimmed;
          if (!term.getSelection()) {
            if (atBottom) term.scrollToBottom();
            else term.scrollToLine(Math.min(viewportY, term.buffer.active.baseY));
          }
          latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY);
          busy = false;
          if (hoverAnchor && !hoverValid?.()) clearHover();
          scheduleCanvasBg();
          render();
        });
      };
      const selection = term.onSelectionChange(() => { if (term.getSelection()) clearHover(); render(); });
      update.current = render;
      const observer = new ResizeObserver(render);
      observer.observe(el);
      cleanup = () => {
        disposed = true;
        canvasThrottle.dispose();
        termApi.current = null;
        observer.disconnect();
        clearTimeout(shrinkTimer);
        clearHover();
        scroll.dispose();
        el.removeEventListener("wheel", captureWheel, { capture: true });
        selection.dispose();
        provider.dispose();
        update.current = () => {};
        term.dispose();
      };
      render();
      return cleanup;
    } catch (error) {
      if (cleanup) cleanup();
      else { termApi.current = null; term.dispose(); }
      throw error;
    }
  }, [ready, isLive, liveChannel]);

  useEffect(() => { update.current(); }, [props.lines, props.fontSize, props.live?.interactive, props.live?.fit]);

  return (
    <div
      ref={wrapper}
      onClick={props.onLinkClick}
      data-live={isLive ? "1" : undefined}
      style={{ backgroundColor: canvasBg }}
      className={`flex-1 min-h-0 min-w-0 px-3 pt-2 pb-0 font-mono sm:pb-2 ${isLive ? "live-term-scroll overflow-x-auto overflow-y-hidden overscroll-contain" : "overflow-x-auto overflow-y-hidden"}`}
    >
      <div ref={container} className={`${isLive ? "min-h-full min-w-full w-max" : "h-full w-full"} ${
        props.bottomAnchor ? "flex flex-col justify-end [&>.xterm]:shrink-0" : ""
      }`} />
    </div>
  );
});

export default XtermView;
