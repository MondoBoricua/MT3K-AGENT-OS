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
  return [useSyncExternalStore(subscribe, read, (): TermRenderer => "xterm"), setTermRenderer] as const;
}

export const HERDR_LIVE_PREF = "mt3k.herdrLive";
const LIVE_CHANGE = "mt3k:herdr-live";
export const parseHerdrLive = (value: string | null): boolean => value !== "0" && value !== "false";
let liveMemory: boolean | undefined;
function readHerdrLive(): boolean {
  try { return liveMemory ?? parseHerdrLive(localStorage.getItem(HERDR_LIVE_PREF)); }
  catch { return liveMemory ?? true; }
}
export function setHerdrLive(enabled: boolean) {
  try { localStorage.setItem(HERDR_LIVE_PREF, enabled ? "1" : "0"); liveMemory = undefined; }
  catch { liveMemory = enabled; }
  window.dispatchEvent(new Event(LIVE_CHANGE));
}
function subscribeHerdrLive(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === HERDR_LIVE_PREF || event.key === null) { liveMemory = undefined; notify(); }
  };
  window.addEventListener(LIVE_CHANGE, notify);
  window.addEventListener("storage", storage);
  return () => { window.removeEventListener(LIVE_CHANGE, notify); window.removeEventListener("storage", storage); };
}
export function useHerdrLive() {
  return [useSyncExternalStore(subscribeHerdrLive, readHerdrLive, () => true), setHerdrLive] as const;
}

export const KITTY_IMAGES_PREF = "mt3k.kittyImages";
const KITTY_IMAGES_CHANGE = "mt3k:kitty-images";
export const parseKittyImages = (value: string | null): boolean => value !== "0" && value !== "false";
let kittyImagesMemory: boolean | undefined;
function readKittyImages(): boolean {
  try { return kittyImagesMemory ?? parseKittyImages(localStorage.getItem(KITTY_IMAGES_PREF)); }
  catch { return kittyImagesMemory ?? true; }
}
export function setKittyImages(enabled: boolean) {
  try { localStorage.setItem(KITTY_IMAGES_PREF, enabled ? "1" : "0"); kittyImagesMemory = undefined; }
  catch { kittyImagesMemory = enabled; }
  window.dispatchEvent(new Event(KITTY_IMAGES_CHANGE));
}
function subscribeKittyImages(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === KITTY_IMAGES_PREF || event.key === null) { kittyImagesMemory = undefined; notify(); }
  };
  window.addEventListener(KITTY_IMAGES_CHANGE, notify);
  window.addEventListener("storage", storage);
  return () => { window.removeEventListener(KITTY_IMAGES_CHANGE, notify); window.removeEventListener("storage", storage); };
}
export function useKittyImages() {
  return [useSyncExternalStore(subscribeKittyImages, readKittyImages, () => true), setKittyImages] as const;
}

/** Failure is local to this view; never overwrite the user's preference. */
export class TerminalBoundary extends Component<{ children: ReactNode; onFailure: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed ? null : this.props.children; }
}
