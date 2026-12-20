import { readPanePrompt } from "../../../scripts/lib/pane-prompt.mjs";

export const CLAUDE_PANE_MODES = [
  ["manual mode on", "Manual"],
  ["accept edits on", "Aceptar ediciones"],
  ["plan mode on", "Plan"],
  ["auto mode on", "Automático"],
] as const;

export type ClaudePaneMode = typeof CLAUDE_PANE_MODES[number][0];

export function readClaudePaneMode(screen: string, styled?: boolean): ClaudePaneMode | undefined {
  const prompt = readPanePrompt(screen, "claude", { styled });
  if (!prompt?.empty) return;
  const footer = prompt.lines.slice(prompt.index + 1).filter(line => line.trim());
  if (footer.length > 5 || footer.some(line => /enter to (confirm|select)|esc to cancel/i.test(line))) return;
  return CLAUDE_PANE_MODES.find(([mode]) =>
    footer.some(line => /^\s*[⏵⏸]+\s/.test(line) && line.includes(mode)))?.[0];
}
