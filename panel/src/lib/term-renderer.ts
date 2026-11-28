import { Component, useSyncExternalStore, type ReactNode } from "react";

export type TermRenderer = "html" | "xterm";
export const TERM_RENDERER_KEY = "mt3k.termRenderer";
const CHANGE = "mt3k:term-renderer";
export const parseTermRenderer = (value: string | null): TermRenderer => value === "html" ? "html" : "xterm";
let memory: TermRenderer | undefined;
function read(): TermRenderer {
  try { return memory ?? parseTermRenderer(localStorage.getItem(TERM_RENDERER_KEY)); }
  catch { return memory ?? "xterm"; }
}
export function setTermRenderer(value: TermRenderer) {
  try { localStorage.setItem(TERM_RENDERER_KEY, value); memory = undefined; }
  catch { memory = value; }
  window.dispatchEvent(new Event(CHANGE));
}
function subscribe(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === TERM_RENDERER_KEY || event.key === null) { memory = undefined; notify(); }
  };
  window.addEventListener(CHANGE, notify);
  window.addEventListener("storage", storage);
  return () => { window.removeEventListener(CHANGE, notify); window.removeEventListener("storage", storage); };
}
export function useTermRenderer() {
  return [useSyncExternalStore(subscribe, read, () => "xterm"), setTermRenderer] as const;
}

/** Failure is local to this view; never overwrite the user's preference. */
export class TerminalBoundary extends Component<{ children: ReactNode; onFailure: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed ? null : this.props.children; }
}
