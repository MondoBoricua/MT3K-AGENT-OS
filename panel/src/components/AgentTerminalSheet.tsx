import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentRow, PaneRef } from "../lib/api";
import { sendToPane, launchAgent, startAcpChat, sendAcpPrompt, resumableFor, killPane, getToken, isDeviceToken, getHosts, setPaneLabel, webStart, webRestart, webStop, agentKey, type FedHost } from "../lib/api";
import { HERDR_UNAVAILABLE_TITLE, KILL_CONFIRM_HERDR_FOREIGN, isHerdrPane, isHerdrPaneId, killPlan, needsForceRetry } from "../lib/herdr-pane";
import {
  isAcpPane,
  isAcpPaneId,
  reconcileChatAgentId,
  resolveChatLaunchTarget,
  resolveStartedChatAgent,
} from "../lib/acp-chat";
import { HerdrBadge } from "./HerdrBadge";
import { AlwaysApproveBadge, ChatBadge } from "./ChatBadge";
import ChatView from "./ChatView";
import TerminalViewer from "./TerminalViewer";
import AgentLogo from "./AgentLogo";
import { paneStatus, statusLabel, statusTone } from "../lib/pane-status";
type Props = {
  agent: AgentRow | null; // the agent whose terminal/compose sheet is open (null = closed)
  initialPaneId?: string; // optional paneId to jump straight into fullscreen (e.g. from Mosaic)
  initialPane?: PaneRef | null; // optional just-launched pane when switching agents on chat start
  chatAgents?: AgentRow[]; // local agents supporting ACP chat on this host
  onSwitchAgent?: (nextAgent: AgentRow, initialPane: PaneRef) => void; // switch sheet when launching chat of another agent
  projects?: { id: string; name: string }[]; // tracked repos, offered as launch targets
  focusProjectId?: string; // Focus mode: preselect this project when opening a new session
  focusPath?: string; // Focus mode: scope the visible sessions to this path and auto-launch into it
  onClose: () => void;
  onToast?: (text: string, live: boolean, ms?: number) => void;
  onOpenPath?: (path: string, host?: string) => void; // file/branch links in the terminal → Files explorer
  onActivePaneChange?: (paneId: string | null) => void; // pane activo (null = ninguno o hoja cerrada), para los avisos sonoros
  herdrLive?: boolean; // servidor soporta terminal en vivo (Herdr Core)
  canType?: boolean; // el llamador puede interactuar (rueda en TUI con mouse tracking)
};

// status pill palette in the session picker (same as PaneTile)
const PICKER_TONE_CLS = {
  emerald: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
  amber: "border-amber-400/40 bg-amber-400/10 text-amber-200",
  sky: "border-sky-400/40 bg-sky-400/10 text-sky-200",
  muted: "border-ink-line bg-ink-850/60 text-white/50",
} as const;

// Shared sheet: session picker → fullscreen terminal (live view + docked compose).
// Used from both Agents View (the room) and the sidebar quick-access list.
// One session → opens straight into fullscreen; many → pick one, then fullscreen.
export default function AgentTerminalSheet({ agent, initialPaneId, initialPane = null, chatAgents = [], onSwitchAgent, projects = [], focusProjectId, focusPath, onClose, onToast, onOpenPath, onActivePaneChange, herdrLive = false, canType = true }: Props) {
  const [paneId, setPaneId] = useState<string | null>(null);
  const [enterOnSend, setEnterOnSend] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  // launch flow (agent has no live pane yet): pick a project ("" = free-form path) + spawn
  const [launched, setLaunched] = useState<PaneRef | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchProject, setLaunchProject] = useState<string>("");
  const [launchCwd, setLaunchCwd] = useState("~");
  const [launchMode, setLaunchMode] = useState<"terminal" | "chat">("terminal");
  const [chatAgentId, setChatAgentId] = useState<string>("");
  const [resumable, setResumable] = useState<boolean | null>(null);
  const resumeRequest = useRef(0);
  const resumeTarget = useRef<string | null>(null);
  const [missingDir, setMissingDir] = useState(false); // free-form path doesn't exist → offer to create it
  const [showLaunch, setShowLaunch] = useState(false); // force the launch form even when sessions exist (＋ nueva sesión)
  const [killed, setKilled] = useState<string[]>([]); // panes we killed but the status poll hasn't dropped yet
  const [labelOverrides, setLabelOverrides] = useState<Record<string, string>>({}); // immediate rename feedback before next status poll
  const [firstPrompt, setFirstPrompt] = useState(""); // optional first message pasted once the CLI boots
  const [fedHosts, setFedHosts] = useState<FedHost[]>([]); // to build web-UI links for federated agents
  const [webStarting, setWebStarting] = useState(false); // "prender UI web" in flight
  const host = agent?.host; // set → this agent lives on a federated host; every tmux call is proxied there

  useEffect(() => {
    getHosts().then((r) => { if (r?.hosts) setFedHosts(r.hosts); });
  }, []);

  // a just-launched pane isn't in agent.panes until the next status poll — merge it in meanwhile.
  // Under Focus the sheet only surfaces this project's sessions (same rule as the wall).
  const inFocusCwd = (cwd: string) => !focusPath || cwd === focusPath || cwd.startsWith(focusPath + "/");
  const basePanes: PaneRef[] = (agent?.panes ?? []).filter((p) => !killed.includes(p.paneId) && inFocusCwd(p.cwd));
  const rawPanes: PaneRef[] = launched && !basePanes.some((p) => p.paneId === launched.paneId) ? [...basePanes, launched] : basePanes;
  const panes: PaneRef[] = rawPanes.map((p) =>
    Object.prototype.hasOwnProperty.call(labelOverrides, p.paneId)
      ? { ...p, name: labelOverrides[p.paneId] || undefined }
      : p,
  );
  const activePane = panes.find((p) => p.paneId === paneId) ?? (panes.length === 1 ? panes[0] : null);
  const paneToWatch = activePane?.paneId;
  const activePaneCb = useRef(onActivePaneChange);
  activePaneCb.current = onActivePaneChange;
  useEffect(() => { activePaneCb.current?.(paneToWatch ?? null); }, [paneToWatch]);
  useEffect(() => () => activePaneCb.current?.(null), []);
  // reset whenever a different agent is opened (by host:id); a single-pane agent jumps straight to fullscreen.
  // launch target is remembered per agent+host (localStorage) so repeat opens are one tap.
  const aKey = agent ? agentKey(agent) : undefined;
  useEffect(() => {
    const hasInitial = Boolean(
      initialPaneId &&
        (agent?.panes?.some((p) => p.paneId === initialPaneId) || initialPane?.paneId === initialPaneId),
    );
    const single = !!agent && agent.panes?.length === 1;
    setPaneId(hasInitial ? initialPaneId! : single ? agent!.panes![0].paneId : null);
    setFullscreen(hasInitial || single);
    let proj = "", cwd = "~";
    try {
      const saved = JSON.parse(localStorage.getItem(`mt3k.launch.${aKey}`) ?? "{}");
      // projects come from the LOCAL manifest — a remote host launches by path only
      if (!agent?.host && saved.projectId && projects.some((p) => p.id === saved.projectId)) proj = saved.projectId;
      else if (saved.cwd) cwd = saved.cwd;
    } catch { /* corrupt/absent → defaults */ }
    // Focus mode wins over the remembered target: new sessions land in the focused project
    if (!agent?.host && focusProjectId && projects.some((p) => p.id === focusProjectId)) proj = focusProjectId;
    setLaunched(initialPane && initialPane.paneId === initialPaneId ? initialPane : null);
    setLaunching(false); setLaunchProject(proj); setLaunchCwd(cwd); setLaunchMode("terminal"); setChatAgentId(agent?.id ?? ""); setMissingDir(false); setShowLaunch(false); setKilled([]); setLabelOverrides({}); setFirstPrompt("");
  }, [aKey, initialPaneId, initialPane]); // eslint-disable-line react-hooks/exhaustive-deps

  const canChatLaunch = !host && agent?.acpChat === true;
  const availableChatTargets = useMemo(() => {
    if (!canChatLaunch || !agent) return [] as AgentRow[];
    const list = chatAgents.filter((a) => !a.host && a.acpChat === true);
    return list.some((a) => a.id === agent.id) ? list : [agent, ...list];
  }, [canChatLaunch, agent, chatAgents]);
  useEffect(() => {
    if (!canChatLaunch) return;
    const nextId = reconcileChatAgentId(chatAgentId, availableChatTargets, agent?.id ?? "");
    if (nextId !== chatAgentId) setChatAgentId(nextId);
  }, [canChatLaunch, chatAgentId, availableChatTargets, agent?.id]);
  const selectedChatAgent = useMemo(() => {
    if (!canChatLaunch || !agent) return null;
    return availableChatTargets.find((a) => a.id === chatAgentId) ?? null;
  }, [canChatLaunch, agent, availableChatTargets, chatAgentId]);
  const canLaunch = Boolean(agent?.launchable || canChatLaunch);
  const effectiveLaunchMode: "terminal" | "chat" = canChatLaunch ? (agent?.launchable ? launchMode : "chat") : "terminal";
  const chatTargetMissing = effectiveLaunchMode === "chat" && resolveChatLaunchTarget(launchProject, launchCwd) === null;
  const chatAgentMissing = effectiveLaunchMode === "chat" && selectedChatAgent === null;
  const isActiveAcp = isAcpPane(activePane);
  useEffect(() => {
    if (!fullscreen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [fullscreen]);
  const launchVisible = canLaunch && !fullscreen && (showLaunch || panes.length === 0);
  const agentId = agent?.id;
  useEffect(() => {
    const request = ++resumeRequest.current;
    if (!launchVisible || !agentId || effectiveLaunchMode === "chat") {
      setResumable(null);
      return;
    }
    const targetKey = `${aKey}|${host ?? ""}|${launchProject}|${launchCwd.trim()}`;
    if (resumeTarget.current !== targetKey) {
      resumeTarget.current = targetKey;
      setResumable(null);
    }
    const timer = setTimeout(async () => {
      try {
        const target = launchProject ? { projectId: launchProject, host } : { cwd: launchCwd.trim() || "~", host };
        const result = await resumableFor(agentId, target);
        if (request === resumeRequest.current) setResumable(result?.ok ? result.resumable : null);
      } catch {
        if (request === resumeRequest.current) setResumable(null);
      }
    }, 300);
    return () => { clearTimeout(timer); ++resumeRequest.current; };
  }, [launchProject, launchCwd, aKey, host, launchVisible, effectiveLaunchMode]);

  // spin up a fresh tmux session for this agent, then jump straight into its terminal.
  // create=true mkdir -p's a missing free-form path first.
  const launch = async (create = false, projOverride?: string, options?: { fresh?: boolean }) => {
    if (!agent || launching) return;
    setLaunching(true);
    const proj = projOverride ?? launchProject;
    const fp = firstPrompt.trim() ? { firstPrompt: firstPrompt.trim() } : {};
    if (effectiveLaunchMode === "chat") {
      const target = resolveChatLaunchTarget(proj, launchCwd);
      if (!target) {
        setLaunching(false);
        return;
      }
      if (!selectedChatAgent) {
        setLaunching(false);
        onToast?.("error: el agente de chat seleccionado ya no está disponible en este host", false);
        return;
      }
      const initialMsg = firstPrompt.trim();
      const requestedAgent = selectedChatAgent;
      const r = await startAcpChat({ ...target, create, agent: requestedAgent.id });
      setLaunching(false);
      if (r?.ok && r.chat) {
        const chatId = r.chat.id;
        const resolved = resolveStartedChatAgent(requestedAgent.id, r.chat);
        const actualAgentRow =
          availableChatTargets.find((a) => a.id === resolved.actualAgent) ??
          (resolved.actualAgent === agent.id ? agent : null);
        const pane: PaneRef = {
          paneId: r.chat.paneId,
          label: r.chat.label,
          window: "acp",
          cwd: r.chat.cwd,
          title: r.chat.title,
          status: r.chat.status,
          statusSource: "acp",
          backend: "acp",
          agent: resolved.actualAgent,
          alwaysApprove: resolved.alwaysApprove,
          killable: true,
        };
        if (actualAgentRow) {
          try { localStorage.setItem(`mt3k.launch.${agentKey(actualAgentRow)}`, JSON.stringify(target)); } catch { /* private mode */ }
        }
        window.dispatchEvent(new Event("mt3k:refresh-change"));
        if (actualAgentRow && actualAgentRow.id !== agent.id && onSwitchAgent) {
          onSwitchAgent(actualAgentRow, pane);
        } else {
          setLaunched(pane); setPaneId(pane.paneId); setFullscreen(true); setMissingDir(false); setShowLaunch(false); setFirstPrompt("");
        }
        if (resolved.mismatch) {
          onToast?.(
            `error: se pidió abrir chat de ${requestedAgent.name} (${requestedAgent.id}), pero el servidor abrió ${resolved.actualAgent}`,
            false,
          );
        } else {
          onToast?.(`${requestedAgent.name} chat abierto · ${pane.cwd}`, true);
        }
        if (initialMsg) {
          void sendAcpPrompt(chatId, initialMsg).then((pr) => {
            if (!pr?.ok) onToast?.(pr?.err ? `error al enviar mensaje inicial: ${pr.err}` : "no se pudo enviar el mensaje inicial", false);
          });
        }
      } else if (r?.missingDir) {
        setMissingDir(true);
      } else {
        setMissingDir(false);
        onToast?.(r?.err ? `error: ${r.err}` : `no se pudo abrir chat de ${requestedAgent.name}`, false);
      }
      return;
    }
    const opts = proj ? { projectId: proj, create, host, ...fp } : { cwd: launchCwd.trim() || "~", create, host, ...fp };
    const r = await launchAgent(agent.id, { ...opts, ...options });
    setLaunching(false);
    if (r?.ok && r.paneId) {
      const pane: PaneRef = { paneId: r.paneId, label: r.label ?? r.session ?? "", window: r.session ?? "", cwd: r.cwd ?? "", ...(r.backend ? { backend: r.backend } : {}), ...(r.killable ? { killable: true } : {}) };
      setLaunched(pane); setPaneId(r.paneId); setFullscreen(true); setMissingDir(false); setShowLaunch(false); setFirstPrompt("");
      try { localStorage.setItem(`mt3k.launch.${agentKey(agent)}`, JSON.stringify(proj ? { projectId: proj } : { cwd: launchCwd.trim() || "~" })); } catch { /* private mode */ }
      onToast?.(`${agent.name} abierto · ${pane.cwd}${r.resumed ? " · continuada" : ""}`, true);
      if (r.fallback) onToast?.(r.fallback, false); // backend herdr elegido pero sin core: se abrió en tmux
      if (r.warning) onToast?.(r.warning, false);
    } else if (r?.missingDir) {
      setMissingDir(true); // show the "create & open" affordance inline instead of a dead-end error
    } else {
      setMissingDir(false);
      onToast?.(r?.err ? `error: ${r.err}` : `no se pudo abrir ${agent.name}`, false);
    }
  };

  // Focus mode fast-path: tapping an agent with NO session in the focused project just opens
  // one there — no launch form. One shot per agent-open (the ref), so a kill doesn't relaunch.
  const autoLaunchedFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!agent || agent.host || !focusProjectId || !focusPath) return;
    if (autoLaunchedFor.current === aKey) return;
    if (panes.length === 0 && agent.launchable && !launching && projects.some((p) => p.id === focusProjectId)) {
      autoLaunchedFor.current = aKey;
      launch(false, focusProjectId);
    }
  }, [aKey, agent, panes.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // kill a tmux session from the panel (confirm first — it takes the agent down with it)
  const kill = async (pane: PaneRef) => {
    const pid = pane.paneId;
    const plan = killPlan(pane);
    if (!window.confirm(plan.confirm)) return;
    let r = await killPane(pid, host, plan.force);
    // the label changed since the list was read: the server wants the "not opened by the panel" confirmation
    if (needsForceRetry(r, plan.force)) {
      if (!window.confirm(KILL_CONFIRM_HERDR_FOREIGN)) return;
      r = await killPane(pid, host, true);
    }
    if (r?.ok) {
      setKilled((k) => [...k, pid]);
      if (launched?.paneId === pid) setLaunched(null);
      if (paneId === pid) { setPaneId(null); setFullscreen(false); }
      onToast?.("sesión cerrada", false);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo cerrar la sesión", false);
    }
  };

  // leaving fullscreen: back to the picker if there are other sessions, otherwise close the sheet
  // fire up a web-UI agent's server on its host (works for federated hosts via ?host=);
  // once it answers, the status poll flips webOff→webPort and this sheet re-renders the link
  const startWeb = async () => {
    if (!agent || webStarting) return;
    setWebStarting(true);
    const r = await webStart(agent.id, host);
    setWebStarting(false);
    if (r?.ok) onToast?.(`${agent.name} UI web ${r.already ? "ya estaba prendida" : "prendida"}`, true);
    else onToast?.(r?.err ? `error: ${r.err}` : "no se pudo prender la UI web", false);
  };
  const stopWeb = async () => {
    if (!agent || webStarting) return;
    if (!window.confirm(`¿Apagar la UI web de ${agent.name}?`)) return;
    setWebStarting(true);
    const r = await webStop(agent.id, host);
    setWebStarting(false);
    if (r?.ok) onToast?.(`${agent.name} UI web apagada`, false);
    else onToast?.(r?.err ? `error: ${r.err}` : "no se pudo apagar", false);
  };
  // stop+start on its host — dsh pide reinicio después de instalar un plugin
  const restartWeb = async () => {
    if (!agent || webStarting) return;
    setWebStarting(true);
    const r = await webRestart(agent.id, host);
    setWebStarting(false);
    if (r?.ok) onToast?.(`${agent.name} UI web reiniciada`, true);
    else onToast?.(r?.err ? `error: ${r.err}` : "no se pudo reiniciar la UI web", false);
  };

  const exitFullscreen = () => {
    if (panes.length > 1) { setFullscreen(false); setPaneId(null); }
    else onClose();
  };

  const renamePane = async (pane: PaneRef) => {
    const next = window.prompt("Nombre de la sesión", pane.name ?? "");
    if (next === null) return;
    const trimmed = next.trim();
    const r = await setPaneLabel(pane.paneId, trimmed, host);
    if (r?.ok) {
      setLabelOverrides((prev) => ({ ...prev, [pane.paneId]: r.name ?? "" }));
      window.dispatchEvent(new Event("mt3k:refresh-change"));
      onToast?.(r.name ? `sesión renombrada a «${r.name}»` : "nombre de sesión borrado", true);
    } else {
      onToast?.(r?.err ? `error: ${r.err}` : "no se pudo renombrar la sesión", false);
    }
  };

  if (!agent) return null;

  // web-UI link target: local agents use the address the browser reached the panel with; a
  // federated agent uses its host's configured URL (the browser must reach that hostname —
  // true on this LAN/WG mesh). Our token only rides LOCAL links: a federated host has its own
  // token (never sent to browsers) — its trusted-subnet rules are what let the owner in.
  const fed = agent.host ? fedHosts.find((h) => h.id === agent.host) : undefined;
  const webHostname = agent.host
    ? (() => { try { return fed ? new URL(fed.url).hostname : undefined; } catch { return undefined; } })()
    : window.location.hostname;
  const webUrl = `${agent.webTls ? "https" : "http"}://${webHostname}:${agent.webPort}/${!agent.host && getToken() && !isDeviceToken() ? `?t=${encodeURIComponent(getToken())}` : ""}`;

  // Fullscreen chat ACP: sin xterm ni KeyStrip
  if (fullscreen && activePane && isActiveAcp) {
    return (
      <div className="terminal-sheet fixed inset-0 z-[60] flex flex-col bg-ink-900"
        style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div aria-hidden className="mx-auto my-1 h-1 w-10 shrink-0 rounded-full bg-white/25 sm:hidden" />
        <header className="glass-pop glass-solid flex shrink-0 items-center justify-between gap-2 rounded-2xl px-3 py-1.5"
          style={{ paddingLeft: "calc(0.75rem + env(safe-area-inset-left))", paddingRight: "calc(0.75rem + env(safe-area-inset-right))" }}>
          <div className="flex min-w-0 items-center gap-2">
            <AgentLogo id={agent.id} online={agent.online} className="h-5 w-5 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 truncate font-mono text-xs font-semibold">
                <span className="truncate">{agent.name}</span>
                <ChatBadge />
                <span className="max-w-[45%] shrink-0 truncate font-normal text-sky-200">{host ?? "local"}</span>
              </div>
              <div className="truncate font-mono text-[11px] text-white/65">{activePane.cwd}</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canLaunch && (
              <button type="button" onClick={() => { setFullscreen(false); setPaneId(null); setShowLaunch(true); }} title="abrir otra sesión"
                className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/65 transition hover:border-accent/50 hover:text-accent">
                ＋ nueva
              </button>
            )}
            <button type="button" onClick={() => kill(activePane)} title={killPlan(activePane).title} aria-label="Cerrar chat"
              className="rounded-lg border border-red-400/25 px-2.5 py-1 font-mono text-[11px] text-red-300/80 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200">
              ⏻ cerrar
            </button>
            <button type="button" onClick={exitFullscreen}
              className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/65 transition hover:text-white">
              {panes.length > 1 ? "← sesiones" : "✕ salir"}
            </button>
          </div>
        </header>
        <div className="flex min-h-0 flex-1 flex-col px-2 pb-2 pt-1.5 sm:px-3">
          <ChatView agent={agent} pane={activePane} hideCloseAction onToast={onToast} />
        </div>
      </div>
    );
  }

  if (fullscreen && activePane) {
    return (
      <TerminalViewer
        key={JSON.stringify([aKey, initialPaneId, activePane.paneId])}
        agent={agent} activePane={activePane} herdrLive={herdrLive} canType={canType}
        onToast={onToast} onOpenPath={onOpenPath}
        sheet={{
          enterOnSend,
          setEnterOnSend,
          onExit: exitFullscreen,
          hasMultiplePanes: panes.length > 1,
          onRename: renamePane,
          onKill: kill,
          onLaunch: () => { setFullscreen(false); setPaneId(null); setShowLaunch(true); },
        }}
      />
    );
  }

  // Bottom sheet: only the "no session" message or the session picker. Picking a session opens fullscreen.
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/60" onClick={onClose} />
      <div className="glass-pop glass-solid session-picker fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[92dvh] w-full max-w-lg flex-col overflow-y-auto overscroll-contain rounded-t-[22px] p-4"
        style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom))" }}>
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" />
        <header className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <AgentLogo id={agent.id} logo={agent.logo} online={agent.online} className="h-6 w-6" />
            <div>
              <div className="font-mono text-sm font-semibold">{agent.name}</div>
              <div className="font-mono text-[11px] text-white/45">
                {panes.length === 0
                  ? agent.adapter === "web-external" && agent.url
                    ? "agente web externo — el panel no ve su actividad"
                    : agent.webPort ? `UI web activa · puerto ${agent.webPort}` : agent.running ? "En ejecución · abre una sesión nueva" : "Sin sesiones en este ámbito"
                  : `${panes.length} ${panes.length === 1 ? "sesión" : "sesiones"}`}
              </div>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg border border-ink-line px-2.5 py-1 font-mono text-xs text-white/55 transition hover:text-white">cerrar</button>
        </header>

        {canLaunch && (showLaunch || panes.length === 0) ? (
            // launch form: no live pane, or "＋ nueva sesión" was tapped with sessions running
            <div className="flex flex-col gap-2">
              <div className="mb-1 flex items-center justify-between">
                <p className="font-mono text-[11px] text-white/45">Abrir una sesión nueva de {agent.name} · ¿dónde?</p>
                {showLaunch && panes.length > 0 && (
                  <button onClick={() => setShowLaunch(false)} className="shrink-0 font-mono text-[11px] text-white/45 transition hover:text-white">← sesiones</button>
                )}
              </div>

              {canChatLaunch && (
                <div role="group" aria-label={`Modo de sesión de ${agent.name}`} className="grid grid-cols-2 gap-1.5 rounded-xl border border-ink-line bg-ink-850/60 p-1 font-mono text-xs">
                  <button
                    type="button"
                    disabled={!agent.launchable}
                    aria-pressed={effectiveLaunchMode === "terminal"}
                    onClick={() => setLaunchMode("terminal")}
                    className={`rounded-lg px-3 py-1.5 transition disabled:opacity-40 ${
                      effectiveLaunchMode === "terminal" ? "bg-accent/20 text-white border border-accent/50" : "text-white/65 hover:text-white"
                    }`}
                  >
                    Terminal
                  </button>
                  <button
                    type="button"
                    aria-pressed={effectiveLaunchMode === "chat"}
                    onClick={() => setLaunchMode("chat")}
                    className={`rounded-lg px-3 py-1.5 transition ${
                      effectiveLaunchMode === "chat" ? "bg-violet-500/25 text-white border border-violet-400/50" : "text-white/65 hover:text-white"
                    }`}
                  >
                    Chat
                  </button>
                </div>
              )}

              {effectiveLaunchMode === "chat" && availableChatTargets.length > 1 && (
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-[11px] text-white/45">Agente de chat</span>
                  <div
                    role="group"
                    aria-label="Agente de chat"
                    className="grid grid-cols-2 gap-1.5 rounded-xl border border-ink-line bg-ink-850/60 p-1 font-mono text-xs"
                  >
                    {availableChatTargets.map((ca) => {
                      const active = selectedChatAgent?.id === ca.id;
                      return (
                        <button
                          key={ca.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setChatAgentId(ca.id)}
                          className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 transition ${
                            active
                              ? "border border-violet-400/50 bg-violet-500/25 text-white"
                              : "text-white/65 hover:text-white"
                          }`}
                        >
                          <AgentLogo id={ca.id} logo={ca.logo} online={ca.online} className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{ca.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {effectiveLaunchMode === "chat" && selectedChatAgent?.id === "grok" && (
                <div className="flex items-center gap-2 font-mono text-[11px] text-white/60">
                  <AlwaysApproveBadge />
                  <span>Grok ejecuta herramientas con aprobación automática</span>
                </div>
              )}

              <button onClick={() => { setLaunchProject(""); setMissingDir(false); }}
                className={`flex items-center justify-between rounded-xl border px-3 py-2.5 text-left font-mono text-xs transition ${launchProject === "" ? "border-accent/60 bg-accent/15 text-white" : "border-ink-line bg-ink-850/50 text-white/70 hover:border-accent/40"}`}>
                <span>📁 Ruta específica</span>
                {launchProject === "" && <span className="text-accent">✓</span>}
              </button>
              {launchProject === "" && (
                <>
                  <input aria-label="Carpeta de trabajo para la nueva sesión" value={launchCwd} onChange={(e) => { setLaunchCwd(e.target.value); setMissingDir(false); }} placeholder={effectiveLaunchMode === "chat" ? "Carpeta explícita (ej. ~/Developer/mi-repo)" : "~"} spellCheck={false} autoCapitalize="off"
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (!chatTargetMissing && !chatAgentMissing) launch(); } }}
                    className="rounded-lg border border-ink-line bg-ink-850/60 px-3 py-2 font-mono text-base text-white placeholder:text-white/60 focus:border-accent/50 focus:outline-none sm:text-sm" />
                  {/* quick-picks: one tap instead of typing a path on the phone */}
                  <div className="flex flex-wrap gap-1.5">
                    {["~", "~/Developer", "~/Desktop"].map((q) => (
                      <button key={q} onClick={() => { setLaunchCwd(q); setMissingDir(false); }}
                        className={`rounded-full border px-2.5 py-1 font-mono text-[11px] transition ${launchCwd === q ? "border-accent/60 bg-accent/15 text-accent" : "border-ink-line bg-ink-850/50 text-white/50 hover:text-white"}`}>
                        {q}
                      </button>
                    ))}
                  </div>
                  {missingDir && (
                    <button onClick={() => launch(true)} disabled={launching}
                      className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-left font-mono text-[11px] text-amber-200 transition hover:bg-amber-400/20 disabled:opacity-40">
                      ＋ esa carpeta no existe — crearla y abrir «{launchCwd.trim() || "~"}»
                    </button>
                  )}
                </>
              )}

              {!host && projects.length > 0 && (
                <>
                  <p className="mt-1 font-mono text-[11px] uppercase tracking-wider text-white/35">o un proyecto trackeado</p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {projects.map((p) => (
                      <button key={p.id} onClick={() => { setLaunchProject(p.id); setMissingDir(false); }}
                        className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-left font-mono text-[11px] transition ${launchProject === p.id ? "border-accent/60 bg-accent/15 text-white" : "border-ink-line bg-ink-850/50 text-white/60 hover:border-accent/40 hover:text-white"}`}>
                        <span className="truncate">{p.name}</span>
                        {launchProject === p.id && <span className="ml-1 shrink-0 text-accent">✓</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {/* optional first message — pasted automatically once the CLI finishes booting */}
              <textarea value={firstPrompt} onChange={(e) => setFirstPrompt(e.target.value)} rows={2}
                placeholder="mensaje inicial (opcional) — se envía solo cuando el agente arranque"
                className="mt-1 glass-field w-full resize-none px-3 py-2 font-mono text-base text-white placeholder:text-white/25 focus:border-accent/50 focus:outline-none sm:text-xs" />

              {/* sticky CTA that says WHERE it will open — always reachable without scrolling back */}
              <div className="sticky bottom-0 -mx-1 mt-1 bg-ink-900/95 px-1 pb-1 pt-2">
                {resumable === true && effectiveLaunchMode !== "chat" ? (
                  <div className="flex gap-2">
                    <button onClick={() => launch()} disabled={launching}
                      className="min-w-0 flex-1 rounded-lg bg-accent/20 px-4 py-2.5 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
                      {launching ? "abriendo…" : `↻ continuar en ${launchProject ? (projects.find((p) => p.id === launchProject)?.name ?? launchProject) : (launchCwd.trim() || "~")}`}
                    </button>
                    <button onClick={() => launch(false, undefined, { fresh: true })} disabled={launching}
                      className="min-w-0 flex-1 rounded-lg border border-ink-line px-4 py-2.5 text-sm font-medium text-white/70 transition hover:border-accent/50 disabled:opacity-40">
                      {launching ? "abriendo…" : `✦ nueva en ${launchProject ? (projects.find((p) => p.id === launchProject)?.name ?? launchProject) : (launchCwd.trim() || "~")}`}
                    </button>
                  </div>
                ) : (
                  <>
                    <button onClick={() => launch()} disabled={launching || chatTargetMissing || chatAgentMissing}
                      className="w-full rounded-lg bg-accent/20 px-4 py-2.5 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
                      {launching
                        ? "abriendo…"
                        : chatAgentMissing
                          ? "💬 agente de chat no disponible"
                          : chatTargetMissing
                            ? "💬 indica una carpeta o elige un proyecto"
                            : `${effectiveLaunchMode === "chat" ? "💬 abrir chat en" : "▶ abrir en"} ${launchProject ? (projects.find((p) => p.id === launchProject)?.name ?? launchProject) : (launchCwd.trim() || "~")}`}
                    </button>
                    {chatTargetMissing && (
                      <p className="mt-1 text-center font-mono text-[11px] text-amber-200/85">
                        Para abrir un chat, escribe una carpeta explícita o elige un proyecto trackeado.
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
        ) : panes.length === 0 ? (
          agent.adapter === "web-external" && agent.url ? (
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center font-mono text-xs text-white/65">
                Este agente vive en su propia web; el panel no ve su actividad ni si iniciaste sesión allí.
              </p>
              <a href={agent.url} target="_blank" rel="noopener noreferrer"
                className="rounded-full border border-accent/40 bg-gradient-to-b from-accent/40 to-accent/20 px-5 py-2 font-mono text-sm font-medium text-white shadow-[0_0_20px_-8px] shadow-accent transition hover:from-accent/50 active:scale-95">
                abrir {agent.name} ↗
              </a>
            </div>
          ) : agent.webPort && webHostname ? (
            // web-UI agent (e.g. DeepSeek Harness): its interactive surface is a local web app.
            // location.hostname keeps the link valid however you reached the panel (LAN, WG, localhost)
            // — as long as that tool's server binds beyond 127.0.0.1.
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center font-mono text-xs text-white/65">Este agente vive en su propia UI web (puerto {agent.webPort}).{agent.webTls ? " Cert self-signed: acepta el aviso del navegador la primera vez." : ""}</p>
              {/* webPort is the panel's authed proxy — ?t= mints the cookie that auths every follow-up request */}
              <div className="flex items-center gap-2">
                <a href={webUrl} target="_blank" rel="noopener noreferrer"
                  className="rounded-full border border-accent/40 bg-gradient-to-b from-accent/40 to-accent/20 px-5 py-2 font-mono text-sm font-medium text-white shadow-[0_0_20px_-8px] shadow-accent transition hover:from-accent/50 active:scale-95">
                  abrir UI web ↗
                </a>
                <button onClick={restartWeb} disabled={webStarting} title="parar y volver a arrancar (ej. tras instalar un plugin de dsh)"
                  className="rounded-full border border-ink-line bg-white/[0.06] px-4 py-2 font-mono text-sm text-white/70 transition hover:border-accent/50 hover:text-accent active:scale-95 disabled:opacity-50">
                  {webStarting ? "…" : "⟳ reiniciar"}
                </button>
                <button onClick={stopWeb} disabled={webStarting} title="apagar la UI web en su host"
                  className="rounded-full border border-red-400/25 bg-white/[0.04] px-3 py-2 font-mono text-sm text-red-300/70 transition hover:border-red-400/60 hover:bg-red-400/10 active:scale-95 disabled:opacity-50">
                  ⏻
                </button>
              </div>
            </div>
          ) : (
          agent.webOff ? (
            // installed web-UI agent whose server is down → one tap turns it on, on ITS host
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center font-mono text-xs text-white/65">La UI web de {agent.name} está apagada en {agent.host ?? "esta máquina"}.</p>
              <button onClick={startWeb} disabled={webStarting}
                className="rounded-full border border-emerald-400/40 bg-gradient-to-b from-emerald-400/30 to-emerald-400/10 px-5 py-2 font-mono text-sm font-medium text-emerald-100 transition hover:from-emerald-400/40 active:scale-95 disabled:opacity-50">
                {webStarting ? "prendiendo… (~10s)" : "▶ prender UI web"}
              </button>
            </div>
          ) : (
          <p className="py-6 text-center font-mono text-xs text-white/65">
            {agent.online ? "Este agente es una app (GUI) y no se puede abrir en tmux." : "Agente offline."}
          </p>
          )
          )
        ) : (
          // session picker — pick which tmux pane to open in fullscreen
          <div className="flex flex-col gap-2">
            <p className="mb-1 font-mono text-[11px] text-white/45">¿a cuál sesión?</p>
            {panes.map((p) => {
              const st = paneStatus(p);
              const tone = statusTone(st);
              const rowCls = tone === "amber" ? "border-amber-400/40 bg-amber-400/5" : tone === "emerald" ? "border-emerald-400/30 bg-emerald-400/5" : tone === "sky" ? "border-sky-400/40 bg-sky-400/5" : "border-ink-line bg-ink-850/50";
              return (
              <div key={p.paneId} className="flex items-stretch gap-1.5">
                <button onClick={() => { setPaneId(p.paneId); setFullscreen(true); }}
                  className={`min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-left transition hover:border-accent/40 hover:bg-ink-850 ${rowCls}`}>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 truncate font-mono text-xs text-white">
                      {p.name && <span className="mr-1.5 font-semibold text-accent">{p.name}</span>}
                      {isHerdrPane(p) && <span className="mr-1.5"><HerdrBadge /></span>}
                      {isAcpPane(p) && <span className="mr-1.5"><ChatBadge /></span>}
                      <span>{p.cwd}</span>
                    </div>
                    {/* same state pill as the mosaic tiles: trabajando / esperando input / terminó / idle */}
                    <span title={p.statusRule} className={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] ${PICKER_TONE_CLS[tone]}`}>{statusLabel(st)}</span>
                  </div>
                  <div className="font-mono text-[11px] text-white/65">{p.label} · {p.paneId}</div>
                </button>
                {/* rename from the picker too: on the phone this list is where sessions are chosen */}
                <button onClick={() => renamePane(p)} disabled={isHerdrPane(p) || isAcpPane(p)} title={isHerdrPane(p) ? HERDR_UNAVAILABLE_TITLE : isAcpPane(p) ? "no disponible para sesiones de chat ACP" : p.name ? "cambiar el nombre de la sesión" : "ponerle nombre a la sesión"}
                  className="shrink-0 rounded-xl border border-ink-line px-3 font-mono text-xs text-white/55 transition hover:border-accent/50 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-ink-line disabled:hover:text-white/55">
                  ✎
                </button>
                <button onClick={() => kill(p)} title={isHerdrPane(p) || isAcpPane(p) ? killPlan(p).title : "matar esta sesión"}
                  className="shrink-0 rounded-xl border border-red-400/25 px-3 font-mono text-xs text-red-300/70 transition hover:border-red-400/60 hover:bg-red-400/10 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-red-400/25 disabled:hover:bg-transparent disabled:hover:text-red-300/70">
                  ✕
                </button>
              </div>
              );
            })}
            {canLaunch && (
              <button onClick={() => setShowLaunch(true)}
                className="rounded-xl border border-dashed border-ink-line px-3 py-2.5 text-left font-mono text-xs text-white/50 transition hover:border-accent/50 hover:text-accent">
                ＋ abrir otra sesión
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
