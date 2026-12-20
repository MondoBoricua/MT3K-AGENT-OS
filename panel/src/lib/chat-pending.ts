type ToolCall = { name: string; detail?: string; description?: string; failed?: boolean; command?: boolean };
type Usage = Partial<Record<"inputTokens" | "outputTokens" | "costUsd" | "durationMs", number>>;
function readUsage(value: unknown): Usage | undefined {
  if (!value || typeof value !== "object") return;
  const usage: Usage = {};
  for (const key of ["inputTokens", "outputTokens", "costUsd", "durationMs"] as const) {
    const n = (value as Usage)[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) usage[key] = n;
  }
  return Object.keys(usage).length ? usage : undefined;
}
type Counts = [string, number][];
export type Item = { role: "assistant" | "user" | "tool" | "result"; text: string; name?: string; tools?: Counts; calls?: ToolCall[]; failed?: number; usage?: Usage; resultBytes?: number };
export function reconcile(pending: string[], items: Item[]) {
  const next = [...pending];
  for (const item of items) {
    if (item.role !== "user") continue;
    const i = next.findIndex(text => text.trim() === item.text.trim());
    if (i >= 0) next.splice(i, 1);
  }
  return next;
}

type History = {
  available: true; cursor: string; reset: boolean; items: Item[];
  model?: string; effort?: string; mode?: string;
};

export function parseHistory(value: unknown): History | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  if (data.available !== true || typeof data.reset !== "boolean" ||
      typeof data.cursor !== "string" || !data.cursor || data.cursor.length > 128 ||
      !Array.isArray(data.items) || data.items.length > 100) return null;
  const result: History = {available:true, cursor:data.cursor, reset:data.reset, items:[]};
  for (const key of ["model","effort","mode"] as const) {
    const label = data[key];
    if (typeof label === "string") result[key] = label.slice(0,100);
  }
  for (const item of data.items) {
    if (!item || typeof item !== "object" || typeof item.role !== "string" ||
        !["user","assistant","tool","result"].includes(item.role) ||
        typeof item.text !== "string" || (item.name !== undefined && typeof item.name !== "string")) return null;
    if (item.role === "tool" || item.role === "result") {
      // Older peers send one item per call or result. Never render their arguments.
      const tools = item.tools === undefined ? (item.role === "tool" ? [[item.name ?? "Herramienta",1]] : []) : item.tools;
      if (!Array.isArray(tools) || tools.length > 33) return null;
      const counts: Counts = [];
      for (const pair of tools) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
            !Number.isSafeInteger(pair[1]) || pair[1] < 1 || pair[1] > 2097152) return null;
        const safe = /^[a-zA-Z0-9_.:-]{1,80}$/.test(pair[0]) && !/sk-|bearer/i.test(pair[0]);
        counts.push([safe ? pair[0] : "Herramienta", pair[1]]);
      }
      const calls: ToolCall[] = [];
      if (Array.isArray(item.calls)) {
        for (const call of item.calls.slice(0, 100)) {
          if (!call || typeof call.name !== "string" || !/^[a-zA-Z0-9_.:-]{1,80}$/.test(call.name) || /sk-|bearer/i.test(call.name)) continue;
          const detail = typeof call.detail === "string" ? Array.from(call.detail).slice(0, 160).join("") : undefined;
          const description = call.command === true && typeof call.description === "string" ? Array.from(call.description).slice(0, 160).join("") : undefined;
          calls.push({ name: call.name, detail, description, ...(call.failed === true && {failed:true}), command: call.command === true });
        }
      }
      const resultBytes = Number.isSafeInteger(item.resultBytes) && item.resultBytes > 0 ? Number(item.resultBytes) : 0;
      const reportedFailures = Number.isSafeInteger(item.failed) && item.failed > 0 ? item.failed : 0;
      const failed = Math.min(counts.reduce((sum, [, n]) => sum + n, 0),
        Math.max(reportedFailures, calls.filter(call => call.failed).length));
      result.items.push({...(failed && {failed}), role:"tool", text:"", tools:counts, ...(calls.length && {calls}), ...(resultBytes && {resultBytes})});
    } else {
      const usage = item.role === "assistant" && readUsage(item.usage);
      result.items.push({...(usage && {usage}), role:item.role, text:item.text.slice(0,12000), name:item.name?.slice(0,80)});
    }
  }
  return result;
}

export function pollDelay(previous: number, cursor: string, next: string) {
  if (!next) return 4500;
  return cursor === next ? Math.min(previous * 2, 12000) : 1500;
}

export function mergeHistory(previous: Item[], incoming: Item[]): Item[] {
  const items = [...previous];
  for (const item of incoming) {
    const last = items[items.length - 1];
    if (last?.tools && item.tools) {
      const totals = new Map(last.tools);
      for (const [name, count] of item.tools) {
        const label = totals.size >= 32 && !totals.has(name) ? "Otras" : name;
        totals.set(label, (totals.get(label) ?? 0) + count);
      }
      const calls = [...last.calls ?? [], ...item.calls ?? []].slice(-100);
      const resultBytes = (last.resultBytes ?? 0) + (item.resultBytes ?? 0);
      const failed = (last.failed ?? 0) + (item.failed ?? 0);
      items[items.length - 1] = {...last, ...(failed && {failed}), tools:[...totals], ...(calls.length && {calls}), ...(resultBytes && {resultBytes})};
    } else items.push(item);
  }
  return items.slice(-100);
}

export function toolSummary(tools: Counts) {
  const total = tools.reduce((n,[,count]) => n + count,0);
  if (!total) return "Resultados de herramientas";
  const labels = tools.map(([name,count]) => count === 1 ? name : `${name} ×${count}`);
  return `${total} ${total === 1 ? "herramienta" : "herramientas"}: ${labels.join(", ")}`;
}

export function userBubble(text: string): {text: string; from?: string} {
  const match = /^<hc from="(t[0-9a-z]{1,8})">([\s\S]*)<\/hc>$/.exec(text);
  if (!match || /<\/?hc\b/.test(match[2])) return {text};
  return {text:match[2], from:match[1]};
}
