export function readPanePrompt(
  screen: string,
  agent: "claude" | "codex",
  options?: { styled?: boolean },
): { lines: string[]; index: number; empty: boolean } | null;
