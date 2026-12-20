export type EmbedQuery = { paneId: string; host: string | null };

export function parseEmbedQuery(search: string): EmbedQuery | null {
  const params = new URLSearchParams(search);
  if (params.get("embed") !== "1") return null;
  return {
    paneId: params.get("pane")?.trim() ?? "",
    host: params.get("host")?.trim() || null,
  };
}
