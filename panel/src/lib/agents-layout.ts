import { useSyncExternalStore } from "react";

export type AgentsLayout = "classic" | "spaces";
export const AGENTS_LAYOUT_KEY = "mt3k.agentsLayout";
const CHANGE = "mt3k:agents-layout";

// Preferencia de diseño: misma receta que term-renderer (storage + evento propio)
/** Espacios es el diseño por defecto (Mondo, 2026-11-28); solo "classic" vuelve a la vista anterior */
export const parseAgentsLayout = (value: string | null): AgentsLayout =>
  value === "classic" ? "classic" : "spaces";

let memory: AgentsLayout | undefined;

function read(): AgentsLayout {
  try {
    return memory ?? parseAgentsLayout(localStorage.getItem(AGENTS_LAYOUT_KEY));
  } catch {
    return memory ?? "spaces";
  }
}

export function setAgentsLayout(value: AgentsLayout) {
  try {
    localStorage.setItem(AGENTS_LAYOUT_KEY, value);
    memory = undefined;
  } catch {
    memory = value;
  }
  window.dispatchEvent(new Event(CHANGE));
}

function subscribe(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === AGENTS_LAYOUT_KEY || event.key === null) {
      memory = undefined;
      notify();
    }
  };
  window.addEventListener(CHANGE, notify);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(CHANGE, notify);
    window.removeEventListener("storage", storage);
  };
}

export function useAgentsLayout() {
  return [useSyncExternalStore(subscribe, read, () => "spaces"), setAgentsLayout] as const;
}