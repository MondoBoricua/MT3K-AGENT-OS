// The agent's own status line ("· Forming… (33s · ↓ 2.3k tokens)") read from the terminal screen,
// so the chat can show how long a turn has been running without mirroring the raw terminal.
export type PaneProgress = { elapsed?: string; tokens?: string };

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;
const STATUS_LINE = /^\s*\S{1,2}\s+\p{L}[\p{L}'-]*(?:…|\.\.\.)?\s+\((.+)\)\s*$/u;
const ELAPSED = /(?:^|[\s·•(])((?:\d+h\s+)?(?:\d+m\s+)?\d+s)(?=$|[\s·•)])/;
const TOKENS = /([\d.,]+k?)\s+tokens/i;
const LINES_FROM_BOTTOM = 40;

export function readPaneProgress(screen: string): PaneProgress | undefined {
  const lines = screen.replace(ANSI, "").split("\n").slice(-LINES_FROM_BOTTOM).reverse();
  for (const line of lines) {
    const detail = STATUS_LINE.exec(line)?.[1];
    if (!detail) continue;
    const elapsed = ELAPSED.exec(detail)?.[1].replace(/\s+/g, " ");
    const tokens = TOKENS.exec(detail)?.[1];
    if (elapsed || tokens) return { elapsed, tokens };
  }
}

const RULE_LINE = /^\s*[─━═-]{8,}\s*$/;
// Private-use glyphs (Kitty image placeholders, icon fonts) and the marks stacked on them draw as boxes in a web font.
const UNDRAWABLE = /[\u{E000}-\u{F8FF}\u{F0000}-\u{10FFFF}][\u0300-\u036F]*/gu;
const ACTIVITY_LINES = 10;

/** The last lines the agent printed above its prompt box, cleaned for a plain-text preview. */
export function readPaneActivity(screen: string): string[] {
  const lines = screen.replace(ANSI, "").split("\n").map(line => line.replace(UNDRAWABLE, "").trimEnd());
  const rules = lines.flatMap((line, index) => RULE_LINE.test(line) ? [index] : []);
  const promptTop = rules.length >= 2 ? rules[rules.length - 2] : lines.length;
  return lines.slice(0, promptTop).filter(line => line.trim() && line.trim() !== "[-]").slice(-ACTIVITY_LINES);
}

const TAIL_LINES = 14;

/** The last lines on screen, prompt box included: what a blocked session is asking (a permission, a question with options). */
export function readPaneTail(screen: string): string[] {
  return screen.replace(ANSI, "").split("\n").map(line => line.replace(UNDRAWABLE, "").trimEnd())
    .filter(line => line.trim() && line.trim() !== "[-]").slice(-TAIL_LINES);
}

export function progressLabel(progress?: PaneProgress): string {
  const parts = [progress?.elapsed, progress?.tokens && `${progress.tokens} tokens`].filter(Boolean);
  return parts.length ? `Trabajando… ${parts.join(" · ")}` : "Trabajando…";
}
