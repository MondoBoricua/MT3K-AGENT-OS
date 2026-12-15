// Etiqueta discreta para sesiones de chat ACP en listas, chips y encabezados.
export function ChatBadge() {
  return (
    <span
      title="sesión de chat ACP"
      className="shrink-0 rounded border border-violet-400/35 bg-violet-400/15 px-1 font-mono text-[10px] font-medium text-violet-200"
    >
      chat
    </span>
  );
}

// Etiqueta discreta para chats que ejecutan herramientas con --always-approve (Grok Build).
export function AlwaysApproveBadge() {
  return (
    <span
      title="herramientas aprobadas automáticamente (--always-approve)"
      className="shrink-0 rounded border border-amber-400/35 bg-amber-400/10 px-1.5 font-mono text-[10px] font-medium text-amber-200"
    >
      always-approve
    </span>
  );
}
