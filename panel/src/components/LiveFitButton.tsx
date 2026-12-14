import type React from "react";

type Props = {
  active: boolean;
  disabled?: boolean;
  onToggle: () => void;
  compact?: boolean;
};

/** Botón explícito «Ajustar a esta pantalla» para terminales Herdr Core en vivo. */
export function LiveFitButton({ active, disabled = false, onToggle, compact = false }: Props) {
  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (disabled) return;
    onToggle();
  };
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label="Ajustar a esta pantalla"
      aria-pressed={active}
      data-live-fit={active ? "1" : "0"}
      title={
        active
          ? "Ajustar a esta pantalla (activo · pulsa para volver al tamaño original)"
          : "Ajustar a esta pantalla"
      }
      onClick={handleClick}
      className={`rounded-lg border font-mono text-[11px] transition disabled:cursor-wait disabled:opacity-50 ${
        compact ? "px-1.5 py-0.5" : "px-2 py-1"
      } ${
        active
          ? "border-accent/60 bg-accent/20 text-accent shadow-[0_0_8px_rgba(56,189,248,0.2)]"
          : "border-ink-line text-white/65 hover:border-accent/50 hover:text-accent"
      }`}
    >
      <span aria-hidden>⇔</span>
      <span className="ml-1 hidden sm:inline">{active ? "Ajustado" : "Ajustar"}</span>
    </button>
  );
}
