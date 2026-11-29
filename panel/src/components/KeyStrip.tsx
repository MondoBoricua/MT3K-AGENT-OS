// Teclas de navegación para TUIs (menús de Claude/Codex, cambio de modo): las comparten el Mosaico y Espacios.
export const TERMINAL_KEYS = [
  { k: "Up", label: "↑", title: "Arriba" },
  { k: "Down", label: "↓", title: "Abajo" },
  { k: "Left", label: "←", title: "Izquierda" },
  { k: "Right", label: "→", title: "Derecha" },
  { k: "Enter", label: "↵", title: "Enter" },
  { k: "Escape", label: "esc", title: "Escape" },
  { k: "Tab", label: "tab", title: "Tab" },
  { k: "ShiftTab", label: "⇧ modo", title: "Shift+Tab: cambia el modo de permisos" },
  // El TUI mueve su propia conversación (Grok, Codex): la rueda del visor solo recorre el historial del terminal.
  { k: "PageUp", label: "pg↑", title: "Página arriba dentro del agente" },
  { k: "PageDown", label: "pg↓", title: "Página abajo dentro del agente" },
] as const;

type Props = { disabled?: boolean; onKey: (key: string) => void; className?: string };

export default function KeyStrip({ disabled, onKey, className = "" }: Props) {
  return (
    <div className={`flex items-center gap-1.5 overflow-x-auto overscroll-x-contain py-0.5 [scrollbar-width:none] ${className}`}>
      {TERMINAL_KEYS.map((btn) => (
        <button
          key={btn.k}
          type="button"
          disabled={disabled}
          onClick={() => onKey(btn.k)}
          title={btn.title}
          aria-label={btn.title}
          className="min-w-11 flex-1 shrink-0 whitespace-nowrap rounded-lg border border-ink-line bg-ink-850/60 px-2 py-1.5 font-mono text-xs max-sm:min-h-11 text-white/80 transition hover:border-accent/40 active:bg-accent/20 active:text-accent disabled:opacity-40"
        >
          {btn.label}
        </button>
      ))}
    </div>
  );
}
