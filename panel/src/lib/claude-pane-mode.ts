import { readClaudeFooterMode, readPanePrompt, type ClaudeFooterMode } from "../../../scripts/lib/pane-prompt.mjs";

export const CLAUDE_PANE_MODES = [
  ["manual mode on", "Manual"],
  ["accept edits on", "Aceptar ediciones"],
  ["plan mode on", "Plan"],
  ["auto mode on", "Automático"],
] as const;

export type ClaudePaneMode = ClaudeFooterMode;

export function readClaudePaneMode(screen: string, styled?: boolean): ClaudePaneMode | undefined {
  const prompt = readPanePrompt(screen, "claude", { styled });
  if (!prompt?.empty) return;
  return readClaudeFooterMode(prompt.lines.slice(prompt.index + 1));
}
