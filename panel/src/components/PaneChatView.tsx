import "../styles/pane-chat.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { paneMarkdown, unwrapPaneMessage } from "../lib/pane-markdown";
import { getHistory } from "../lib/api";
import { mergeHistory, toolSummary, userBubble, parseHistory, pollDelay, reconcile, type Item } from "../lib/chat-pending";

type Feed = { items: Item[]; model?: string; effort?: string; mode?: string };
function ChatView({ feed, pending, working }: { feed: Feed; pending: string[]; working: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [feedback, setFeedback] = useState("");
  const follow = useRef(true);
  const jump = () => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
    follow.current = true;
    setScrolledUp(false);
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copiado");
    } catch {
      setFeedback("No se pudo copiar");
    }
  };
  useLayoutEffect(() => {
    if (follow.current) jump();
  }, [feed, pending, working]);
  return <section className="pane-chat relative flex min-h-0 flex-1 flex-col overflow-hidden">
    {feedback && <p className="px-3 text-xs text-[var(--muted)]" role="status">{feedback}</p>}
    <div ref={box} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-sm leading-relaxed [overflow-wrap:anywhere]"
      onScroll={({ currentTarget: el }) => {
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
        setScrolledUp(!follow.current);
      }}>
      {!feed.items.length && !pending.length && <p>Aún no hay mensajes.</p>}
      {feed.items.map(({ role, tools, calls, resultBytes, text }, i) => {
        if (tools) {
          const omitted = calls ? tools.reduce((sum, [, count]) => sum + count, 0) - calls.length : 0;
          const running = working && i === feed.items.length - 1;
          return <details key={i} open={running || undefined} className="max-w-[72ch] rounded-lg border border-ink-line px-3 py-1.5 text-xs text-[var(--muted)]">
            <summary className="cursor-pointer">
              <span aria-hidden className={running ? "text-[var(--warning)]" : "text-[var(--success)]"}>{running ? "◌" : "✓"}</span>
              {" ⚙ "}{toolSummary(tools)} · {running ? "en curso" : "terminado"}
            </summary>
            <ul className="space-y-1 py-1 pl-4 font-mono">
              {calls ? calls.map(({ name, detail, description, command }, index) =>
                <li key={index}>
                  <div className="flex min-w-0 items-baseline gap-2">
                  <span aria-hidden className={running && index === calls.length - 1 ? "text-[var(--warning)]" : "text-[var(--success)]"}>
                    {running && index === calls.length - 1 ? "◌" : "✓"}
                  </span>
                  <span aria-hidden>⚙</span><strong className="shrink-0">{name}</strong>
                  {detail && (command
                    ? <code className="pane-chat-code truncate" title={detail}>{detail}</code>
                    : <span className="truncate" title={detail}>{detail}</span>)}
                  </div>
                  {description && <p className="ml-6 break-words text-[var(--muted)]">descripción del agente: {description}</p>}
                </li>) : tools.map(([name, count]) => <li key={name}><strong>{name}</strong> ×{count}</li>)}
            </ul>
            {omitted > 0 && <p className="pl-4">{omitted} llamadas más</p>}
            {Boolean(resultBytes) && <p className="pl-4">{resultBytes} bytes de resultados</p>}
            {!calls && <p className="pl-4">argumentos ocultos</p>}
          </details>;
        }
        const user = role === "user";
        const bubble = user ? userBubble(text) : { text, from: undefined };
        const message = unwrapPaneMessage(bubble.text, user);
        if (!message.text.trim()) return null;
        return <div key={i} className={`w-fit max-w-[min(100%,72ch)] whitespace-pre-wrap ${user ? "pane-chat-user ml-auto rounded-xl px-3 py-2" : ""}`}>
          {bubble.from && <small className="block text-[var(--muted)]">de {bubble.from}</small>}
          {message.pasted && <small className="block text-[var(--muted)]">pegado</small>}
          {paneMarkdown(message.text, copy)}
          <button type="button" aria-label="Copiar mensaje" onClick={() => void copy(message.text)}
            className="mt-1 block text-xs text-[var(--muted)] hover:underline">copiar</button>
        </div>;
      })}
      {pending.map((text,i) => <div key={i} className="pane-chat-user ml-auto w-fit max-w-[min(100%,72ch)] rounded-xl px-3 py-2">
        {paneMarkdown(unwrapPaneMessage(text, true).text, copy)}
        <small className="text-[var(--muted)]">pendiente</small>
      </div>)}
      {working && <p className="text-xs text-[var(--warning)]" role="status">◌ trabajando…</p>}
    </div>
    {scrolledUp && <button type="button" onClick={jump} className="glass-pop absolute bottom-2 right-3 px-3 py-1 text-xs">↓ al final</button>}
  </section>;
}

export function usePaneChat(id: string, host?: string, working = false) {
  const key = "mt3k.chat." + JSON.stringify([host,id]);
  const [selected, select] = useState("");
  const [feed, setFeed] = useState<Feed & { key: string }>();
  const [pending, setPending] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const toggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const sync = () => {
      try { select(localStorage.getItem(key) ? key : ""); }
      catch { /* storage is optional */ }
    };
    sync();
    window.addEventListener("chat-mode", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("chat-mode", sync);
      window.removeEventListener("storage", sync);
    };
  }, [key]);
  const wanted = selected === key;
  useEffect(() => {
    setFeed(undefined);
    setPending([]);
    setStatus("");
    if (!wanted) return;
    const controller = new AbortController();
    let cursor = "";
    let timer: number;
    let delay = 1500;
    const poll = async () => {
      if (!document.hidden && toggleRef.current?.getClientRects().length) {
        const data = parseHistory(await getHistory(id, host, cursor, controller.signal));
        if (controller.signal.aborted) return;
        delay = pollDelay(delay, cursor, data?.cursor ?? "");
        if (!data) {
          setFeed(undefined);
          if (cursor) setPending([]);
          setStatus("Chat no disponible");
          cursor = "";
        } else {
          setStatus("");
          if (cursor !== data.cursor || data.reset) {
            const switched = !!cursor && data.reset;
            cursor = data.cursor;
            setFeed(prev => {
              const base = data.reset ? undefined : prev;
              return { ...base, ...data, key, items: mergeHistory(base?.items ?? [], data.items) };
            });
            setPending(prev => switched ? [] : reconcile(prev, data.items));
          }
        }
      }
      timer = window.setTimeout(poll, delay);
    };
    const sent = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d.paneId === id && d.host === host) setPending(prev => [...prev,d.text].slice(-50));
    };
    window.addEventListener("pane-sent",sent);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("pane-sent",sent);
    };
  }, [wanted,key,id,host]);
  // Selection starts polling. Keep the live terminal mounted and visible
  // until a validated response for this exact pane can replace it.
  const readyFeed = wanted && feed?.key === key ? feed : undefined;
  const active = !!readyFeed;
  const label = wanted ? "Cambiar a Terminal" : "Cambiar a Chat";
  const toggle = <>
    <button ref={toggleRef} type="button" aria-label={label} aria-pressed={wanted}
      title={wanted && !active ? status || "Cargando chat…" : label}
      className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg border transition focus-visible:ring-2 focus-visible:ring-accent ${wanted ? "border-accent/60 bg-accent/20 text-accent" : "border-ink-line text-white/70 hover:text-white"}`}
      onClick={e => {
        e.stopPropagation();
        try {
          if (wanted) localStorage.removeItem(key); else localStorage.setItem(key, "1");
          window.dispatchEvent(new Event("chat-mode"));
        } catch {
          select(wanted ? "" : key);
        }
      }}>
      {wanted ? <svg aria-hidden viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="5" width="18" height="14" rx="2" /><path d="m7 9 3 3-3 3m6 0h4" />
      </svg> : <svg aria-hidden viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" /><path d="M8 10h8m-8 3h5" />
      </svg>}
    </button>
    {active && <span role="img" tabIndex={0} className="grid h-6 w-5 shrink-0 place-items-center text-xs text-[var(--muted)]"
      title="El historial del chat puede tardar unos segundos en actualizarse"
      aria-label="El historial del chat puede tardar unos segundos en actualizarse">ⓘ</span>}
    {wanted && !active && <span className="sr-only" role="status">{status || "Cargando chat…"}</span>}
  </>;
  const view = readyFeed && <ChatView feed={readyFeed} pending={pending} working={working} />;
  return { active, toggle, view, metadata: readyFeed };
}
