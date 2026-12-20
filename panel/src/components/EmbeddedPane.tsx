import { useEffect, useState } from "react";
import { agentKey, getAgents } from "../lib/api";
import { isAcpPane } from "../lib/acp-chat";
import { findEmbeddedAgent, type EmbedQuery } from "../lib/embed-query";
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
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      request?.abort();
    };
    const poll = async () => {
      if (document.hidden) return;
      const controller = new AbortController();
      request = controller;
      const next = await getAgents(controller.signal);
      if (controller.signal.aborted || document.hidden) return;
      if (next) setSnapshot(next);
      timer = setTimeout(poll, 3000);
    };
    const onVisibilityChange = () => {
      stop();
      void poll();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stop();
    };
  }, []);

  const agent = snapshot && findEmbeddedAgent(snapshot.agents, query);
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
        : snapshot ? "Esta terminal no está disponible. Si está en otra máquina, añade host=<id> a la dirección." : "Cargando terminal…"}
    </main>
  );
}
