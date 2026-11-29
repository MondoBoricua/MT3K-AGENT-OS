import { useState } from "react";
// Per-agent brand logo (real SVGs in /public/logos). Agents without a brand mark
// fall back to a generic terminal glyph. Dimmed + desaturated when offline.
// "shell" is the panel's own mark for a plain terminal; the rest are the agents' brand logos.
const BRAND = new Set(["claude", "codex", "grok", "copilot", "cursor", "antigravity", "opencode", "deepseek", "zcode", "hermes", "junie", "shell"]);
const BASE = import.meta.env.BASE_URL;

function GenericGlyph({ className, dim }: { className: string; dim: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      className={`${className} shrink-0 ${dim}`}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m7 9 3 3-3 3M13.5 15H17" />
    </svg>
  );
}

export default function AgentLogo({
  id,
  logo,
  online = true,
  className = "h-[18px] w-[18px]",
}: {
  id: string;
  logo?: string;
  online?: boolean;
  className?: string;
}) {
  const dim = online ? "" : "opacity-40 grayscale";
  const [customFailed, setCustomFailed] = useState(false);
  // Logo explícito en la fila (p. ej. agents.local.json) — solo si el SVG existe en /logos/
  const customSlug = logo && !customFailed ? logo : null;
  if (customSlug) {
    return (
      <img
        src={`${BASE}logos/${customSlug}.svg`}
        alt=""
        aria-hidden
        className={`${className} shrink-0 object-contain ${dim}`}
        onError={() => setCustomFailed(true)}
      />
    );
  }
  if (BRAND.has(id)) {
    return <img src={`${BASE}logos/${id}.svg`} alt="" aria-hidden className={`${className} shrink-0 object-contain ${dim}`} />;
  }
  return <GenericGlyph className={className} dim={dim} />;
}

/** Logo inside a rounded tile, with an optional status dot on its corner (lists where the row is the session). */
export function AgentAvatar({
  id,
  logo,
  online = true,
  dotClassName,
  dotTitle,
  glow,
}: {
  id: string;
  logo?: string;
  online?: boolean;
  dotClassName?: string;
  dotTitle?: string;
  /** halo around the tile for sessions that are doing something: working or waiting for the user */
  glow?: "working" | "blocked";
}) {
  const halo = glow === "working"
    ? "border-emerald-400/45 bg-emerald-400/[0.07] shadow-[0_0_12px_-3px] shadow-emerald-400/70"
    : glow === "blocked"
      ? "border-amber-400/55 bg-amber-400/[0.08] shadow-[0_0_12px_-3px] shadow-amber-400/80"
      : "border-white/10 bg-white/[0.04]";
  return (
    <span className={`relative grid h-7 w-7 shrink-0 place-items-center rounded-lg border transition-shadow ${halo}`}>
      <AgentLogo id={id} logo={logo} online={online} className="h-4 w-4" />
      {dotClassName && (
        <span title={dotTitle} className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-ink-900 ${dotClassName}`} />
      )}
    </span>
  );
}

const STACK_LIMIT = 3;

/** Overlapping logos of the distinct agents in a group, plus how many did not fit. */
export function AgentLogoStack({ agents }: { agents: readonly { id: string; logo?: string; online?: boolean }[] }) {
  const distinct = agents.filter((a, i) => agents.findIndex((b) => b.id === a.id) === i);
  if (distinct.length === 0) return null;
  const shown = distinct.slice(0, STACK_LIMIT);
  const hidden = distinct.length - shown.length;
  return (
    <span className="flex shrink-0 items-center">
      {shown.map((a, i) => (
        <span key={a.id} className={`grid h-[18px] w-[18px] place-items-center rounded-full border border-white/10 bg-ink-850 ${i > 0 ? "-ml-1.5" : ""}`}>
          <AgentLogo id={a.id} logo={a.logo} online={a.online ?? true} className="h-3 w-3" />
        </span>
      ))}
      {hidden > 0 && <span className="ml-1 font-mono text-[9px] text-white/40">+{hidden}</span>}
    </span>
  );
}
