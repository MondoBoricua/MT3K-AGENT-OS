import { useEffect, useState } from "react";
import { agentKey, getAgents } from "../lib/api";
import { isAcpPane } from "../lib/acp-chat";
import type { EmbedQuery } from "../lib/embed-query";
import ChatView from "./ChatView";
import TerminalViewer from "./TerminalViewer";

type Props = {
  query: EmbedQuery;
  canType: boolean;
  onToast: (text: string, live: boolean, ms?: number) => void;
};

export default function EmbeddedPane({ query, canType, onToast }: Props) {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof getAgents>>>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const next = await getAgents();
      if (cancelled) return;
      if (next) setSnapshot(next);
      timer = setTimeout(poll, 3000);
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);

  const agent = snapshot?.agents.find((row) =>
    (row.host || null) === query.host && row.panes?.some((pane) => pane.paneId === query.paneId),
  );
  const pane = agent?.panes?.find((entry) => entry.paneId === query.paneId);
  if (agent && pane) {
    const key = JSON.stringify([agentKey(agent), pane.paneId]);
    return isAcpPane(pane)
      ? <ChatView key={key} agent={agent} pane={pane} hideCloseAction onToast={onToast} />
      : <TerminalViewer key={key} agent={agent} activePane={pane}
          herdrLive={snapshot?.herdrLive === true} canType={canType} onToast={onToast} />;
  }

  return (
    <main className="grid min-w-0 flex-1 place-items-center p-4 text-center font-mono text-sm text-white/75" role="status">
      {!query.paneId ? "Falta el identificador de la terminal."
        : snapshot ? "Esta terminal no está disponible." : "Cargando terminal…"}
    </main>
  );
}
