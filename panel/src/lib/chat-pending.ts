export type Item = { role: "assistant" | "user" | "tool" | "result"; text: string; name?: string };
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
    result.items.push({role:item.role, text:item.text.slice(0,12000), name:item.name?.slice(0,80)});
  }
  return result;
}

export function pollDelay(previous: number, cursor: string, next: string) {
  if (!next) return 4500;
  return cursor === next ? Math.min(previous * 2, 12000) : 1500;
}
