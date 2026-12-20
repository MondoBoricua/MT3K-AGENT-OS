import "../styles/pane-chat.css";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { paneMarkdown, unwrapPaneMessage } from "../lib/pane-markdown";
import { getHistory, getPane } from "../lib/api";
import { progressLabel, readPaneActivity, readPaneProgress, readPaneTail, type PaneProgress } from "../lib/pane-progress";
import { mergeHistory, userBubble, parseHistory, pollDelay, reconcile, type Item } from "../lib/chat-pending";

import { ChatIcon } from "../lib/chat-icon";

function StatusDot({ failed, running }: { failed?: boolean; running?: boolean }) {
  const state = failed ? "failed" : running ? "running" : "done";
  return <span className={`chat-dot ${state}`} role="img" aria-label={{done:"Terminada",failed:"Fallida",running:"En curso"}[state]}>
    {state !== "running" && <ChatIcon name={failed ? "cross" : "check"} />}
  </span>;
}

function resultSize(bytes: number) {
  if (bytes >= 1024 ** 3) return `${Math.round(bytes / 1024 ** 3)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function ToolGroup({ item, running }: { item: Item; running: boolean }) {
  const { tools = [], calls, failed, resultBytes } = item;
  const count = tools.reduce((sum, [, n]) => sum + n, 0);
  const lastDetail = calls?.filter(call => call.detail).pop()?.detail;
  return <details className="chat-tools" open={running || undefined}>
    <summary><StatusDot failed={Boolean(failed)} running={running} /><ChatIcon name="wrench" />
      {lastDetail && <code className="pane-chat-code chat-tools-last" title={lastDetail}>{lastDetail}</code>}
      <span>{count ? `${count} tool call${count === 1 ? "" : "s"}` : "Resultados"}{failed ? ` · ${failed} failed` : ""}</span><ChatIcon name="next" />
    </summary>
    <div className="chat-calls">
      {calls ? calls.map((call, i) => {
        const label = <><StatusDot failed={call.failed} running={running && i === calls.length - 1} />
          <ChatIcon name={call.command ? "shell" : "wrench"} /><strong>{call.name}</strong></>;
        return call.detail || call.description ? <details key={i} className="chat-call">
          <summary>{label}<code className={call.command ? "pane-chat-code" : ""}>{call.detail}</code><ChatIcon name="next" /></summary>
          <div>{call.detail && <p title={call.detail}>{call.detail}</p>}{call.description && <p title={call.description}>Descripción del agente: {call.description}</p>}</div>
        </details> : <div key={i} className="chat-call-label">{label}</div>;
      }) : tools.map(([name, n]) => <div key={name} className="chat-call-label"><ChatIcon name="wrench" /><strong>{name}</strong> ×{n}</div>)}
      {!calls && <p>argumentos ocultos</p>}
      {calls && count > calls.length && <p>{count - calls.length} llamadas más</p>}
      {!!resultBytes && <p>{resultSize(resultBytes)} de resultados</p>}
    </div>
  </details>;
}

function usageLine(usage: Item["usage"]) {
  if (!usage) return "";
  return [usage.inputTokens != null && `${usage.inputTokens} in`, usage.outputTokens != null && `${usage.outputTokens} out`,
    usage.costUsd != null && `$${usage.costUsd}`, usage.durationMs != null && `${usage.durationMs / 1000}s`].filter(Boolean).join(" · ");
}

type Feed = { items: Item[]; model?: string; effort?: string; mode?: string };
const PROGRESS_POLL_MS = 3000;
const KEY_REREAD_MS = [300, 900];

/** While the agent works, reads its status line off the screen every few seconds. */
function usePaneProgress(id: string, host: string | undefined, enabled: boolean) {
  const [progress, setProgress] = useState<PaneProgress & { activity?: string[]; tail?: string[] }>();
  useEffect(() => {
    setProgress(undefined);
    if (!enabled) return;
    let cancelled = false;
    const read = () => void getPane(id, host, true).then(result => {
      if (!cancelled && result?.ok) setProgress({ ...readPaneProgress(result.content), activity: readPaneActivity(result.content), tail: readPaneTail(result.content) });
    }).catch(() => { /* the pill falls back to its plain label */ });
    read();
    const timer = setInterval(read, PROGRESS_POLL_MS);
    // After a key the selection moves on screen: read again right away instead of waiting for the next tick.
    const soon: number[] = [];
    const onKey = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.paneId !== id || detail?.host !== host) return;
      for (const delay of KEY_REREAD_MS) soon.push(window.setTimeout(read, delay));
    };
    window.addEventListener("pane-key", onKey);
    return () => { cancelled = true; clearInterval(timer); soon.forEach(clearTimeout); window.removeEventListener("pane-key", onKey); };
  }, [id, host, enabled]);
  return progress;
}

function ChatView({ feed, pending, sent, working, blocked, progress, onSteer }: { feed: Feed; pending: string[]; sent: string[]; working: boolean; blocked: boolean; progress?: PaneProgress & { activity?: string[]; tail?: string[] }; onSteer?: () => void }) {
  const [activityOpen, setActivityOpen] = useState(false);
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
  return <section className="pane-chat font-mono relative flex min-h-0 flex-1 flex-col overflow-hidden">
    {feedback && <p className="px-3 text-xs text-[var(--muted)]" role="status">{feedback}</p>}
    <div ref={box} className="chat-scroll"
      onScroll={({ currentTarget: el }) => {
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
        setScrolledUp(!follow.current);
      }}>
      <div className="chat-column">
      {!feed.items.length && !pending.length && <p>Aún no hay mensajes.</p>}
      {feed.items.map((item, i) => {
        const {role, text} = item;
        if (item.tools) return <ToolGroup key={i} item={item} running={working && i === feed.items.length - 1} />;
        const user = role === "user";
        const bubble = user ? userBubble(text) : { text, from: undefined };
        const message = unwrapPaneMessage(bubble.text, user);
        if (!message.text.trim()) return null;
        const sentHere = user && sent.includes(text.trim());
        return <Fragment key={i}><div className={user ? `pane-chat-user${sentHere ? " chat-queued" : ""}` : "chat-answer"}>
          {bubble.from && <small className="block text-[var(--muted)]">de {bubble.from}</small>}
          {message.pasted && <small className="block text-[var(--muted)]">pegado</small>}
          <div className="chat-prose">{paneMarkdown(message.text, copy)}</div>
          <div className="chat-actions">
            {usageLine(item.usage)}
            <button type="button" aria-label="Copiar mensaje" onClick={() => void copy(message.text)}><ChatIcon name="copy" /></button>
          </div>
        </div>{sentHere && <small className="chat-queued-note">Leído por el agente</small>}</Fragment>;
      })}
      {pending.map((text,i) => <Fragment key={i}><div className="pane-chat-user chat-queued">
        {paneMarkdown(unwrapPaneMessage(text, true).text, copy)}
      </div><small className="chat-queued-note">En cola{working && onSteer && i === 0 && <button type="button" className="chat-steer"
        title="Enviar lo encolado ahora, sin esperar a que termine" onClick={onSteer}>↳ Steer</button>}</small></Fragment>)}
      </div>
    </div>
    {working && activityOpen && Boolean(progress?.activity?.length) && <pre id="chat-activity" className="chat-activity" aria-label="Lo que muestra la terminal">{progress?.activity?.join("\n")}</pre>}
    {blocked && <>
      <p className="chat-blocked-note" role="status">⏳ La sesión espera tu respuesta. Contesta con las teclas de abajo.</p>
      {Boolean(progress?.tail?.length) && <pre className="chat-activity chat-blocked-screen" aria-label="Lo que pregunta la terminal">{progress?.tail?.join("\n")}</pre>}
    </>}
    {working && <button type="button" className="chat-working" aria-expanded={activityOpen} aria-controls="chat-activity"
      title={activityOpen ? "Ocultar lo que hace la sesión" : "Ver lo que hace la sesión"} onClick={() => setActivityOpen(open => !open)}>
      <StatusDot running /><span role="status">{progressLabel(progress)}</span><ChatIcon name={activityOpen ? "down" : "next"} />
    </button>}
    {scrolledUp && <button type="button" onClick={jump} className="chat-jump" aria-label="Ir al último mensaje"><ChatIcon name="down" /></button>}
  </section>;
}

export function usePaneChat(id: string, host?: string, working = false, onSteer?: () => void, blocked = false) {
  const key = "mt3k.chat." + JSON.stringify([host,id]);
  const [selected, select] = useState("");
  const [feed, setFeed] = useState<Feed & { key: string }>();
  const [pending, setPending] = useState<string[]>([]);
  const [sent, setSent] = useState<string[]>([]); // messages typed here this visit: they keep the dashed "read" look once they land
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
    setSent([]);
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
      if (d.paneId !== id || d.host !== host) return;
      setPending(prev => [...prev,d.text].slice(-50));
      setSent(prev => [...prev, String(d.text).trim()].slice(-50));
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
  const progress = usePaneProgress(id, host, active && (working || blocked));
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
        <rect x="3" y="5" width="18" height="14" rx="2" /><path d="m7 9 3 3-3 3" /><path className="chat-cursor-blink" d="M13 15h4" />
      </svg> : <svg aria-hidden viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" /><path d="M8 10h8m-8 3h5" />
      </svg>}
    </button>
    {wanted && !active && <span className="sr-only" role="status">{status || "Cargando chat…"}</span>}
  </>;
  const view = readyFeed && <ChatView feed={readyFeed} pending={pending} sent={sent} working={working} blocked={blocked && !working} progress={progress} onSteer={onSteer} />;
  return { active, toggle, view, metadata: readyFeed };
}
