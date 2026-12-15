export const ACP_PANE_PREFIX = "acp:";

export const isAcpPaneId = (id?: string | null): boolean =>
  typeof id === "string" && id.startsWith(ACP_PANE_PREFIX) && id.length > ACP_PANE_PREFIX.length;

export const isAcpPane = (p?: { backend?: string; paneId?: string } | null): boolean =>
  p?.backend === "acp" || isAcpPaneId(p?.paneId);

export const acpChatIdFromPaneId = (paneId: string): string =>
  isAcpPaneId(paneId) ? paneId.slice(ACP_PANE_PREFIX.length) : paneId;

/** Para chats ACP se exige una carpeta explícita o un proyecto seleccionado (nunca cae silenciosamente a "~"). */
export function resolveChatLaunchTarget(
  projectId: string,
  rawCwd: string,
): { projectId: string } | { cwd: string } | null {
  const proj = projectId.trim();
  if (proj) return { projectId: proj };
  const cwd = rawCwd.trim();
  if (cwd) return { cwd };
  return null;
}

export interface AcpConfigChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category: string;
  currentValue: string;
  options: readonly AcpConfigChoice[];
}

export interface AcpAskOption {
  id: string;
  label: string;
  kind?: string;
}

export type AcpChatEvent =
  | {
      type: "session";
      id?: string;
      agent?: string;
      alwaysApprove?: boolean;
      name?: string;
      version?: string;
      model?: string;
      mode?: string;
      effort?: string;
      cwd?: string;
      configOptions?: readonly AcpConfigOption[];
      ended?: boolean;
      resumable?: boolean;
      turnInProgress?: boolean;
      openPermissions?: number;
      ts?: number;
    }
  | { type: "title"; title: string; ts?: number }
  | { type: "user"; text: string; messageId?: string; ts?: number }
  | { type: "thought-delta"; text: string; messageId?: string; ts?: number }
  | { type: "message-delta"; messageId: string; text: string; ts?: number }
  | {
      type: "tool";
      id: string;
      title?: string;
      kind?: string;
      status?: string;
      command?: string;
      output?: string;
      ts?: number;
    }
  | { type: "ask"; id: string; title: string; options: readonly AcpAskOption[]; ts?: number }
  | { type: "ask-closed"; id: string; optionId?: string; cancelled?: boolean; ts?: number }
  | { type: "usage"; used: number; size: number; ts?: number }
  | { type: "turn"; state: "started" | "ended" | "failed"; stopReason?: string; message?: string; ts?: number }
  | { type: "agent-exit"; code?: number | null; signal?: string | null; resumable?: boolean; ts?: number };

export type ChatTimelineItem =
  | { kind: "user"; key: string; messageId?: string; text: string }
  | { kind: "thought"; key: string; messageId?: string; text: string }
  | { kind: "message"; key: string; messageId: string; text: string }
  | {
      kind: "tool";
      key: string;
      id: string;
      title: string;
      toolKind: string;
      status: string;
      command?: string;
      output?: string;
    }
  | {
      kind: "ask";
      key: string;
      id: string;
      title: string;
      options: readonly AcpAskOption[];
      closed: boolean;
      chosenOptionId?: string;
      cancelled?: boolean;
    }
  | { kind: "error"; key: string; message: string };

export interface ChatViewState {
  agentId: string;
  alwaysApprove: boolean;
  agentName: string;
  agentVersion: string;
  title: string;
  model: string;
  mode: string;
  effort: string;
  cwd: string;
  configOptions: readonly AcpConfigOption[];
  usage: { used: number; size: number } | null;
  turnActive: boolean;
  ended: boolean;
  resumable: boolean;
  openAsks: number;
  items: readonly ChatTimelineItem[];
  lastPreview: string;
}

export interface InitialChatDefaults {
  agentId?: string;
  agentName?: string;
  alwaysApprove?: boolean;
}

export function initialChatViewState(defaults?: InitialChatDefaults): ChatViewState {
  return {
    agentId: defaults?.agentId ?? "",
    alwaysApprove: defaults?.alwaysApprove ?? false,
    agentName: defaults?.agentName ?? "OpenCode",
    agentVersion: "",
    title: "",
    model: "—",
    mode: "—",
    effort: "—",
    cwd: "",
    configOptions: [],
    usage: null,
    turnActive: false,
    ended: false,
    resumable: false,
    openAsks: 0,
    items: [],
    lastPreview: "",
  };
}

/** Devuelve los agentes locales disponibles para abrir un chat ACP en este host. */
export function availableLocalChatAgents<T extends { id: string; host?: string; acpChat?: boolean }>(
  agents: readonly T[],
): T[] {
  return agents.filter((a) => !a.host && a.acpChat === true);
}

/** Mantiene `chatAgentId` sincronizado con la lista actual de agentes disponibles (sin fallback silencioso en launch). */
export function reconcileChatAgentId<T extends { id: string }>(
  currentId: string,
  availableTargets: readonly T[],
  fallbackId: string,
): string {
  if (availableTargets.some((t) => t.id === currentId)) return currentId;
  if (availableTargets.some((t) => t.id === fallbackId)) return fallbackId;
  return availableTargets[0]?.id ?? "";
}

/** Normaliza la respuesta de `/api/chat-start`: ausencia de `agent` equivale a `"opencode"` y detecta discrepancia. */
export function resolveStartedChatAgent(
  requestedAgentId: string,
  returnedChat: { agent?: string; alwaysApprove?: boolean },
): { actualAgent: string; alwaysApprove: boolean; mismatch: boolean } {
  const actualAgent = returnedChat.agent ?? "opencode";
  const alwaysApprove =
    typeof returnedChat.alwaysApprove === "boolean"
      ? returnedChat.alwaysApprove
      : actualAgent === "grok";
  return {
    actualAgent,
    alwaysApprove,
    mismatch: actualAgent !== requestedAgentId,
  };
}

/** Calcula el estado inicial de `always-approve` solo desde los metadatos reales del chat (nunca del id de fila). */
export function paneInitialAlwaysApprove(
  pane?: { agent?: string; alwaysApprove?: boolean } | null,
): boolean {
  if (typeof pane?.alwaysApprove === "boolean") return pane.alwaysApprove;
  return pane?.agent === "grok";
}

/** Busca la opción de esfuerzo/razonamiento compatible con OpenCode (`effort`) y Grok (`reasoning_effort`). */
export function findEffortConfigOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find(
    (o) => o.id === "effort" || o.id === "reasoning_effort" || o.category === "thought_level",
  );
}

function countOpenAsks(items: readonly ChatTimelineItem[]): number {
  let n = 0;
  for (const item of items) {
    if (item.kind === "ask" && !item.closed) n += 1;
  }
  return n;
}

function previewText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 160);
}

export function reduceChatEvent(state: ChatViewState, ev: AcpChatEvent): ChatViewState {
  switch (ev.type) {
    case "session": {
      const nextOpts = Array.isArray(ev.configOptions) ? ev.configOptions : state.configOptions;
      const nextEnded = typeof ev.ended === "boolean" ? ev.ended : state.ended;
      const nextTurnActive = nextEnded
        ? false
        : typeof ev.turnInProgress === "boolean"
          ? ev.turnInProgress
          : state.turnActive;
      const nextAgentId = ev.agent || state.agentId;
      const nextAlwaysApprove =
        typeof ev.alwaysApprove === "boolean"
          ? ev.alwaysApprove
          : ev.agent !== undefined
            ? ev.agent === "grok"
            : state.alwaysApprove;
      return {
        ...state,
        agentId: nextAgentId,
        alwaysApprove: nextAlwaysApprove,
        agentName: ev.name || state.agentName,
        agentVersion: ev.version ?? state.agentVersion,
        model: ev.model || state.model,
        mode: ev.mode || state.mode,
        effort: ev.effort || state.effort,
        cwd: ev.cwd ?? state.cwd,
        configOptions: nextOpts,
        ended: nextEnded,
        resumable: typeof ev.resumable === "boolean" ? ev.resumable : state.resumable,
        turnActive: nextTurnActive,
      };
    }

    case "title":
      return { ...state, title: ev.title };

    case "user": {
      const last = state.items[state.items.length - 1];
      if (ev.messageId && last && last.kind === "user" && last.messageId === ev.messageId) {
        const mergedText = last.text + ev.text;
        const nextItems = [...state.items.slice(0, -1), { ...last, text: mergedText }];
        return { ...state, items: nextItems, lastPreview: previewText(mergedText) || state.lastPreview };
      }
      const nextItem: ChatTimelineItem = {
        kind: "user",
        key: `user-${state.items.length}-${ev.messageId ?? ""}`,
        ...(ev.messageId ? { messageId: ev.messageId } : {}),
        text: ev.text,
      };
      return {
        ...state,
        items: [...state.items, nextItem],
        lastPreview: previewText(ev.text) || state.lastPreview,
      };
    }

    case "thought-delta": {
      const last = state.items[state.items.length - 1];
      if (last && last.kind === "thought" && (!ev.messageId || !last.messageId || last.messageId === ev.messageId)) {
        const nextItems = [
          ...state.items.slice(0, -1),
          { ...last, messageId: last.messageId ?? ev.messageId, text: last.text + ev.text },
        ];
        return { ...state, items: nextItems };
      }
      const nextItem: ChatTimelineItem = {
        kind: "thought",
        key: `thought-${state.items.length}-${ev.messageId ?? ""}`,
        ...(ev.messageId ? { messageId: ev.messageId } : {}),
        text: ev.text,
      };
      return { ...state, items: [...state.items, nextItem] };
    }

    case "message-delta": {
      const idx = state.items.findIndex((it) => it.kind === "message" && it.messageId === ev.messageId);
      if (idx >= 0) {
        const cur = state.items[idx] as Extract<ChatTimelineItem, { kind: "message" }>;
        const mergedText = cur.text + ev.text;
        const nextItems = [...state.items];
        nextItems[idx] = { ...cur, text: mergedText };
        return { ...state, items: nextItems, lastPreview: previewText(mergedText) || state.lastPreview };
      }
      const nextItem: ChatTimelineItem = {
        kind: "message",
        key: `msg-${ev.messageId}-${state.items.length}`,
        messageId: ev.messageId,
        text: ev.text,
      };
      return {
        ...state,
        items: [...state.items, nextItem],
        lastPreview: previewText(ev.text) || state.lastPreview,
      };
    }

    case "tool": {
      const idx = state.items.findIndex((it) => it.kind === "tool" && it.id === ev.id);
      if (idx >= 0) {
        const prev = state.items[idx] as Extract<ChatTimelineItem, { kind: "tool" }>;
        const updated: Extract<ChatTimelineItem, { kind: "tool" }> = {
          ...prev,
          title: ev.title || prev.title,
          toolKind: ev.kind || prev.toolKind,
          status: ev.status || prev.status,
          command: ev.command ?? prev.command,
          output: ev.output !== undefined ? ev.output : prev.output,
        };
        const nextItems = [...state.items];
        nextItems[idx] = updated;
        return { ...state, items: nextItems };
      }
      const nextItem: ChatTimelineItem = {
        kind: "tool",
        key: `tool-${ev.id}`,
        id: ev.id,
        title: ev.title || ev.id || "herramienta",
        toolKind: ev.kind || "other",
        status: ev.status || "pending",
        ...(ev.command !== undefined ? { command: ev.command } : {}),
        ...(ev.output !== undefined ? { output: ev.output } : {}),
      };
      return {
        ...state,
        items: [...state.items, nextItem],
        lastPreview: state.lastPreview || previewText(`${nextItem.title}${nextItem.command ? `: ${nextItem.command}` : ""}`),
      };
    }

    case "ask": {
      const idx = state.items.findIndex((it) => it.kind === "ask" && it.id === ev.id);
      const nextAsk: Extract<ChatTimelineItem, { kind: "ask" }> = {
        kind: "ask",
        key: `ask-${ev.id}`,
        id: ev.id,
        title: ev.title || "Permiso requerido",
        options: ev.options ?? [],
        closed: false,
      };
      const nextItems = idx >= 0 ? state.items.map((it, i) => (i === idx ? nextAsk : it)) : [...state.items, nextAsk];
      return { ...state, items: nextItems, openAsks: countOpenAsks(nextItems) };
    }

    case "ask-closed": {
      const nextItems = state.items.map((it) =>
        it.kind === "ask" && it.id === ev.id
          ? { ...it, closed: true, chosenOptionId: ev.optionId, cancelled: ev.cancelled }
          : it,
      );
      return { ...state, items: nextItems, openAsks: countOpenAsks(nextItems) };
    }

    case "usage":
      return { ...state, usage: { used: ev.used, size: ev.size } };

    case "turn": {
      if (ev.state === "started") {
        return { ...state, turnActive: true, ended: false };
      }
      if (ev.state === "ended") {
        return { ...state, turnActive: false };
      }
      const errItem: ChatTimelineItem = {
        kind: "error",
        key: `err-${state.items.length}`,
        message: ev.message || "Error desconocido",
      };
      return { ...state, turnActive: false, items: [...state.items, errItem] };
    }

    case "agent-exit":
      return {
        ...state,
        ended: true,
        turnActive: false,
        resumable: typeof ev.resumable === "boolean" ? ev.resumable : state.resumable,
      };

    default:
      return state;
  }
}

export type ChatBadgeTone = "emerald" | "amber" | "sky" | "muted" | "danger";

export function chatDisplayState(
  state: ChatViewState,
  connected: boolean,
): { label: string; tone: ChatBadgeTone } {
  if (state.ended) {
    return {
      label: state.resumable ? "terminado · se puede reanudar" : "terminado",
      tone: state.resumable ? "sky" : "muted",
    };
  }
  if (!connected) return { label: "reconectando…", tone: "danger" };
  if (state.openAsks > 0) return { label: "esperando permiso", tone: "amber" };
  if (state.turnActive) return { label: "trabajando", tone: "emerald" };
  return { label: "listo", tone: "muted" };
}

export type SafeMessageBlock =
  | { kind: "prose"; text: string }
  | { kind: "code"; lang: string; code: string };

/** Divide un mensaje en bloques de texto y bloques de código cercados (``` ... ```) sin generar HTML. */
export function parseSafeMessageBlocks(text: string): SafeMessageBlock[] {
  const blocks: SafeMessageBlock[] = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)(?:\r?\n```(?=[ \t]*(?:\r?\n|$))|$)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > cursor) {
      blocks.push({ kind: "prose", text: text.slice(cursor, match.index) });
    }
    blocks.push({ kind: "code", lang: match[1] || "", code: match[2] });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    blocks.push({ kind: "prose", text: text.slice(cursor) });
  }
  return blocks;
}

export type InlineSegment = { kind: "text"; text: string } | { kind: "code"; text: string };

/** Divide texto plano en segmentos de texto y código inline (`...`) sin usar HTML. */
export function parseInlineCodeSegments(text: string): InlineSegment[] {
  const out: InlineSegment[] = [];
  const parts = text.split(/(`[^`\n]+`)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
      out.push({ kind: "code", text: part.slice(1, -1) });
    } else {
      out.push({ kind: "text", text: part });
    }
  }
  return out;
}

const normalizeSearch = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Filtra opciones de modelo (500+ entradas) manteniendo siempre el modelo activo primero con búsqueda vacía. */
export function filterConfigChoices(
  choices: readonly AcpConfigChoice[],
  query: string,
  limit = 60,
  currentValue?: string,
): AcpConfigChoice[] {
  const terms = normalizeSearch(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) {
    if (!currentValue) return choices.slice(0, limit);
    const active = choices.find((c) => c.value === currentValue);
    if (!active) return choices.slice(0, limit);
    const out: AcpConfigChoice[] = [active];
    for (const c of choices) {
      if (out.length >= limit) break;
      if (c.value !== currentValue) out.push(c);
    }
    return out;
  }
  const hits: AcpConfigChoice[] = [];
  for (const c of choices) {
    const hay = normalizeSearch(`${c.name} ${c.value} ${c.description ?? ""}`);
    if (terms.every((t) => hay.includes(t))) {
      hits.push(c);
      if (hits.length >= limit) break;
    }
  }
  return hits;
}
