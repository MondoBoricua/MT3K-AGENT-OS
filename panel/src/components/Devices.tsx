import { useCallback, useEffect, useState } from "react";
import { cancelPairing, createPairing, getDevices, revokeDevice, setDeviceGate, setDeviceScopes, type DeviceScope, type DevicesState, type PairingOffer } from "../lib/api";
import { pairingQr } from "../lib/pairing-qr";
import { formatPairCode, pairingLink, reachableOrigin } from "../lib/pairing";

const SCOPE_INFO: { id: DeviceScope; label: string; hint: string }[] = [
  { id: "read", label: "Ver", hint: "estado y salida de las sesiones de este equipo" },
  { id: "run", label: "Escribir", hint: "enviar texto y teclas a una sesión: equivale a un shell en este equipo" },
  { id: "terminal", label: "Abrir sesiones", hint: "lanzar y reanudar agentes" },
  { id: "detail", label: "Detalle de herramientas", hint: "ver en el chat los comandos, rutas y búsquedas que usó el agente" },
];
const REFRESH_MS = 5000;
const ago = (ms: number) => {
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (minutes < 1) return "ahora";
  if (minutes < 60) return `hace ${minutes} min`;
  if (minutes < 1440) return `hace ${Math.round(minutes / 60)} h`;
  return `hace ${Math.round(minutes / 1440)} d`;
};

type Props = { lanUrls: string[] };

export function Devices({ lanUrls }: Props) {
  const [state, setState] = useState<DevicesState | null>(null);
  const [scopes, setScopes] = useState<DeviceScope[]>(["read"]);
  const [label, setLabel] = useState("");
  const [offer, setOffer] = useState<PairingOffer | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => { setState(await getDevices()); }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);
  // the shown code disappears once it is used, cancelled or expired
  const offerOpen = offer && state?.pairings?.some((p) => p.id === offer.id) ? offer : null;

  useEffect(() => {
    if (!offer) return;
    const timer = window.setTimeout(() => setOffer(null), Math.max(0, offer.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [offer]);

  const run = async (action: () => Promise<{ ok: boolean; err?: string } | null>, done = "") => {
    if (busy) return;
    setBusy(true); setMsg("");
    const reply = await action();
    setBusy(false);
    setMsg(reply?.ok ? done : reply?.err ?? "no se pudo completar");
    await load();
  };
  const toggleScope = (scope: DeviceScope) =>
    setScopes((held) => (held.includes(scope) ? held.filter((s) => s !== scope) : [...held, scope]));
  const create = () => run(async () => {
    const reply = await createPairing(scopes, label.trim());
    if (reply?.ok && reply.pairing) { setOffer(reply.pairing); setLabel(""); }
    return reply;
  });
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setMsg("copiado"); } catch { setMsg("no se pudo copiar; selecciónalo a mano"); }
  };

  const title = <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Dispositivos emparejados</div>;
  if (!state) return <div className="surface p-5">{title}<p className="font-mono text-[11px] text-white/45">cargando…</p></div>;
  if (!state.ok) {
    return (
      <div className="surface p-5">
        {title}
        <p className="text-xs text-white/55">{state.code === "owner_required" || state.code === "scope_required"
          ? "Los dispositivos se administran desde el propio equipo (localhost) o con el token maestro."
          : state.err ?? "Este servidor todavía no admite dispositivos emparejados."}</p>
      </div>
    );
  }
  const link = offerOpen?.code ? pairingLink(reachableOrigin(window.location.origin, lanUrls), offerOpen.code) : "";
  const qr = link ? pairingQr(link) : null;
  const gate = state.gate;

  return (
    <div className="surface p-5">
      {title}
      <p className="mb-3 text-xs text-white/55">Cada teléfono o tablet recibe su propio acceso, limitado a este equipo, con los permisos que marques. Se revoca aquí sin tocar el token del servidor.</p>

      {gate && !gate.effective && (
        <p className="mb-3 rounded-xl border border-amber-300/25 bg-amber-300/[0.06] p-2.5 text-xs text-amber-200/90">
          Ahora mismo el panel está abierto: cualquiera en la red entra sin emparejar, así que revocar un dispositivo no le cierra la puerta. Activa «Exigir acceso» para que cuente.
        </p>
      )}
      {gate && (
        <label className={`mb-4 flex items-start gap-2.5 text-sm text-white/85 ${state.canChangeGate ? "cursor-pointer" : "opacity-60"}`}>
          <input type="checkbox" className="mt-0.5 accent-[oklch(62%_0.23_25)]" checked={gate.required} disabled={!state.canChangeGate || busy}
            onChange={(e) => void run(() => setDeviceGate(e.target.checked), e.target.checked ? "acceso exigido fuera de este equipo" : "panel abierto de nuevo")} />
          <span>
            Exigir acceso fuera de este equipo
            <span className="block text-xs text-white/45">
              {gate.tokenSet ? "El servidor ya exige MT3K_TOKEN; esto no cambia nada mientras esté puesto." : "Solo entran dispositivos emparejados; este equipo (localhost) y las subredes de confianza siguen entrando."}
              {!state.canChangeGate && " Solo se cambia desde el propio equipo."}
            </span>
          </span>
        </label>
      )}

      <fieldset className="mb-3 rounded-2xl border border-white/10 p-3">
        <legend className="px-1 font-mono text-[10px] uppercase tracking-wider text-white/45">Nuevo emparejamiento</legend>
        <div className="mb-2 grid gap-1.5">
          {SCOPE_INFO.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-start gap-2 text-sm text-white/85">
              <input type="checkbox" className="mt-0.5 accent-[oklch(62%_0.23_25)]" checked={scopes.includes(s.id)} onChange={() => toggleScope(s.id)} />
              <span>{s.label}<span className={`block text-xs ${s.id === "run" ? "text-amber-200/75" : "text-white/45"}`}>{s.hint}</span></span>
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={100} placeholder="nombre (opcional), p. ej. mi teléfono" aria-label="Nombre del dispositivo"
            className="glass-field min-w-0 flex-1 px-3 py-2 font-mono text-base text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none sm:text-xs" />
          <button onClick={() => void create()} disabled={busy || scopes.length === 0}
            className="rounded-lg bg-accent/20 px-4 py-2 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">crear código</button>
        </div>
        {offerOpen?.code && (
          <div className="mt-3 rounded-xl border border-accent/30 bg-accent/[0.07] p-3">
            <div className="glass-num text-2xl font-semibold tracking-[0.18em] text-white">{formatPairCode(offerOpen.code)}</div>
            {qr && <svg className="mt-2 h-40 w-40" viewBox={`0 0 ${qr.size} ${qr.size}`}
              role="img" aria-label="Código QR de emparejamiento" shapeRendering="crispEdges">
              <rect width={qr.size} height={qr.size} fill="#fff" />
              <path d={qr.path} fill="#000" />
            </svg>}
            <p className="mt-1 break-all font-mono text-[11px] text-white/60">{link}</p>
            <p className="mt-1 text-xs text-white/45">Un solo uso. Caduca a las {new Date(offerOpen.expiresAt).toLocaleTimeString()}. Abre el enlace en el dispositivo, o escribe el código en su pantalla de acceso.</p>
            <div className="mt-2 flex gap-2">
              <button onClick={() => void copy(link)} className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-white/75 transition hover:border-white/25">copiar enlace</button>
              <button onClick={() => void run(() => cancelPairing(offerOpen.id), "código cancelado")} className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-white/75 transition hover:border-white/25">cancelar código</button>
            </div>
          </div>
        )}
      </fieldset>

      {(state.devices ?? []).length === 0
        ? <p className="font-mono text-[11px] text-white/45">ningún dispositivo emparejado</p>
        : (
          <ul className="grid gap-2">
            {(state.devices ?? []).map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-white/90">{d.label || "sin nombre"}</div>
                  <div className="font-mono text-[10px] text-white/45">visto {ago(d.lastSeenAt)} · emparejado {new Date(d.createdAt).toLocaleDateString()}</div>
                </div>
                <div className="flex gap-1">
                  {SCOPE_INFO.filter((s) => d.scopes.includes(s.id)).map((s) => (
                    <button key={s.id} disabled={busy || d.scopes.length === 1} title={d.scopes.length === 1 ? "es su único permiso: revoca el dispositivo" : `quitar «${s.label}»`}
                      onClick={() => void run(() => setDeviceScopes(d.id, d.scopes.filter((x) => x !== s.id)), `«${s.label}» quitado`)}
                      className="glass-chip px-2 py-0.5 font-mono text-[10px] text-white/75 enabled:hover:text-amber-200 disabled:cursor-default">{s.label}{d.scopes.length > 1 ? " ×" : ""}</button>
                  ))}
                </div>
                <button disabled={busy} onClick={() => { if (window.confirm(`¿Revocar «${d.label || d.id}»?`)) void run(() => revokeDevice(d.id), "dispositivo revocado"); }}
                  className="rounded-lg border border-red-400/30 px-2.5 py-1 text-xs text-red-300/90 transition hover:border-red-400/60">revocar</button>
              </li>
            ))}
          </ul>
        )}
      {msg && <p className="mt-2 font-mono text-[11px] text-white/55" role="status">{msg}</p>}
    </div>
  );
}
