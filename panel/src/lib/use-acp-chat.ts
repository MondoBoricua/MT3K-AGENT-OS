import { useCallback, useEffect, useRef, useState } from "react";
import { acpEventsUrl, authHeaders, isDeviceToken } from "./api";
import { initialChatViewState, reduceChatEvent, type AcpChatEvent, type ChatViewState, type InitialChatDefaults } from "./acp-chat";
import { consumeAcpFetchStream } from "./acp-sse";

/**
 * Conecta por SSE a /api/chat-events?id=<chatId>, aplica el reducer puro y reconecta solo si se cae.
 * Para dispositivos emparejados (token mt3k_dev_…) usa fetch en streaming con Authorization: Bearer
 * (EventSource no puede enviar cabeceras y /api/ticket está reservado a /api/pane-stream).
 */
export function useAcpChatStream(opts: {
  chatId: string | null;
  host?: string;
  enabled?: boolean;
  defaults?: InitialChatDefaults;
}) {
  const { chatId, host, enabled = true, defaults } = opts;
  const defaultsRef = useRef<InitialChatDefaults | undefined>(defaults);
  defaultsRef.current = defaults;
  const [state, setState] = useState<ChatViewState>(() => initialChatViewState(defaults));
  const [connected, setConnected] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);

  const resetAndReconnect = useCallback(() => {
    setState(initialChatViewState(defaultsRef.current));
    setReconnectTick((n) => n + 1);
  }, []);

  const resetTimeline = useCallback(() => {
    setState((prev) => ({ ...prev, items: [], openAsks: 0, lastPreview: "" }));
  }, []);

  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!chatId || !enabled) {
      setConnected(false);
      return;
    }
    let alive = true;
    let es: EventSource | null = null;
    let abortCtrl: AbortController | null = null;
    let attempt = 0;

    const clearRetry = () => {
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    };

    const scheduleReconnect = (fn: () => void) => {
      if (!alive) return;
      clearRetry();
      const delay = Math.min(8000, 1000 + attempt * 750);
      attempt += 1;
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null;
        if (alive) fn();
      }, delay);
    };

    const handleRawEvent = (raw: string) => {
      try {
        const parsed = JSON.parse(raw) as AcpChatEvent;
        if (!alive) return;
        setState((prev) => reduceChatEvent(prev, parsed));
      } catch {
        /* evento malformado ignorado */
      }
    };

    const connectEventSource = () => {
      if (!alive) return;
      es?.close();
      setState(initialChatViewState(defaultsRef.current));
      const src = new EventSource(acpEventsUrl(chatId, host));
      es = src;
      src.onopen = () => {
        if (!alive) return;
        attempt = 0;
        setConnected(true);
      };
      src.onmessage = (msg) => {
        if (!alive) return;
        attempt = 0;
        setConnected(true);
        handleRawEvent(msg.data);
      };
      src.onerror = () => {
        if (!alive) return;
        setConnected(false);
        src.close();
        if (es === src) es = null;
        scheduleReconnect(connectEventSource);
      };
    };

    const connectFetchStream = async () => {
      if (!alive) return;
      abortCtrl?.abort();
      const ac = new AbortController();
      abortCtrl = ac;
      setState(initialChatViewState(defaultsRef.current));
      const outcome = await consumeAcpFetchStream({
        url: acpEventsUrl(chatId, host),
        headers: authHeaders(),
        signal: ac.signal,
        onOpen: () => {
          if (!alive) return;
          attempt = 0;
          setConnected(true);
        },
        onData: handleRawEvent,
        onUnauthorized: () => {
          if (!alive) return;
          setConnected(false);
          window.dispatchEvent(new Event("mt3k:unauthorized"));
        },
      });
      if (!alive || outcome === "aborted" || outcome === "unauthorized") return;
      setConnected(false);
      scheduleReconnect(() => void connectFetchStream());
    };

    if (isDeviceToken()) {
      void connectFetchStream();
    } else {
      connectEventSource();
    }

    return () => {
      alive = false;
      clearRetry();
      es?.close();
      abortCtrl?.abort();
    };
  }, [chatId, host, enabled, reconnectTick]);

  return { state, connected, resetAndReconnect, resetTimeline };
}
