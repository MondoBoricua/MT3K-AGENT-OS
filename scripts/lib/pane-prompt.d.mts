export function readPanePrompt(
  screen: string,
  agent: "claude" | "codex",
  options?: { styled?: boolean },
): { lines: string[]; index: number; empty: boolean } | null;


export type ClaudeFooterMode = "manual mode on" | "accept edits on" | "plan mode on" | "auto mode on" | "bypass permissions on";
export function readClaudeFooterMode(footer: readonly string[]): ClaudeFooterMode | undefined;
