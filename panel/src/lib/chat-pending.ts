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
