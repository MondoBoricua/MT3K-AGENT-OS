// Ajuste "dónde se abren las sesiones nuevas" (data/launch-backend.json): parte pura, sin disco.
export const LAUNCH_BACKENDS = ["tmux", "herdr"];

/** Texto crudo del archivo → "tmux" | "herdr". Ausente, JSON corrupto o valor fuera de la lista → "tmux". */
export function parseLaunchBackend(rawText) {
  if (typeof rawText !== "string") return "tmux";
  try {
    const b = JSON.parse(rawText)?.backend;
    return LAUNCH_BACKENDS.includes(b) ? b : "tmux";
  } catch {
    return "tmux";
  }
}

/**
 * Elección efectiva: lo que el usuario guardó manda; sin elección guardada (archivo ausente, corrupto o con un valor
 * fuera de la lista) el valor por defecto es "herdr" si Herdr está instalado en este host y "tmux" si no.
 * Devuelve también `explicit` para distinguir una elección del usuario del valor por defecto.
 */
export function resolveLaunchBackend(rawText, herdrInstalled) {
  let saved = null;
  if (typeof rawText === "string") {
    try {
      const b = JSON.parse(rawText)?.backend;
      if (LAUNCH_BACKENDS.includes(b)) saved = b;
    } catch { /* corrupto: se trata como sin elección */ }
  }
  if (saved) return { backend: saved, explicit: true };
  return { backend: herdrInstalled === true ? "herdr" : "tmux", explicit: false };
}
