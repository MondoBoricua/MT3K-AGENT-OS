import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getHistory } from "../lib/api";
import { mergeHistory, toolSummary, userBubble, parseHistory, pollDelay, reconcile, type Item } from "../lib/chat-pending";

type Feed = { items: Item[]; model?: string; effort?: string; mode?: string };
function ChatView({ feed, pending }: { feed: Feed; pending: string[] }) {
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [feed, pending]);
  return <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div className="px-3 py-1 text-xs text-sky-200">
      {[feed.model, feed.effort, feed.mode].filter(Boolean).join(" · ")}
      <p className="text-white/65">El historial puede tardar unos segundos en mostrar mensajes completos.</p>
    </div>
    <div ref={box} className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-3 text-sm [overflow-wrap:anywhere]"
      onScroll={({ currentTarget: el }) => { follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40; }}>
      {!feed.items.length && !pending.length && <p>Aún no hay mensajes.</p>}
      {feed.items.map(({ role, tools, text }, i) => {
        if (tools) return <details key={i} className="text-xs text-sky-200">
          <summary className="cursor-pointer truncate">{toolSummary(tools)}</summary>
          {tools.map(([name,count]) => <p className="pl-4" key={name}>{name} ×{count}</p>)}
        </details>;
        const bubble = role === "user" ? userBubble(text) : null;
        return <div key={i} className={`w-fit max-w-[94%] whitespace-pre-wrap rounded-xl px-3 py-2 ${role === "user" ? "ml-auto bg-sky-500/25" : "bg-white/10"}`}>
          {bubble ? <>
            {bubble.from && <small className="block text-sky-200">de {bubble.from}</small>}
            {bubble.text}
          </> : text.split("```").map((s,j) => j%2
            ? <pre key={j} className="overflow-x-auto rounded bg-black/40 p-2 text-xs">{s}</pre> : s)}
        </div>;
      })}
      {pending.map((text,i) => <p key={i} className="ml-auto w-fit rounded-xl border border-sky-300/40 p-2">{text} · pendiente</p>)}
    </div>
  </section>;
}

export function usePaneChat(id: string, host?: string) {
  const key = "mt3k.chat." + JSON.stringify([host,id]);
  const [selected, select] = useState("");
  const [feed, setFeed] = useState<Feed & { key: string }>();
  const [pending, setPending] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sync = () => select(localStorage.getItem(key) ? key : "");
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
      if (!document.hidden && bar.current?.getClientRects().length) {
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
  const view = <>
    <div ref={bar} className="flex shrink-0 items-center gap-2 px-2 text-xs">
      {["Terminal","Chat"].map((label,i) => <button key={label} type="button" aria-pressed={wanted === !!i}
        className="rounded-lg px-3 py-2 text-white/70 aria-pressed:bg-sky-400/20 aria-pressed:text-sky-100"
        onClick={e => {
          e.stopPropagation();
          if (i) localStorage.setItem(key,"1"); else localStorage.removeItem(key);
          window.dispatchEvent(new Event("chat-mode"));
        }}>{label}</button>)}
      {wanted && !active && <span role="status">{status || "Cargando…"}</span>}
    </div>
    {readyFeed && <ChatView feed={readyFeed} pending={pending} />}
  </>;
  return { active, view };
}
