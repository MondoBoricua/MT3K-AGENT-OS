// Glass mode (Settings → "Efecto cristal") and the two html attributes the glass stylesheet reads.
export type GlassMode = "full" | "lite" | "off";
export type FleetState = "idle" | "working" | "blocked";
const KEY = "mt3k.glass";
export const GLASS_MODES: { id: GlassMode; label: string; hint: string }[] = [
  { id: "full", label: "Cristal", hint: "desenfoque y fondo vivo" },
  { id: "lite", label: "Ligero", hint: "sin desenfoque, más rápido" },
  { id: "off", label: "Plano", hint: "sin transparencias" },
];

export function parseGlassMode(raw: string | null | undefined): GlassMode {
  return raw === "lite" || raw === "off" || raw === "full" ? raw : "full";
}
export function getGlassMode(): GlassMode {
  try { return parseGlassMode(localStorage.getItem(KEY)); } catch { return "full"; }
}
export function applyGlassMode(mode: GlassMode): void {
  document.documentElement.dataset.glass = mode;
}
export function setGlassMode(mode: GlassMode): void {
  try { localStorage.setItem(KEY, mode); } catch { /* private mode: applies to this page only */ }
  applyGlassMode(mode);
}

export function fleetState(running: number, waiting: number): FleetState {
  if (waiting > 0) return "blocked";
  return running > 0 ? "working" : "idle";
}
export function applyFleetState(state: FleetState): void {
  document.documentElement.dataset.fleet = state;
}

/** One delegated listener: the glass surface under a fine pointer gets --mx/--my for its highlight. */
export function installGlassPointer(): () => void {
  if (typeof window === "undefined") return () => {};
  // asked on every frame: a mouse can be plugged into a tablet after the page loaded
  const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
  let last: HTMLElement | null = null;
  let frame = 0;
  let ev: PointerEvent | null = null;
  const paint = () => {
    frame = 0;
    if (!ev) return;
    // the highlight is decoration: only the full mode pays for it
    if (document.documentElement.dataset.glass !== "full" || !fine.matches) { if (last) { last.style.removeProperty("--mx"); last.style.removeProperty("--my"); last = null; } return; }
    const el = (ev.target as Element | null)?.closest?.<HTMLElement>(".surface, .glass-sheen") ?? null;
    if (last && last !== el) { last.style.removeProperty("--mx"); last.style.removeProperty("--my"); }
    last = el;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty("--mx", `${ev.clientX - r.left}px`);
    el.style.setProperty("--my", `${ev.clientY - r.top}px`);
  };
  const onMove = (e: PointerEvent) => { ev = e; if (!frame) frame = requestAnimationFrame(paint); };
  const onVis = () => { if (document.hidden) document.documentElement.dataset.hidden = ""; else delete document.documentElement.dataset.hidden; };
  window.addEventListener("pointermove", onMove, { passive: true });
  document.addEventListener("visibilitychange", onVis);
  return () => { window.removeEventListener("pointermove", onMove); document.removeEventListener("visibilitychange", onVis); if (frame) cancelAnimationFrame(frame); };
}
