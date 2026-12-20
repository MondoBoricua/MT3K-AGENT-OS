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

export function progressLabel(progress?: PaneProgress): string {
  const parts = [progress?.elapsed, progress?.tokens && `${progress.tokens} tokens`].filter(Boolean);
  return parts.length ? `Trabajando… ${parts.join(" · ")}` : "Trabajando…";
}
