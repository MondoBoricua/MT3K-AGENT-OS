import { useRef, useState } from "react";
import { paneSetting, type PaneSettingKind } from "../lib/api";

const kinds = [
  ["model", "Modelo"],
  ["effort", "Esfuerzo"],
] as const;

const claudeModelLabels: Readonly<Record<string, string>> = {
  "fable-5-2": "Fable 5.2",
  "opus-5-5": "Opus 5.5",
  "sonnet-5-5": "Sonnet 5.5",
  "haiku-5-5": "Haiku 5.5",
};

function modelLabel(value: string) {
  if (!value.startsWith("claude-")) return value;
  const id = value.slice("claude-".length);
  return claudeModelLabels[id.replace(/-\d{8}$/, "")] ?? id;
}

type Props = {
  paneId: string;
  host?: string;
  model?: string;
  effort?: string;
  disabledReason?: string;
  onBusy: (busy: boolean) => void;
};

export function PaneSettingChips({ paneId, host, model, effort, disabledReason, onBusy }: Props) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState<Partial<Record<PaneSettingKind, string>>>({});
  const [menu, setMenu] = useState<{ kind: PaneSettingKind; options: string[] }>();
  const [error, setError] = useState("");

  const request = async (kind: PaneSettingKind, value: string) => {
    if (disabledReason || pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    if (value === "?") setMenu(undefined);
    try {
      const reply = await paneSetting(paneId, kind, value, host);
      if (!reply?.ok) {
        setError(reply?.err || "No se pudo cambiar el ajuste de la sesión");
        return;
      }
      if (typeof reply.value === "string") {
        setConfirmed(current => ({ ...current, [kind]: reply.value }));
      }
      if (value === "?") {
        const options = Array.isArray(reply.options)
          ? [...new Set(reply.options.filter(option => typeof option === "string" && option && option !== "?"))]
          : [];
        if (options.length) setMenu({ kind, options });
        else setError("El agente no mostró opciones para este ajuste");
      } else {
        setMenu(undefined);
      }
    } finally {
      pending.current = false;
      setBusy(false);
      onBusy(false);
    }
  };

  return <>
    {kinds.map(([kind, label]) => {
      const value = confirmed[kind] ?? (kind === "model" ? model : effort);
      const display = kind === "model" && value ? modelLabel(value) : value;
      const reason = disabledReason || (busy ? "Esperando confirmación de la terminal" : undefined);
      return <span key={kind} className={`chat-segment chat-${kind}`} title={reason || "El cambio se aplica solo a esta sesión"}>
        <button type="button" className="pane-chat-chip disabled:opacity-60"
          disabled={Boolean(reason)} aria-label={`${label}${display ? `: ${display}` : ""}`}
          aria-expanded={menu?.kind === kind} onClick={() => {
            if (menu?.kind === kind) setMenu(undefined);
            else void request(kind, "?");
          }}>{display || label}{!reason && <span aria-hidden> ▾</span>}</button>
      </span>;
    })}
    {menu && !disabledReason && <div className="flex w-full flex-wrap items-center gap-1">
      <select className="pane-chat-chip bg-transparent max-w-full" aria-label={menu.kind === "model" ? "Modelo de la sesión" : "Esfuerzo de la sesión"}
        disabled={busy} value="" onChange={e => void request(menu.kind, e.currentTarget.value)}>
        <option value="" disabled>{menu.kind === "model" ? "Elige un modelo" : "Elige el esfuerzo"}</option>
        {menu.options.map(option => <option key={option} value={option}>{option}</option>)}
      </select>
      <button type="button" className="pane-chat-chip" onClick={() => setMenu(undefined)}>cerrar</button>
    </div>}
    {busy && <span className="w-full text-[var(--muted)]" role="status">Consultando la terminal…</span>}
    {error && <span className="w-full text-[var(--error)]" role="alert">{error}</span>}
  </>;
}
