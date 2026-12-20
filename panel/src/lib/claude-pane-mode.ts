import { stripNonSgr } from "./ansi.ts";

export const CLAUDE_PANE_MODES = [
  ["manual mode on", "Manual"],
  ["accept edits on", "Aceptar ediciones"],
  ["plan mode on", "Plan"],
  ["auto mode on", "Automático"],
] as const;

export type ClaudePaneMode = typeof CLAUDE_PANE_MODES[number][0];

export function readClaudePaneMode(screen: string): ClaudePaneMode | undefined {
  const lines = stripNonSgr(screen).replace(/\x1b\[[\d;:]*m/g, "").trimEnd().split("\n");
  let prompt = lines.length - 1;
  while (prompt >= 0 && !/^\s*❯/.test(lines[prompt])) prompt--;
  if (prompt < 0 || !/^\s*❯\s*$/.test(lines[prompt])) return;
  const footer = lines.slice(prompt + 1).filter(line => line.trim());
  if (footer.length > 5 || footer.some(line => /enter to (confirm|select)|esc to cancel/i.test(line))) return;
  return CLAUDE_PANE_MODES.find(([mode]) =>
    footer.some(line => /^\s*[⏵⏸]+\s/.test(line) && line.includes(mode)))?.[0];
}
