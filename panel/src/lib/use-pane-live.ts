import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { authHeaders, isDeviceToken, paneLiveUrl, sendLiveInput, sendLiveResize } from "./api";
import { clampLiveFitSize, isValidAutoFitToken, shouldDisableFitOnOpen, shouldDisableFitOnResizeStatus } from "./live-fit";
import {
  createLiveByteChannel,
  createNamedSseParser,
  decodeBase64ToBytes,
  encodeLatin1ToBase64,
  initialLiveState,
  isTerminalMouseReport,
  reduceLiveState,
  type LiveByteChannel,
  type LiveMode,
} from "./pane-live";

export type LiveOpenEvent = {
  sid: string;
  cols: number;
  rows: number;
  mode: LiveMode;
  fit: boolean;
  observeReason: string | null;
  headless: boolean | null;
  autoFitToken: string | null;
  requestedFit: boolean;
};

/**
 * Conecta por SSE a /api/pane-live?id=hc:<addr>&mode=observe|interactive.
 * Empuja bytes crudos al `LiveByteChannel` (sin re-renderizar React por chunk),
 * aplica fallback limpio si el stream falla o se cierra sin que el terminal haya terminado,
 * y agrupa los reportes de ratón por frame de animación hacia POST /api/pane-live-input.
 */
export function usePaneLive(opts: {
  paneId: string | null;
  enabled: boolean;
  canType: boolean;
  images?: boolean;
  fit?: boolean;
  autoFitToken?: string | null;
  onOpen?: (ev: LiveOpenEvent) => void;
  onFitRejected?: () => void;
}) {
  const { paneId, enabled, canType, images = false, fit = false, autoFitToken = null, onOpen, onFitRejected } = opts;
  const [state, dispatch] = useReducer(reduceLiveState, undefined, initialLiveState);
  const [retryNonce, setRetryNonce] = useState(0);
  const channelRef = useRef<LiveByteChannel | null>(null);
  if (!channelRef.current) channelRef.current = createLiveByteChannel();

  const sidRef = useRef<string | null>(null);
  const modeRef = useRef<LiveMode>("observe");
  const fitRef = useRef<boolean>(false);
  const prevConnRef = useRef<{ enabled: boolean; paneId: string | null; fit: boolean; autoFitToken: string | null }>({
    enabled: false,
    paneId: null,
    fit: false,
    autoFitToken: null,
  });
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const onFitRejectedRef = useRef(onFitRejected);
  onFitRejectedRef.current = onFitRejected;
  const pendingInputRef = useRef("");
  const rafInputRef = useRef<number | null>(null);

  const flushInput = useCallback(() => {
    rafInputRef.current = null;
    const payload = pendingInputRef.current;
    const sid = sidRef.current;
    pendingInputRef.current = "";
    if (!payload || !sid || modeRef.current !== "interactive") return;
    const dataB64 = encodeLatin1ToBase64(payload);
    if (!dataB64) return;
    void sendLiveInput(sid, dataB64);
  }, []);

  const sendMouseInput = useCallback(
    (chunk: string) => {
      if (!sidRef.current || modeRef.current !== "interactive") return;
      if (!isTerminalMouseReport(chunk)) return;
      pendingInputRef.current += chunk;
      if (rafInputRef.current !== null) return;
      rafInputRef.current = requestAnimationFrame(flushInput);
    },
    [flushInput],
  );

  const sendResize = useCallback((cols: number, rows: number) => {
    const sid = sidRef.current;
    if (!sid || modeRef.current !== "interactive" || !fitRef.current) return;
    const clamped = clampLiveFitSize(cols, rows);
    void sendLiveResize(sid, clamped.cols, clamped.rows).then((res) => {
      if (sidRef.current !== sid || !fitRef.current) return;
      if (shouldDisableFitOnResizeStatus(res?.status)) {
        fitRef.current = false;
        onFitRejectedRef.current?.();
      }
    });
  }, []);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    const channel = channelRef.current!;
    const cancelPendingInput = () => {
      pendingInputRef.current = "";
      if (rafInputRef.current !== null) {
        cancelAnimationFrame(rafInputRef.current);
        rafInputRef.current = null;
      }
    };

    const prevConn = prevConnRef.current;
    const effectiveFit = Boolean(fit && canType);
    const effectiveAutoToken = effectiveFit && isValidAutoFitToken(autoFitToken) ? autoFitToken : null;
    const preserveLive = Boolean(
      prevConn.enabled &&
        enabled &&
        prevConn.paneId === paneId &&
        (prevConn.fit !== effectiveFit || prevConn.autoFitToken !== effectiveAutoToken),
    );
    prevConnRef.current = {
      enabled,
      paneId: enabled ? paneId : null,
      fit: Boolean(enabled && effectiveFit),
      autoFitToken: enabled ? effectiveAutoToken : null,
    };

    if (!enabled || !paneId) {
      sidRef.current = null;
      modeRef.current = "observe";
      fitRef.current = false;
      cancelPendingInput();
      channel.setBlankPlaceholders(true);
      channel.reset();
      dispatch({ type: "reset" });
      return;
    }

    let alive = true;
    let closedByServer = false;
    let handledOpen = false;
    let painted = false;
    let needsResetOnOpen = preserveLive;
    let es: EventSource | null = null;
    let abortCtrl: AbortController | null = null;
    const initialMode: LiveMode = canType ? "interactive" : "observe";

    sidRef.current = null;
    modeRef.current = initialMode;
    fitRef.current = effectiveFit;
    cancelPendingInput();
    channel.setBlankPlaceholders(!images);
    if (!preserveLive) channel.reset();
    dispatch({ type: "start", mode: initialMode, preserveLive });

    const handleEvent = (event: string, rawData: string) => {
      if (!alive) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        return;
      }
      if (event === "open") {
        if (handledOpen) return;
        handledOpen = true;
        const sid = typeof parsed.sid === "string" ? parsed.sid : "";
        const cols = typeof parsed.cols === "number" ? parsed.cols : 80;
        const rows = typeof parsed.rows === "number" ? parsed.rows : 24;
        const mode: LiveMode = parsed.mode === "interactive" ? "interactive" : "observe";
        const openedFit = mode === "interactive" && parsed.fit === true;
        const observeReason = typeof parsed.observeReason === "string" ? parsed.observeReason : null;
        const headless = typeof parsed.headless === "boolean" ? parsed.headless : null;
        const openedAutoFitToken = isValidAutoFitToken(parsed.autoFitToken) ? parsed.autoFitToken : null;
        sidRef.current = sid || null;
        modeRef.current = mode;
        fitRef.current = openedFit;
        if (shouldDisableFitOnOpen({ requestedFit: effectiveFit, openedFit, openedMode: mode })) {
          onFitRejectedRef.current?.();
        } else {
          onOpenRef.current?.({
            sid,
            cols,
            rows,
            mode,
            fit: openedFit,
            observeReason,
            headless,
            autoFitToken: openedAutoFitToken,
            requestedFit: effectiveFit,
          });
        }
        if (needsResetOnOpen) {
          needsResetOnOpen = false;
          channel.reset();
        }
        channel.pushResize(cols, rows);
        dispatch({ type: "open", sid, cols, rows, mode, fit: openedFit, observeReason });
      } else if (event === "data") {
        if (typeof parsed.b64 === "string" && parsed.b64.length > 0) {
          channel.pushRaw(decodeBase64ToBytes(parsed.b64));
          if (!painted) {
            painted = true;
            dispatch({ type: "paint" });
          }
        }
      } else if (event === "resize") {
        const cols = typeof parsed.cols === "number" ? parsed.cols : 0;
        const rows = typeof parsed.rows === "number" ? parsed.rows : 0;
        if (cols > 0 && rows > 0) {
          channel.pushResize(cols, rows);
          dispatch({ type: "resize", cols, rows });
        }
      } else if (event === "image") {
        if (!images) return;
        if (parsed.paused === true) {
          channel.pushImage({ paused: true });
          return;
        }
        const id = parsed.id;
        if (typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 0xffffffff) {
          if (parsed.clear === true) {
            channel.pushImage({ id, clear: true });
            return;
          }
          const hash = parsed.hash;
          if (typeof hash === "string" && hash.length > 0 && hash.length <= 64) {
            const cols = typeof parsed.cols === "number" && Number.isInteger(parsed.cols) && parsed.cols >= 0 ? parsed.cols : 0;
            const rows = typeof parsed.rows === "number" && Number.isInteger(parsed.rows) && parsed.rows >= 0 ? parsed.rows : 0;
            const pngB64 = typeof parsed.pngB64 === "string" && parsed.pngB64.length > 0 ? parsed.pngB64 : undefined;
            channel.pushImage(pngB64 ? { id, hash, cols, rows, pngB64 } : { id, hash, cols, rows });
          }
        }
      } else if (event === "close") {
        closedByServer = true;
        sidRef.current = null;
        cancelPendingInput();
        const reason = typeof parsed.reason === "string" ? parsed.reason : "closed";
        const terminalEnded = parsed.terminalEnded === true;
        es?.close();
        es = null;
        dispatch({ type: "close", reason, terminalEnded });
      }
    };

    const connectEventSource = (mode: LiveMode) => {
      if (!alive) return;
      const sendFit = mode === "interactive" && effectiveFit;
      const src = new EventSource(paneLiveUrl(paneId, mode, images, sendFit, sendFit ? effectiveAutoToken : null));
      es = src;
      src.addEventListener("open", (ev) => {
        if (ev instanceof MessageEvent && typeof ev.data === "string") {
          handleEvent("open", ev.data);
        }
      });
      src.addEventListener("data", (ev) => {
        if (ev instanceof MessageEvent && typeof ev.data === "string") {
          handleEvent("data", ev.data);
        }
      });
      src.addEventListener("resize", (ev) => {
        if (ev instanceof MessageEvent && typeof ev.data === "string") {
          handleEvent("resize", ev.data);
        }
      });
      src.addEventListener("image", (ev) => {
        if (ev instanceof MessageEvent && typeof ev.data === "string") {
          handleEvent("image", ev.data);
        }
      });
      src.addEventListener("close", (ev) => {
        if (ev instanceof MessageEvent && typeof ev.data === "string") {
          handleEvent("close", ev.data);
        }
      });
      src.onerror = () => {
        if (!alive || closedByServer) return;
        src.close();
        if (es === src) es = null;
        sidRef.current = null;
        cancelPendingInput();
        dispatch({ type: "error", reason: "stream_error" });
      };
    };

    const connectFetchStream = async (mode: LiveMode) => {
      if (!alive) return;
      const ac = new AbortController();
      abortCtrl = ac;
      try {
        const sendFit = mode === "interactive" && effectiveFit;
        const res = await fetch(paneLiveUrl(paneId, mode, images, sendFit, sendFit ? effectiveAutoToken : null), {
          headers: { ...authHeaders(), accept: "text/event-stream" },
          signal: ac.signal,
        });
        if (!alive || ac.signal.aborted) return;
        if (res.status === 401) {
          window.dispatchEvent(new Event("mt3k:unauthorized"));
          dispatch({ type: "error", reason: "unauthorized" });
          return;
        }
        // Si el dispositivo perdió el permiso `run` pero tiene `read`, degrada a observe antes de caer a snapshot.
        if (res.status === 403 && mode === "interactive") {
          modeRef.current = "observe";
          fitRef.current = false;
          onFitRejectedRef.current?.();
          await connectFetchStream("observe");
          return;
        }
        if (!res.ok || !res.body) {
          dispatch({ type: "error", reason: `http_${res.status}` });
          return;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        const parser = createNamedSseParser(handleEvent);
        const onAbort = () => {
          void reader.cancel().catch(() => {});
        };
        ac.signal.addEventListener("abort", onAbort, { once: true });
        try {
          for (;;) {
            if (!alive || ac.signal.aborted) return;
            const { value, done } = await reader.read();
            if (!alive || ac.signal.aborted) return;
            if (done) break;
            parser.push(dec.decode(value, { stream: true }));
          }
          const tail = dec.decode();
          if (tail) parser.push(tail);
          parser.flush();
          if (alive && !closedByServer) {
            sidRef.current = null;
            cancelPendingInput();
            dispatch({ type: "error", reason: "eof" });
          }
        } finally {
          ac.signal.removeEventListener("abort", onAbort);
          reader.releaseLock?.();
        }
      } catch {
        if (!alive || ac.signal.aborted || closedByServer) return;
        sidRef.current = null;
        cancelPendingInput();
        dispatch({ type: "error", reason: "network_error" });
      }
    };

    if (isDeviceToken()) {
      void connectFetchStream(initialMode);
    } else {
      connectEventSource(initialMode);
    }

    return () => {
      alive = false;
      es?.close();
      es = null;
      abortCtrl?.abort();
      abortCtrl = null;
      sidRef.current = null;
      fitRef.current = false;
      cancelPendingInput();
      // Si se reconecta por cambio de fit sobre el mismo pane, el reset diferido en `open` evita parpadeo.
    };
  }, [paneId, enabled, canType, images, fit, autoFitToken, retryNonce]);

  return {
    state,
    channel: channelRef.current,
    retry,
    sendMouseInput,
    sendResize,
  };
}
