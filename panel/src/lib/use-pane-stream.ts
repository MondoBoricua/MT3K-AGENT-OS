import { useEffect, useRef } from "react";
import { getPane, getToken, isDeviceToken, streamTicket, type PaneEvent } from "./api";

export function usePaneStream(opts: {
  paneId: string | null;
  host?: string;
  enabled: boolean;
  tickMs?: number;
  onEvent: (ev: PaneEvent) => void;
  // Each flag is independent: `null` means "this frame did not carry it" (a partial diff or an
  // old/federated server), so the caller keeps its previous value for that flag.
  onAlt?: (alt: boolean | null, mouseSgr: boolean | null) => void;
  // Herdr: the program in the terminal has mouse reporting on, so the wheel belongs to it (it scrolls its own
  // conversation). Only called when a frame carries the flag.
  onTuiWheel?: (on: boolean) => void;
}): void {
  const { paneId, host, enabled, tickMs, onEvent, onAlt, onTuiWheel } = opts;
  const onEventRef = useRef(onEvent);
  const onAltRef = useRef(onAlt);
  onEventRef.current = onEvent;
  onAltRef.current = onAlt;
  const onTuiWheelRef = useRef(onTuiWheel);
  onTuiWheelRef.current = onTuiWheel;
  const emitFlags = (alt: unknown, mouseSgr: unknown, tuiWheel?: unknown) => {
    if (typeof tuiWheel === "boolean") onTuiWheelRef.current?.(tuiWheel);
    const a = typeof alt === "boolean" ? alt : null;
    const m = typeof mouseSgr === "boolean" ? mouseSgr : null;
    if (a !== null || m !== null) onAltRef.current?.(a, m);
  };

  useEffect(() => {
    if (!paneId || !enabled) return;
    let alive = true;
    let iv: ReturnType<typeof setInterval> | undefined;
    let es: EventSource | null = null;

    const poll = () => {
      const pull = async () => {
        const r = await getPane(paneId, host);
        if (alive && r?.ok) {
          onEventRef.current(r.content ?? "");
          emitFlags(r.alternate, r.mouse_sgr, r.tui_wheel);
        }
      };
      void pull();
      iv = setInterval(pull, 900);
    };

    // EventSource can't send headers. The master token rides the query string (legacy); a paired
    // device never puts its token in a URL: it trades it for a single-use ticket per connection.
    const hq = host ? `&host=${encodeURIComponent(host)}` : "";
    const tickQ = tickMs !== undefined ? `&tick=${encodeURIComponent(String(tickMs))}` : "";
    const streamUrl = `/api/pane-stream?id=${encodeURIComponent(paneId)}${hq}&fmt=lines${tickQ}`;
    const open = (authQ: string) => {
      es = new EventSource(streamUrl + authQ);
      es.onmessage = (e) => {
        if (!alive) return;
        const ev = JSON.parse(e.data) as PaneEvent;
        onEventRef.current(ev);
        // diffs also carry `alt`: a proxy that drops NAMED events can't leave the alt state stale
        const frame = ev as { alt?: unknown; mouse_sgr?: unknown; tui_wheel?: unknown };
        emitFlags(frame.alt, frame.mouse_sgr, frame.tui_wheel);
      };
      es.addEventListener("alt", (e) => {
        // named event: old servers never send it, old bundles ignore it
        try {
          if (!alive) return;
          const frame = JSON.parse((e as MessageEvent).data) as { alt?: boolean; mouse_sgr?: boolean; tui_wheel?: boolean };
          emitFlags(frame.alt === true, frame.mouse_sgr, frame.tui_wheel);
        } catch {
          /* bad frame */
        }
      });
      es.onerror = () => {
        es?.close();
        es = null;
        if (alive && !iv) poll();
      };
    };
    const start = async () => {
      try {
        const t = getToken();
        if (!isDeviceToken(t)) return open(t ? `&t=${encodeURIComponent(t)}` : "");
        const ticket = await streamTicket(streamUrl);
        if (!alive) return;
        if (ticket) open(`&k=${encodeURIComponent(ticket)}`); else poll();
      } catch {
        if (alive && !iv) poll();
      }
    };
    void start();

    return () => {
      alive = false;
      es?.close();
      if (iv) clearInterval(iv);
    };
  }, [paneId, host, enabled, tickMs]);
}
