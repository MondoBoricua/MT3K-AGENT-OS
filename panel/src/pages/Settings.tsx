import { ThemeSelector } from "../components/ThemeSelector";
import { useEffect, useState } from "react";
import type { Manifest } from "../types";
import { herdrChoice } from "../lib/herdr-pane";
import { getStatus, removeProject, reingest, getHosts, saveHost, removeHost, toggleHost, moveHost, updateFleet, getMacros, saveMacros, getRestoreConfig, setRestoreConfig, getLaunchBackend, setLaunchBackend, getNetwork, setNetwork, type LaunchBackend, type LaunchBackendState, type NetworkScope, type NetworkState, type SystemStatus, type FedHost } from "../lib/api";
import { fmt } from "../lib/ui";
import { loadSoundSettings, saveSoundSettings, type SoundSettings } from "../lib/alert-sounds";
import { playAlertSequence, unlockAudio } from "../lib/alert-audio";
import { GLASS_MODES, getGlassMode, setGlassMode, type GlassMode } from "../lib/glass";
import { useHerdrLive, useKittyImages, useTermRenderer } from "../lib/term-renderer";
import { Devices } from "../components/Devices";

const REFRESH_KEY = "mt3k.refreshMs";
const INTERVALS = [
  { label: "Off", v: 0 }, { label: "5s", v: 5000 }, { label: "15s", v: 15000 }, { label: "30s", v: 30000 },
];

function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export default function Settings({ manifest, onChanged }: { manifest: Manifest | null; onChanged: () => void }) {
  const [st, setSt] = useState<SystemStatus | null>(null);
  const [busy, setBusy] = useState("");
  const [glass, setGlass] = useState<GlassMode>(getGlassMode);
  const pickGlass = (mode: GlassMode) => { setGlassMode(mode); setGlass(mode); };
  const [termRenderer, setTermRenderer] = useTermRenderer();
  const [herdrLive, setHerdrLive] = useHerdrLive();
  const [kittyImages, setKittyImages] = useKittyImages();
  const [refreshMs, setRefreshMs] = useState<number>(() => Number(localStorage.getItem(REFRESH_KEY) ?? 10000));

  // avisos sonoros (por dispositivo, se guardan al cambiar)
  const [sound, setSound] = useState<SoundSettings>(() => loadSoundSettings());
  const patchSound = (patch: Partial<SoundSettings>) => {
    const next = { ...sound, ...patch };
    setSound(next);
    saveSoundSettings(next);
    if (patch.enabled) void unlockAudio();
  };
  const tryCue = (kind: "blocked" | "done") => { void playAlertSequence([kind], sound.volume, true); };

  const refresh = () => getStatus().then(setSt);
  useEffect(() => { refresh(); }, []);

  // federated hosts (data/hosts.json) — list + add/edit + remove, with a reachability probe
  const [hosts, setHosts] = useState<FedHost[]>([]);
  const [hId, setHId] = useState(""); // set while editing an existing host, so renames don't fork a new entry
  const [hName, setHName] = useState("");
  const [hUrl, setHUrl] = useState("");
  const [hToken, setHToken] = useState("");
  const [hMsg, setHMsg] = useState("");
  const loadHosts = () => getHosts().then((r) => setHosts(r?.hosts ?? []));
  useEffect(() => { loadHosts(); }, []);
  const doSaveHost = async () => {
    if (!hUrl.trim() || busy) return;
    setBusy("save-host"); setHMsg("");
    const r = await saveHost({ id: hId || undefined, name: hName.trim() || undefined, url: hUrl.trim(), token: hToken.trim() || undefined });
    setBusy("");
    if (r?.ok) {
      setHMsg(r.reachable ? `✓ ${r.id} conectado` : `⚠ guardado, pero no responde${r.status === 401 ? " (token rechazado)" : ""}`);
      setHId(""); setHName(""); setHUrl(""); setHToken("");
      loadHosts();
    } else setHMsg(r?.err ? `error: ${r.err}` : "no se pudo guardar");
  };
  const doMoveHost = async (id: string, dir: -1 | 1) => { await moveHost(id, dir); loadHosts(); };
  // fleet ops
  const [fleetBusy, setFleetBusy] = useState(false);
  const [fleetMsg, setFleetMsg] = useState("");
  const doUpdateFleet = async () => {
    if (fleetBusy || !window.confirm("¿Empujar la versión de ESTE host (server + panel) a todos los hosts federados prendidos? Se reinician solos.")) return;
    setFleetBusy(true); setFleetMsg("empaquetando y empujando…");
    const r = await updateFleet();
    setFleetBusy(false);
    if (r?.ok && r.results) setFleetMsg(`${r.sizeKB}KB → ` + r.results.map((x) => `${x.id}: ${x.ok ? "✓" : `✗ ${x.err ?? x.status}`}`).join(" · "));
    else setFleetMsg(r?.err ?? "falló el push");
    setTimeout(loadHosts, 4000); // hosts reboot → reprobe
  };
  // quick-prompts (macros) editor
  const [macrosText, setMacrosText] = useState("");
  const [macrosMsg, setMacrosMsg] = useState("");
  useEffect(() => { getMacros().then((r) => setMacrosText((r?.macros ?? []).join("\n"))); }, []);
  const doSaveMacros = async () => {
    const r = await saveMacros(macrosText.split("\n").map((m) => m.trim()).filter(Boolean));
    setMacrosMsg(r?.ok ? `guardados ${r.macros?.length ?? 0} — aplican al próximo abrir de terminal` : (r?.err ?? "error"));
  };
  // session restore config (data/restore.json)
  const [autoRestore, setAutoRestore] = useState(false);
  const [restoreCfgMsg, setRestoreCfgMsg] = useState("");
  useEffect(() => { getRestoreConfig().then((r) => { if (r?.ok) setAutoRestore(!!r.auto); }); }, []);
  const doToggleAutoRestore = async (next: boolean) => {
    setAutoRestore(next);
    setRestoreCfgMsg("");
    const r = await setRestoreConfig(next);
    if (r?.ok) {
      setAutoRestore(!!r.auto);
      setRestoreCfgMsg(r.auto ? "✓ restauración automática activada (20s tras arrancar)" : "✓ restauración automática desactivada");
    } else {
      setAutoRestore(!next);
      setRestoreCfgMsg(r?.err ?? "error al guardar");
    }
  };
  // where NEW sessions are opened (data/launch-backend.json): tmux | herdr — this host's own setting
  const [launchBackend, setLaunchBackendState] = useState<LaunchBackendState | null>(null);
  const [launchBackendMsg, setLaunchBackendMsg] = useState("");
  useEffect(() => { getLaunchBackend().then((r) => { if (r?.ok) setLaunchBackendState(r); }); }, []);
  const [launchBackendSaving, setLaunchBackendSaving] = useState(false);
  const doSetLaunchBackend = async (next: LaunchBackend) => {
    if (!launchBackend || launchBackendSaving || (next === launchBackend.backend && launchBackend.explicit !== false)) return; // clic sobre el valor por defecto lo fija
    setLaunchBackendSaving(true);
    setLaunchBackendMsg("");
    const r = await setLaunchBackend(next);
    if (r?.ok) {
      // the shown value is what the server stored, not what was clicked
      const stored = r.backend ?? next;
      setLaunchBackendState((cur) => (cur ? { ...cur, backend: stored, explicit: true } : cur));
      setLaunchBackendMsg(stored === "herdr" ? "✓ las sesiones nuevas se abrirán en Herdr" : "✓ las sesiones nuevas se abrirán en tmux");
    } else {
      setLaunchBackendMsg(r?.err ?? "error al guardar");
    }
    setLaunchBackendSaving(false);
  };
  const herdrOpt = herdrChoice(launchBackend?.herdr);

  // alcance de red del servidor (data/network.json): solo este equipo (local) | red local (lan)
  const [network, setNetworkState] = useState<NetworkState | null>(null);
  const [networkMsg, setNetworkMsg] = useState("");
  const [networkSaving, setNetworkSaving] = useState(false);
  useEffect(() => { getNetwork().then((r) => { if (r?.ok) setNetworkState(r); }); }, []);
  const doSetNetwork = async (next: NetworkScope) => {
    if (!network || networkSaving || network.forced || !network.canChange || next === network.scope) return;
    setNetworkSaving(true);
    setNetworkMsg("");
    const r = await setNetwork(next);
    if (r?.ok) {
      // el servidor vuelve a escuchar tras responder: el mensaje sale del alcance REAL, leído después
      setNetworkMsg("aplicando…");
      let fresh: NetworkState | null = null;
      for (let attempt = 0; attempt < 8 && !fresh?.ok; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 400 + attempt * 300));
        fresh = await getNetwork();
      }
      if (fresh?.ok) {
        setNetworkState(fresh);
        if (fresh.scope !== next) setNetworkMsg("no se pudo aplicar: el servidor volvió al alcance anterior (mira el log)");
        else setNetworkMsg(next === "local" ? "✓ el panel solo responde en este equipo" : "✓ el panel ya responde en la red local");
      } else {
        setNetworkMsg("guardado, pero el panel no respondió al comprobarlo; recarga la página");
      }
    } else {
      setNetworkMsg(r?.err ?? "error al guardar");
    }
    setNetworkSaving(false);
  };
  const doToggleHost = async (h: FedHost) => {
    const r = await toggleHost(h.id, !h.disabled);
    if (!r?.ok) setHMsg(r?.err ?? "no se pudo cambiar el estado");
    loadHosts();
  };
  const doRemoveHost = async (id: string) => {
    if (!confirm(`¿Quitar el host "${id}" de la federación? (no toca nada en ese host)`)) return;
    setBusy(id); await removeHost(id); await loadHosts(); setBusy("");
  };
  const editHost = (h: FedHost) => { setHId(h.id); setHName(h.name); setHUrl(h.url); setHToken(""); setHMsg(`editando ${h.id} — deja el token vacío para mantener el actual`); };

  const pickInterval = (v: number) => {
    setRefreshMs(v);
    localStorage.setItem(REFRESH_KEY, String(v));
    window.dispatchEvent(new Event("mt3k:refresh-change"));
  };
  const doReingest = async () => { setBusy("reingest"); await reingest(); await refresh(); onChanged(); setBusy(""); };
  const doRemove = async (id: string) => {
    if (!confirm(`¿Dejar de trackear "${id}"? (no borra el repo ni su grafo)`)) return;
    setBusy(id); await removeProject(id); await refresh(); onChanged(); setBusy("");
  };

  const rows = [
    ["graphify", st?.graphify ?? "…"],
    ["uptime del server", st ? fmtDur(st.uptimeMs) : "…"],
    ["LAN", st?.lan ?? "…"],
    ["proyectos", String(st?.projects ?? "…")],
    ["skills", String(st?.skills ?? "…")],
    ["última ingesta", st?.lastIngest ? new Date(st.lastIngest).toLocaleString() : "…"],
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6">
      <div className="mb-6">
        <h1 className="text-xl font-semibold">Settings</h1>
        <p className="font-mono text-xs text-white/45">configuración del OS · todo file-based</p>
      </div>

      <div className="mb-5"><ThemeSelector /></div>

      {/* appearance: device-local, changes nothing on the server */}
      <div className="surface mb-5 p-5">
        <div className="mb-1 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Apariencia · efecto cristal</div>
        <p className="mb-3 text-xs text-white/45">Solo en este dispositivo. Los terminales nunca llevan desenfoque. Si el sistema pide menos transparencia, el panel se vuelve opaco aunque elijas Cristal.</p>
        <div role="radiogroup" aria-label="efecto cristal" className="grid gap-2 sm:grid-cols-3">
          {GLASS_MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={glass === m.id} tabIndex={glass === m.id ? 0 : -1} onClick={() => pickGlass(m.id)}
              onKeyDown={(e) => {
                const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
                if (!step) return;
                e.preventDefault();
                const i = GLASS_MODES.findIndex((x) => x.id === glass);
                pickGlass(GLASS_MODES[(i + step + GLASS_MODES.length) % GLASS_MODES.length].id);
                const group = e.currentTarget.parentElement;
                requestAnimationFrame(() => group?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
              }}
              className={`rounded-2xl border p-3 text-left transition ${glass === m.id ? "border-accent/60 bg-accent/15 shadow-[inset_0_1px_0_rgb(255_255_255/0.12)]" : "border-white/10 bg-white/[0.03] hover:border-white/25"}`}>
              <span aria-hidden className="mb-2 block h-10 overflow-hidden rounded-xl border border-white/10"
                style={{ background: "radial-gradient(60px 40px at 20% 30%, oklch(58% 0.22 25 / 0.8), transparent), radial-gradient(70px 50px at 85% 80%, oklch(46% 0.16 285 / 0.9), transparent), oklch(12% 0.014 270)" }}>
                <span className="mx-auto mt-2 block h-6 w-2/3 rounded-lg border border-white/20"
                  style={m.id === "full" ? { background: "oklch(100% 0 0 / 0.1)", backdropFilter: "blur(6px)", WebkitBackdropFilter: "blur(6px)" } : m.id === "lite" ? { background: "oklch(21% 0.02 270 / 0.86)" } : { background: "oklch(19% 0.018 270)" }} />
              </span>
              <span className="block text-sm font-medium">{m.label}</span>
              <span className="block font-mono text-[11px] text-white/45">{m.hint}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        {/* system */}
        <div className="surface p-5">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Sistema</div>
          <div className="space-y-2 text-sm">
            {rows.map(([k, v]) => (
              <div key={k} className="flex items-center justify-between border-b border-white/[0.07] pb-2 last:border-0">
                <span className="text-white/50">{k}</span>
                {k === "LAN" ? (
                  <button onClick={() => navigator.clipboard?.writeText(`http://${v}`)} title="copiar URL"
                    className="flex items-center gap-1.5 font-mono text-white/85 transition hover:text-accent">
                    {v} <span className="text-[11px] text-white/40">⧉</span>
                  </button>
                ) : (
                  <span className="font-mono text-white/85">{v}</span>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* daemon / live refresh */}
        <div className="surface p-5">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Daemon · auto-refresh</div>
          <p className="mb-3 text-xs text-white/45">Cada cuánto el OS re-escanea los agentes vivos y el estado.</p>
          <div className="flex gap-2">
            {INTERVALS.map((i) => (
              <button key={i.v} onClick={() => pickInterval(i.v)}
                className={`rounded-lg border px-3 py-1.5 text-xs transition ${refreshMs === i.v ? "border-accent/50 bg-accent/15 text-accent" : "border-ink-line text-white/55 hover:text-white"}`}>
                {i.label}
              </button>
            ))}
          </div>
          <button onClick={doReingest} disabled={!!busy}
            className="mt-5 w-full rounded-lg border border-ink-line bg-ink-800/60 px-3 py-2 text-sm text-white/80 transition hover:border-accent/50 disabled:opacity-40">
            {busy === "reingest" ? "re-ingestando…" : "↻ Re-ingestar todos los proyectos"}
          </button>
        </div>

        {/* federated hosts — other panels this one aggregates (manual, one-way) */}
        <div className="surface p-5 lg:col-span-2">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Hosts federados</div>
          <p className="mb-3 text-xs text-white/45">
            Otros paneles MT3K que este host agrega al muro (manual y unidireccional — ellos nunca se conectan aquí).
            Necesitas la URL del panel remoto y su <span className="font-mono">MT3K_TOKEN</span>.
          </p>
          <div className="space-y-2">
            {hosts.map((h, i) => (
              <div key={h.id} className={`flex items-center justify-between gap-3 rounded-lg border border-ink-line bg-ink-850/40 px-3 py-2 ${h.disabled ? "opacity-55" : ""}`}>
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${h.disabled ? "bg-white/25" : h.reachable ? "bg-emerald-400 shadow-[0_0_6px] shadow-emerald-400" : "bg-red-400/70"}`}
                    title={h.disabled ? "apagado" : h.reachable ? "conectado" : "no responde"} />
                  <div className="min-w-0">
                    <span className="text-sm font-medium">{h.name}</span>
                    <a href={h.url} target="_blank" rel="noopener noreferrer" title={`abrir el panel de ${h.name}`}
                      className="ml-2 font-mono text-[11px] text-white/40 underline decoration-white/20 underline-offset-2 transition hover:text-accent hover:decoration-accent/60">{h.url} ↗</a>
                    {h.disabled && <span className="ml-2 font-mono text-[10px] text-white/45">apagado</span>}
                    {!h.hasToken && <span className="ml-2 font-mono text-[10px] text-amber-300/80">sin token</span>}
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  {/* reorder — hosts.json order is the wall order */}
                  <button onClick={() => doMoveHost(h.id, -1)} disabled={!!busy || i === 0} title="subir"
                    className="rounded-md border border-ink-line px-2 py-1 font-mono text-[11px] text-white/50 transition hover:border-accent/50 hover:text-accent disabled:opacity-25">▲</button>
                  <button onClick={() => doMoveHost(h.id, 1)} disabled={!!busy || i === hosts.length - 1} title="bajar"
                    className="rounded-md border border-ink-line px-2 py-1 font-mono text-[11px] text-white/50 transition hover:border-accent/50 hover:text-accent disabled:opacity-25">▼</button>
                  {/* on/off without deleting: url + token stay saved, the wall just stops aggregating it */}
                  <button onClick={() => doToggleHost(h)} disabled={!!busy}
                    className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition disabled:opacity-40 ${h.disabled ? "border-emerald-400/40 text-emerald-300/90 hover:bg-emerald-400/10" : "border-ink-line text-white/60 hover:border-amber-400/50 hover:text-amber-300"}`}>
                    {h.disabled ? "▶ prender" : "⏻ apagar"}
                  </button>
                  <button onClick={() => editHost(h)} disabled={!!busy}
                    className="rounded-md border border-ink-line px-2.5 py-1 font-mono text-[11px] text-white/60 transition hover:border-accent/50 hover:text-accent disabled:opacity-40">
                    editar
                  </button>
                  <button onClick={() => doRemoveHost(h.id)} disabled={!!busy}
                    className="rounded-md border border-red-500/30 px-2.5 py-1 font-mono text-[11px] text-red-300/80 transition hover:bg-red-500/10 disabled:opacity-40">
                    {busy === h.id ? "…" : "quitar"}
                  </button>
                </div>
              </div>
            ))}
            {hosts.length === 0 && <p className="py-2 font-mono text-xs text-white/35">ningún host federado — este panel solo muestra sus propios agentes.</p>}
          </div>
          {/* add / edit form */}
          <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_1.4fr_1.4fr_auto]">
            <input value={hName} onChange={(e) => setHName(e.target.value)} placeholder="nombre (ej. coding)" spellCheck={false}
              className="glass-field px-3 py-2 font-mono text-base text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none sm:text-xs" />
            <input value={hUrl} onChange={(e) => setHUrl(e.target.value)} placeholder="http://192.168.1.x:4288" spellCheck={false} autoCapitalize="off"
              onKeyDown={(e) => { if (e.key === "Enter") doSaveHost(); }}
              className="glass-field px-3 py-2 font-mono text-base text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none sm:text-xs" />
            <input value={hToken} onChange={(e) => setHToken(e.target.value)} placeholder={hId ? "token (vacío = mantener)" : "MT3K_TOKEN del host"} type="password" spellCheck={false}
              onKeyDown={(e) => { if (e.key === "Enter") doSaveHost(); }}
              className="glass-field px-3 py-2 font-mono text-base text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none sm:text-xs" />
            <button onClick={doSaveHost} disabled={!hUrl.trim() || busy === "save-host"}
              className="rounded-lg bg-accent/20 px-4 py-2 text-sm font-medium text-accent transition hover:bg-accent/30 disabled:opacity-40">
              {busy === "save-host" ? "probando…" : hId ? "guardar" : "＋ agregar"}
            </button>
          </div>
          {hMsg && <p className={`mt-2 font-mono text-[11px] ${hMsg.startsWith("✓") ? "text-emerald-300" : hMsg.startsWith("⚠") || hMsg.startsWith("error") ? "text-amber-300" : "text-white/45"}`}>{hMsg}</p>}
        </div>

        {/* projects */}
        <div className="surface p-5 lg:col-span-2">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Actualizar flota</div>
          <p className="mb-3 text-sm text-white/55">Empuja el server + panel de <b>este host</b> a todos los federados prendidos (bundle limpio, sin data) y los reinicia. Úsalo desde el host donde acabas de actualizar el código.</p>
          <div className="mb-2 flex items-center gap-3">
            <button onClick={doUpdateFleet} disabled={fleetBusy || hosts.filter((h) => !h.disabled).length === 0}
              className="rounded-lg border border-accent/40 bg-accent/15 px-4 py-2 font-mono text-xs font-medium text-accent transition hover:bg-accent/25 disabled:opacity-40">
              {fleetBusy ? "empujando…" : "⇪ actualizar flota"}
            </button>
            {fleetMsg && <span className="font-mono text-[11px] text-white/55">{fleetMsg}</span>}
          </div>
        </div>

        <div className="surface p-5">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Quick prompts (macros)</div>
          <p className="mb-2 text-sm text-white/55">Los botones ⚡ del compose del terminal — uno por línea, host-local.</p>
          <textarea value={macrosText} onChange={(e) => setMacrosText(e.target.value)} rows={4} spellCheck={false}
            className="mb-2 w-full resize-y glass-field px-3 py-2 font-mono text-xs text-white placeholder:text-white/30 focus:border-accent/50 focus:outline-none" />
          <div className="flex items-center gap-3">
            <button onClick={doSaveMacros} className="rounded-lg border border-ink-line px-3 py-1.5 font-mono text-xs text-white/70 transition hover:border-accent/50 hover:text-accent">guardar</button>
            {macrosMsg && <span className="font-mono text-[11px] text-white/55">{macrosMsg}</span>}
          </div>
        </div>

        <div className="surface p-5">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Sesiones</div>
          <p className="mb-3 text-sm text-white/55">
            El panel guarda una instantánea de las sesiones locales en <span className="font-mono text-xs">data/session-snapshot.json</span> para ofrecer restaurarlas tras un reinicio.
          </p>
          <label className="flex cursor-pointer items-center gap-2.5 text-sm text-white/85">
            <input
              type="checkbox"
              checked={autoRestore}
              onChange={(e) => void doToggleAutoRestore(e.target.checked)}
              className="accent-[oklch(62%_0.23_25)]"
            />
            <span>Restaurar sesiones automáticamente al arrancar</span>
          </label>
          {restoreCfgMsg && <p className="mt-2 font-mono text-[11px] text-white/55">{restoreCfgMsg}</p>}

          <div className="mt-5 border-t border-ink-line pt-4">
            <div className="mb-2 text-sm text-white/85">Visor de terminal (este dispositivo)</div>
            <div role="radiogroup" aria-label="Renderer de terminal" className="flex gap-2">
              {([["xterm", "xterm"], ["html", "html"]] as const).map(([value, label]) => {
                const on = termRenderer === value;
                return (
                  <button key={value} type="button" role="radio" aria-checked={on}
                    onClick={() => setTermRenderer(value)}
                    className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition ${on ? "border-accent/60 bg-accent/12 text-accent" : "border-ink-line text-white/70 hover:border-accent/50 hover:text-accent"}`}>
                    {label}
                  </button>
                );
              })}
            </div>
            <label className="mt-3 flex cursor-pointer items-center gap-2.5 text-sm text-white/85">
              <input
                type="checkbox"
                checked={herdrLive}
                onChange={(e) => setHerdrLive(e.target.checked)}
                className="accent-[oklch(62%_0.23_25)]"
              />
              <span>Terminal en vivo (Herdr)</span>
            </label>
            <label className="mt-2.5 flex cursor-pointer items-center gap-2.5 text-sm text-white/85">
              <input
                type="checkbox"
                checked={kittyImages}
                disabled={!herdrLive}
                onChange={(e) => setKittyImages(e.target.checked)}
                className="accent-[oklch(62%_0.23_25)] disabled:opacity-40"
              />
              <span className={herdrLive ? "" : "opacity-50"}>Imágenes en el terminal</span>
            </label>
            <p className="mt-1.5 text-xs text-white/45">
              Conecta directo al stream de Herdr Core local en Espacios, Mosaico y pantalla completa (incluyendo gráficos Kitty si están activos). Si no está disponible o eliges html, vuelve a instantáneas.
            </p>
          </div>

          <div className="mt-5 border-t border-ink-line pt-4">
            <div className="mb-2 text-sm text-white/85">Abrir terminales con</div>
            <div role="radiogroup" aria-label="Abrir terminales con" className="flex gap-2">
              {([["tmux", "tmux", false], ["herdr", "Herdr", herdrOpt.disabled]] as const).map(([value, label, disabled]) => {
                const on = launchBackend?.backend === value;
                return (
                  <button key={value} type="button" role="radio" aria-checked={on} disabled={disabled || !launchBackend || launchBackendSaving}
                    onClick={() => void doSetLaunchBackend(value)}
                    className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${on ? "border-accent/60 bg-accent/12 text-accent" : "border-ink-line text-white/70 hover:border-accent/50 hover:text-accent"}`}>
                    {label}
                  </button>
                );
              })}
            </div>
            {herdrOpt.hint && <p className="mt-2 font-mono text-[11px] text-white/55">{herdrOpt.hint}</p>}
            {launchBackend?.explicit === false && (
              <p className="mt-2 font-mono text-[11px] text-white/55">
                Valor por defecto: {launchBackend.backend === "herdr" ? "Herdr, porque está instalado en este host" : "tmux, porque Herdr no está instalado en este host"}.{launchBackend.herdr.installed ? " Elige uno para fijarlo." : ""}
              </p>
            )}
            <p className="mt-2 text-xs text-white/45">Vale para las sesiones nuevas de este host; los hosts federados siguen su propio ajuste.</p>
            {launchBackendMsg && <p className="mt-2 font-mono text-[11px] text-white/55">{launchBackendMsg}</p>}
          </div>

          <div className="mt-5 border-t border-ink-line pt-4">
            <div className="mb-2 text-sm text-white/85">Acceso al panel</div>
            <div role="radiogroup" aria-label="Acceso al panel" className="flex gap-2">
              {([["local", "Solo este equipo"], ["lan", "Red local"]] as const).map(([value, label]) => {
                const on = network?.scope === value;
                return (
                  <button key={value} type="button" role="radio" aria-checked={on}
                    disabled={!network || networkSaving || network.forced || !network.canChange}
                    onClick={() => void doSetNetwork(value)}
                    className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${on ? "border-accent/60 bg-accent/12 text-accent" : "border-ink-line text-white/70 hover:border-accent/50 hover:text-accent"}`}>
                    {label}
                  </button>
                );
              })}
            </div>
            {network?.scope === "local" && (
              <p className="mt-2 text-xs text-white/45">
                Otros equipos (tu teléfono, la flota federada y "update fleet") no pueden llegar a este panel mientras esté así.
              </p>
            )}
            {network?.scope === "lan" && network.urls.length > 0 && (
              <p className="mt-2 font-mono text-[11px] text-white/55">
                Accesible en: {network.urls.join(" · ")}
              </p>
            )}
            {network?.scope === "lan" && !network.tokenSet && (
              <p className="mt-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
                Cualquiera en esta red puede abrir el panel y escribir en tus terminales. Para protegerlo, arranca el servidor con MT3K_TOKEN.
              </p>
            )}
            {network?.forced && (
              <p className="mt-2 font-mono text-[11px] text-white/55">
                Fijado por la variable MT3K_LOCAL_ONLY del servicio.
              </p>
            )}
            {network && !network.forced && !network.canChange && (
              <p className="mt-2 font-mono text-[11px] text-white/55">
                Solo se puede cambiar desde el propio equipo (http://localhost:{st?.port ?? 4288}).
              </p>
            )}
            {networkMsg && <p className="mt-2 font-mono text-[11px] text-white/55">{networkMsg}</p>}
          </div>
        </div>

        <Devices lanUrls={network?.scope === "lan" ? network.urls : []} />

        <div className="surface p-5">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Alertas sonoras</div>
          <label className="flex cursor-pointer items-center gap-2.5 text-sm text-white/85">
            <input type="checkbox" checked={sound.enabled} onChange={(e) => patchSound({ enabled: e.target.checked })} className="accent-[oklch(62%_0.23_25)]" />
            <span>Avisar con sonido</span>
          </label>
          <div className="mt-3 flex flex-col gap-2 pl-6">
            <label className="flex cursor-pointer items-center gap-2.5 text-sm text-white/75">
              <input type="checkbox" checked={sound.blocked} disabled={!sound.enabled} onChange={(e) => patchSound({ blocked: e.target.checked })} className="accent-[oklch(62%_0.23_25)]" />
              <span>Cuando un agente necesita input</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2.5 text-sm text-white/75">
              <input type="checkbox" checked={sound.done} disabled={!sound.enabled} onChange={(e) => patchSound({ done: e.target.checked })} className="accent-[oklch(62%_0.23_25)]" />
              <span>Cuando un agente termina</span>
            </label>
          </div>
          <label className="mt-4 flex items-center gap-3 text-sm text-white/75">
            <span>Volumen</span>
            <input type="range" min={0} max={1} step={0.05} value={sound.volume} onChange={(e) => patchSound({ volume: Number(e.target.value) })}
              aria-label="Volumen de las alertas" className="flex-1 accent-[oklch(62%_0.23_25)]" />
            <span className="w-9 text-right font-mono text-[11px] text-white/55">{Math.round(sound.volume * 100)}%</span>
          </label>
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={() => tryCue("blocked")} aria-label="Probar sonido de input"
              className="rounded-lg border border-ink-line px-3 py-1.5 font-mono text-xs text-white/70 transition hover:border-accent/50 hover:text-accent">Probar · input</button>
            <button type="button" onClick={() => tryCue("done")} aria-label="Probar sonido de terminado"
              className="rounded-lg border border-ink-line px-3 py-1.5 font-mono text-xs text-white/70 transition hover:border-accent/50 hover:text-accent">Probar · terminó</button>
          </div>
          <p className="mt-3 text-xs text-white/45">Se guarda en este dispositivo. El navegador solo deja sonar después de que toques la página.</p>
        </div>

        <div className="surface p-5 lg:col-span-2">
          <div className="mb-3 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-white/50"><span className="text-accent">✦</span> Proyectos trackeados</div>
          <div className="space-y-2">
            {(manifest?.projects ?? []).map((p) => (
              <div key={p.id} className="flex items-center justify-between rounded-lg border border-ink-line bg-ink-850/40 px-3 py-2">
                <div className="min-w-0">
                  <span className="text-sm font-medium">{p.name}</span>
                  <span className="ml-2 font-mono text-[11px] text-white/40">{fmt(p.files)} files · {p.clusters} clusters</span>
                </div>
                <button onClick={() => doRemove(p.id)} disabled={!!busy}
                  className="rounded-md border border-red-500/30 px-2.5 py-1 font-mono text-[11px] text-red-300/80 transition hover:bg-red-500/10 disabled:opacity-40">
                  {busy === p.id ? "…" : "untrack"}
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
