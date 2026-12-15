import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentRow, PaneRef } from "../lib/api";
import {
  answerAcpPermission,
  cancelAcpChat,
  closeAcpChat,
  resumeAcpChat,
  sendAcpPrompt,
  setAcpConfig,
} from "../lib/api";
import {
  acpChatIdFromPaneId,
  chatDisplayState,
  filterConfigChoices,
  findEffortConfigOption,
  paneInitialAlwaysApprove,
  parseInlineCodeSegments,
  parseSafeMessageBlocks,
  type AcpConfigOption,
  type ChatBadgeTone,
  type ChatTimelineItem,
} from "../lib/acp-chat";
import { useAcpChatStream } from "../lib/use-acp-chat";
import { KILL_CONFIRM_ACP } from "../lib/herdr-pane";
import AgentLogo from "./AgentLogo";
import { AlwaysApproveBadge, ChatBadge } from "./ChatBadge";

type Props = {
  agent: AgentRow;
  pane: PaneRef;
  onExpand?: () => void;
  onClosed?: () => void;
  onToast?: (text: string, live: boolean, ms?: number) => void;
  /** En la hoja fullscreen, el cierre/salida ya vive en el header superior del sheet */
  hideCloseAction?: boolean;
};

const PILL_CLS: Record<ChatBadgeTone, string> = {
  emerald: "border-emerald-400/35 bg-emerald-400/15 text-emerald-200",
  amber: "border-amber-400/45 bg-amber-400/20 text-amber-200",
  sky: "border-sky-400/40 bg-sky-400/15 text-sky-200",
  danger: "border-red-400/40 bg-red-400/15 text-red-200",
  muted: "border-white/15 bg-white/[0.06] text-white/75",
};

function toolIcon(kind: string): string {
  switch (kind) {
    case "execute":
      return "⚙️";
    case "read":
      return "📄";
    case "write":
    case "edit":
      return "✏️";
    case "search":
      return "🔍";
    default:
      return "🔧";
  }
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** Render seguro de prosa con `código inline` y saltos de línea (nunca dangerouslySetInnerHTML). */
function SafeInlineProse({ text }: { text: string }) {
  const segs = useMemo(() => parseInlineCodeSegments(text), [text]);
  return (
    <>
      {segs.map((seg, i) =>
        seg.kind === "code" ? (
          <code
            key={i}
            className="rounded bg-black/45 px-1.5 py-0.5 font-mono text-[0.9em] text-amber-100"
          >
            {seg.text}
          </code>
        ) : (
          <span key={i} className="whitespace-pre-wrap break-words">
            {seg.text}
          </span>
        ),
      )}
    </>
  );
}

/** Render seguro de mensajes del agente: texto plano + código inline + bloques ``` como <pre>. */
function SafeAgentMessage({ text }: { text: string }) {
  const blocks = useMemo(() => parseSafeMessageBlocks(text), [text]);
  return (
    <div className="flex flex-col gap-2 text-sm leading-relaxed text-white/95">
      {blocks.map((block, i) =>
        block.kind === "code" ? (
          <div key={i} className="glass-well overflow-hidden rounded-xl border border-white/10">
            {block.lang && (
              <div className="border-b border-white/10 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-white/55">
                {block.lang}
              </div>
            )}
            <pre className="overflow-x-auto p-3 font-mono text-xs leading-snug text-white/90">
              <code>{block.code}</code>
            </pre>
          </div>
        ) : (
          <div key={i} className="break-words">
            <SafeInlineProse text={block.text} />
          </div>
        ),
      )}
    </div>
  );
}

/** Selector buscable para listas grandes de modelos (500+ entradas sin renderizar 500 botones). */
function ModelPicker({
  option,
  currentValue,
  disabled,
  onSelect,
}: {
  option: AcpConfigOption;
  currentValue: string;
  disabled: boolean;
  onSelect: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const currentChoice = useMemo(
    () => option.options.find((o) => o.value === currentValue),
    [option.options, currentValue],
  );
  const filtered = useMemo(
    () => filterConfigChoices(option.options, query, 60, currentValue),
    [option.options, query, currentValue],
  );

  useEffect(() => {
    if (!open) return;
    setTimeout(() => inputRef.current?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClickOutside);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClickOutside);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative min-w-0 max-w-full">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Modelo: ${currentChoice?.name ?? currentValue}`}
        title={currentValue}
        onClick={() => {
          setQuery("");
          setOpen((v) => !v);
        }}
        className="glass-chip flex max-w-[220px] items-center gap-1.5 px-2.5 py-1 font-mono text-[11px] text-white/85 transition hover:border-accent/50 hover:text-white disabled:opacity-45 sm:max-w-[280px]"
      >
        <span className="truncate">{currentChoice?.name ?? currentValue}</span>
        <span aria-hidden className="shrink-0 text-[10px] text-white/50">▾</span>
      </button>
      {open && (
        <div className="glass-pop glass-solid absolute left-0 top-full z-50 mt-1 flex w-[min(340px,calc(100vw-2rem))] flex-col gap-1.5 rounded-2xl p-2 shadow-2xl">
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Buscar modelo"
            placeholder={`Buscar entre ${option.options.length} modelos…`}
            className="glass-field w-full px-2.5 py-1.5 text-base text-white placeholder:text-white/50 sm:text-xs"
          />
          <div className="px-1 font-mono text-[10px] text-white/50">
            {query.trim()
              ? `${filtered.length} coincidencia${filtered.length === 1 ? "" : "s"}`
              : `Mostrando ${filtered.length} de ${option.options.length}`}
          </div>
          <ul
            role="listbox"
            aria-label="Modelos disponibles"
            className="max-h-60 overflow-y-auto overscroll-contain pr-0.5"
          >
            {filtered.length === 0 && (
              <li className="px-2 py-2 font-mono text-xs text-white/55">Sin coincidencias</li>
            )}
            {filtered.map((choice) => {
              const selected = choice.value === currentValue;
              return (
                <li key={choice.value} role="option" aria-selected={selected}>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      if (choice.value !== currentValue) onSelect(choice.value);
                    }}
                    className={`flex w-full flex-col rounded-lg px-2 py-1.5 text-left font-mono text-[11px] transition ${
                      selected
                        ? "bg-accent/25 text-white"
                        : "text-white/80 hover:bg-white/10 hover:text-white"
                    }`}
                  >
                    <span className="truncate font-medium">{choice.name}</span>
                    {choice.name !== choice.value && (
                      <span className="truncate text-[10px] text-white/45">{choice.value}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export default function ChatView({ agent, pane, onExpand, onClosed, onToast, hideCloseAction }: Props) {
  const chatId = acpChatIdFromPaneId(pane.paneId);
  const host = agent.host;
  const initialAlwaysApprove = paneInitialAlwaysApprove(pane);
  const { state, connected, resetTimeline } = useAcpChatStream({
    chatId,
    host,
    enabled: true,
    defaults: { agentId: pane.agent ?? "", agentName: agent.name, alwaysApprove: initialAlwaysApprove },
  });

  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeErr, setResumeErr] = useState<string | null>(null);
  const [configBusy, setConfigBusy] = useState(false);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const [scrolledUp, setScrolledUp] = useState(false);

  const logRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const autoResumedFor = useRef<string | null>(null);

  useEffect(() => {
    setInput("");
    setResumeErr(null);
    setResuming(false);
    stickToBottom.current = true;
    setScrolledUp(false);
    autoResumedFor.current = null;
  }, [chatId, host]);

  // Auto-reanudar una vez al abrir un chat terminado que viene de un reinicio del servidor
  const triggerResume = async () => {
    if (resuming) return;
    setResuming(true);
    setResumeErr(null);
    resetTimeline();
    const r = await resumeAcpChat(chatId, host);
    setResuming(false);
    if (r?.ok) {
      window.dispatchEvent(new Event("mt3k:refresh-change"));
    } else {
      const msg = r?.err || "no se pudo reanudar el chat";
      setResumeErr(msg);
      onToast?.(`error: ${msg}`, false);
    }
  };

  useEffect(() => {
    if (!state.ended || !state.resumable || resuming) return;
    const key = `${host ?? "local"}|${chatId}`;
    if (autoResumedFor.current === key) return;
    autoResumedFor.current = key;
    void triggerResume();
  }, [state.ended, state.resumable, chatId, host]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-scroll cuando llegan mensajes nuevos si el usuario sigue abajo
  useEffect(() => {
    const el = logRef.current;
    if (el && stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [state.items]);

  const onLogScroll = () => {
    const el = logRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
    stickToBottom.current = atBottom;
    setScrolledUp((prev) => (prev === !atBottom ? prev : !atBottom));
  };

  const jumpToBottom = () => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickToBottom.current = true;
    setScrolledUp(false);
  };

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending || state.turnActive || state.ended) return;
    setSending(true);
    const r = await sendAcpPrompt(chatId, text, host);
    setSending(false);
    if (r?.ok) {
      setInput("");
      stickToBottom.current = true;
      setScrolledUp(false);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo enviar el mensaje", false);
    }
  };

  const handleCancel = async () => {
    const r = await cancelAcpChat(chatId, host);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo detener el turno", false);
  };

  const handlePermission = async (requestId: string, optionId: string) => {
    if (permBusyId) return;
    setPermBusyId(requestId);
    const r = await answerAcpPermission(chatId, requestId, optionId, host);
    setPermBusyId(null);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo responder el permiso", false);
  };

  const handleConfig = async (configId: "model" | "mode" | "effort" | "reasoning_effort", value: string) => {
    if (configBusy || state.turnActive || state.ended) return;
    setConfigBusy(true);
    const r = await setAcpConfig(chatId, configId, value, host);
    setConfigBusy(false);
    if (!r?.ok) onToast?.(r?.err ? `error: ${r.err}` : "no se pudo cambiar la configuración", false);
  };

  const handleCloseChat = async () => {
    if (!window.confirm(KILL_CONFIRM_ACP)) return;
    const r = await closeAcpChat(chatId, host);
    if (r?.ok) {
      window.dispatchEvent(new Event("mt3k:refresh-change"));
      onToast?.("chat cerrado", false);
      onClosed?.();
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo cerrar el chat", false);
    }
  };

  const badge = resuming
    ? { label: "reanudando…", tone: "sky" as ChatBadgeTone }
    : chatDisplayState(state, connected);
  const modelOpt = state.configOptions.find((o) => o.id === "model");
  const modeOpt = state.configOptions.find((o) => o.id === "mode");
  const effortOpt = findEffortConfigOption(state.configOptions);
  const isAlwaysApprove = state.alwaysApprove;
  const displayAgentName = state.agentName || agent.name;
  const pct =
    state.usage && state.usage.size > 0
      ? Math.min(100, Math.round((state.usage.used / state.usage.size) * 100))
      : 0;
  const configDisabled = configBusy || state.turnActive || state.ended || resuming;
  const displayTitle = state.title || pane.name || "";
  const displayCwd = state.cwd || pane.cwd;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden">
      {/* Encabezado del chat: agente, título, estado, cwd, medidor de contexto y selectores */}
      <header className="glass-chrome relative z-10 shrink-0 rounded-2xl px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AgentLogo id={agent.id} logo={agent.logo} online={agent.online} className="h-4 w-4 shrink-0" />
            <strong className="truncate font-mono text-xs text-white">
              {displayAgentName}
              {state.agentVersion ? ` ${state.agentVersion}` : ""}
            </strong>
            <ChatBadge />
            {isAlwaysApprove && <AlwaysApproveBadge />}
            {displayTitle && (
              <span className="min-w-0 truncate text-xs text-white/80" title={displayTitle}>
                · {displayTitle}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={`rounded-full border px-2 py-0.5 font-mono text-[11px] ${PILL_CLS[badge.tone]}`}>
              {badge.label}
            </span>
            {onExpand && (
              <button
                type="button"
                onClick={onExpand}
                aria-label="Expandir chat a pantalla completa"
                title="ampliar a pantalla completa"
                className="glass-chip px-2 py-1 font-mono text-[11px] text-white/75 transition hover:border-accent/50 hover:text-accent"
              >
                ⤢
              </button>
            )}
            {!hideCloseAction && (
              <button
                type="button"
                onClick={() => void handleCloseChat()}
                aria-label="Cerrar chat"
                title="cerrar este chat"
                className="rounded-lg border border-red-400/25 px-2 py-1 font-mono text-[11px] text-red-300/80 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200"
              >
                ⏻ cerrar
              </button>
            )}
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
          <span className="max-w-full truncate font-mono text-white/60" title={displayCwd}>
            📁 {displayCwd}
          </span>

          {modelOpt && modelOpt.options.length > 0 ? (
            <ModelPicker
              option={modelOpt}
              currentValue={modelOpt.currentValue || state.model}
              disabled={configDisabled}
              onSelect={(v) => void handleConfig("model", v)}
            />
          ) : state.model !== "—" ? (
            <span className="glass-chip truncate px-2 py-0.5 font-mono text-white/70">{state.model}</span>
          ) : null}

          {modeOpt && modeOpt.options.length > 0 ? (
            <select
              aria-label="Modo de sesión"
              value={modeOpt.currentValue || state.mode}
              disabled={configDisabled}
              onChange={(e) => void handleConfig("mode", e.target.value)}
              className="px-2 py-1 font-mono text-[11px] text-white/85 disabled:opacity-45"
            >
              {modeOpt.options.map((o) => (
                <option key={o.value} value={o.value}>
                  modo: {o.name}
                </option>
              ))}
            </select>
          ) : state.mode !== "—" ? (
            <span className="glass-chip px-2 py-0.5 font-mono text-white/70">modo: {state.mode}</span>
          ) : null}

          {effortOpt && effortOpt.options.length > 0 && (
            <select
              aria-label="Nivel de esfuerzo"
              value={effortOpt.currentValue || state.effort}
              disabled={configDisabled}
              onChange={(e) =>
                void handleConfig(
                  effortOpt.id === "reasoning_effort" ? "reasoning_effort" : "effort",
                  e.target.value,
                )
              }
              className="px-2 py-1 font-mono text-[11px] text-white/85 disabled:opacity-45"
            >
              {effortOpt.options.map((o) => (
                <option key={o.value} value={o.value}>
                  esfuerzo: {o.name}
                </option>
              ))}
            </select>
          )}

          {state.usage && (
            <div className="ml-auto flex min-w-[110px] items-center gap-2 font-mono text-[10px] text-white/60">
              <div className="glass-meter w-16 text-accent" title={`Contexto: ${state.usage.used} / ${state.usage.size}`}>
                <i style={{ width: `${pct}%` }} />
              </div>
              <span className="tabular-nums">
                {fmtTokens(state.usage.used)} / {fmtTokens(state.usage.size)}
              </span>
            </div>
          )}
        </div>
      </header>

      {/* Registro de conversación (aria-live polite) con scroll propio y margen bajo el header */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-white/10 bg-black/20">
        <div
          ref={logRef}
          onScroll={onLogScroll}
          role="log"
          aria-live="polite"
          aria-relevant="additions text"
          aria-label="Conversación del chat"
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 py-3 sm:px-4 sm:py-4"
        >
          {state.ended && state.resumable && (
            <div className="glass flex flex-wrap items-center justify-between gap-2 border-sky-400/35 px-3 py-2.5 text-xs text-sky-100">
              <span>
                {resuming
                  ? `Reanudando conversación previa con ${displayAgentName}…`
                  : resumeErr
                    ? `Sesión terminada (${resumeErr}).`
                    : "Esta sesión terminó al reiniciar el servidor y se puede reanudar."}
              </span>
              <button
                type="button"
                disabled={resuming}
                onClick={() => void triggerResume()}
                className="rounded-xl border border-sky-400/45 bg-sky-400/20 px-3 py-1.5 font-mono text-xs font-medium text-sky-100 transition hover:bg-sky-400/30 disabled:opacity-45"
              >
                {resuming ? "Reanudando…" : "↻ Reanudar chat"}
              </button>
            </div>
          )}

          {state.items.length === 0 && !resuming && !state.ended && (
            <div className="my-auto py-8 text-center font-mono text-xs text-white/50">
              Escribe un mensaje para comenzar a trabajar en {displayCwd}.
            </div>
          )}

          {state.items.map((item: ChatTimelineItem) => {
            if (item.kind === "user") {
              return (
                <div
                  key={item.key}
                  className="max-w-[92%] self-end whitespace-pre-wrap break-words rounded-2xl rounded-br-sm border border-violet-300/25 bg-violet-500/25 px-3.5 py-2.5 text-sm text-white shadow-sm sm:max-w-[80%]"
                >
                  {item.text}
                </div>
              );
            }

            if (item.kind === "thought") {
              return (
                <details
                  key={item.key}
                  className="glass max-w-[94%] self-start rounded-xl px-3 py-2 text-xs text-white/70 sm:max-w-[85%]"
                >
                  <summary className="cursor-pointer select-none font-mono text-[11px] text-white/60 hover:text-white/85">
                    Pensando…
                  </summary>
                  <div className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-white/75">
                    {item.text}
                  </div>
                </details>
              );
            }

            if (item.kind === "tool") {
              return (
                <article
                  key={item.key}
                  className="glass max-w-[96%] self-start rounded-2xl px-3 py-2.5 text-xs sm:max-w-[88%]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span aria-hidden className="text-sm">{toolIcon(item.toolKind)}</span>
                    <strong className="font-mono text-xs text-white">{item.title}</strong>
                    <span className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] uppercase text-white/65">
                      {item.status}
                    </span>
                  </div>
                  {item.command && (
                    <div className="mt-1.5 break-all font-mono text-[11px] text-sky-200/90">
                      {item.command}
                    </div>
                  )}
                  {item.output !== undefined && item.output !== "" && (
                    <details className="mt-2">
                      <summary className="cursor-pointer select-none font-mono text-[11px] text-white/60 hover:text-white/85">
                        Salida
                      </summary>
                      <pre className="glass-well mt-1.5 max-h-64 overflow-auto p-2.5 font-mono text-[11px] leading-snug text-white/85">
                        <code>{item.output}</code>
                      </pre>
                    </details>
                  )}
                </article>
              );
            }

            if (item.kind === "ask") {
              return (
                <div
                  key={item.key}
                  className="glass max-w-[96%] self-start rounded-2xl border border-amber-400/45 bg-amber-400/10 px-3.5 py-3 text-xs sm:max-w-[88%]"
                >
                  <p className="font-medium text-amber-100">{item.title}</p>
                  {item.closed ? (
                    <p className="mt-1.5 font-mono text-[11px] text-white/65">
                      {item.cancelled
                        ? "Permiso cancelado"
                        : `Respondido: ${item.options.find((o) => o.id === item.chosenOptionId)?.label ?? item.chosenOptionId ?? "ok"}`}
                    </p>
                  ) : (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {item.options.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={permBusyId === item.id}
                          aria-label={`${opt.label} (${item.title})`}
                          onClick={() => void handlePermission(item.id, opt.id)}
                          className="min-h-9 rounded-xl border border-amber-300/35 bg-white/10 px-3 py-1.5 font-mono text-xs text-white transition hover:border-amber-300/70 hover:bg-amber-400/20 disabled:opacity-45"
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            }

            if (item.kind === "error") {
              return (
                <div
                  key={item.key}
                  role="alert"
                  className="max-w-[94%] self-start rounded-2xl border border-red-400/40 bg-red-500/15 px-3.5 py-2.5 font-mono text-xs text-red-100"
                >
                  Error: {item.message}
                </div>
              );
            }

            return (
              <div
                key={item.key}
                className="glass max-w-[94%] self-start rounded-2xl rounded-bl-sm px-3.5 py-2.5 sm:max-w-[85%]"
              >
                <SafeAgentMessage text={item.text} />
              </div>
            );
          })}
        </div>

        {scrolledUp && (
          <button
            type="button"
            onClick={jumpToBottom}
            aria-label="Ir al final de la conversación"
            className="glass-chip absolute bottom-2 right-2 px-3 py-1.5 font-mono text-xs text-sky-200 shadow-lg"
          >
            ↓ al final
          </button>
        )}
      </div>

      {/* Compositor de chat (sin KeyStrip ni xterm) */}
      <footer className="glass-chrome shrink-0 rounded-2xl p-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            rows={2}
            disabled={state.ended || resuming}
            aria-label={`Mensaje para el chat de ${displayAgentName}`}
            placeholder={
              state.ended
                ? "Chat terminado — reanúdalo para seguir escribiendo"
                : "Escribe un mensaje… (Enter envía, Shift+Enter nueva línea)"
            }
            className="glass-field min-h-[44px] max-h-36 min-w-0 flex-1 resize-y px-3 py-2 text-base text-white placeholder:text-white/50 disabled:opacity-45 sm:text-sm"
          />
          <div className="flex shrink-0 gap-2">
            {state.turnActive ? (
              <button
                type="button"
                onClick={() => void handleCancel()}
                aria-label="Detener generación actual"
                className="min-h-10 flex-1 rounded-xl border border-amber-400/45 bg-amber-400/20 px-4 py-2 font-mono text-xs font-semibold text-amber-100 transition hover:bg-amber-400/30 sm:flex-none"
              >
                ■ Detener
              </button>
            ) : (
              <button
                type="button"
                disabled={!input.trim() || sending || state.ended || resuming}
                onClick={() => void handleSend()}
                aria-label="Enviar mensaje"
                className="agent-send min-h-10 flex-1 px-4 py-2 text-sm font-medium transition disabled:opacity-45 sm:flex-none"
              >
                {sending ? "Enviando…" : "Enviar"}
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
