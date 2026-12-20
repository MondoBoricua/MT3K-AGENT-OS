export type EmbedQuery = { paneId: string; host: string | null };

export function parseEmbedQuery(search: string): EmbedQuery | null {
  const params = new URLSearchParams(search);
  if (params.get("embed") !== "1") return null;
  return {
    paneId: params.get("pane")?.trim() ?? "",
    host: params.get("host")?.trim() || null,
  };
}

type AgentWithPanes = { host?: string; panes?: readonly { paneId: string }[] };

export function findEmbeddedAgent<T extends AgentWithPanes>(
  agents: readonly T[],
  query: EmbedQuery,
): T | undefined {
  const matching = agents.filter((agent) => agent.panes?.some((pane) => pane.paneId === query.paneId));
  const direct = matching.find((agent) => (agent.host || null) === query.host);
  if (direct || query.host) return direct;

  const federated = matching.filter((agent) => agent.host);
  return federated.length === 1 ? federated[0] : undefined;
}
