// The input is a rendered frame with SGR, not an unpainted terminal byte stream.
const MAX_SCREEN = 256 * 1024;
const codexHints = new Set([
  "Ask Codex to do anything",
  "Find and fix a bug in @filename",
  "Improve documentation in @filename",
  "Explain this codebase",
  "Summarize recent commits",
]);
const ansi = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[([0-?]*)([ -/]*)([@-~])/g;
const separator = /^─{3,}\s*$/;
const codexFooter = /^\s{2,}.+\s+·\s+\//;
const claudeFooter = /^\s*[⏵⏸]+\s+(manual mode on|accept edits on|plan mode on|auto mode on|bypass permissions on)\b/;

export function readClaudeFooterMode(footer) {
  const lines = footer.filter(line => line.trim());
  if (lines.length > 5 || lines.some(line => /enter to (?:confirm|select)|esc (?:to cancel|back)|to queue message/i.test(line))) return;
  const modes = lines.flatMap(line => claudeFooter.exec(line)?.[1] ?? []);
  return modes.length === 1 ? modes[0] : undefined;
}

function renderedRows(screen) {
  let dim = false, bold = false, reverse = false, foreground = "", background = "";
  function apply(parameters) {
    // RGB and indexed color components cannot act as separate SGR opcodes.
    const codes = parameters.replace(/(38|48|58):2::/g, "$1:2:").split(/[;:]/).map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) {
        dim = bold = reverse = false;
        foreground = background = "";
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 7) reverse = true;
      else if (code === 22) dim = bold = false;
      else if (code === 27) reverse = false;
      else if (code === 39) foreground = "";
      else if (code === 49) background = "";
      else if (code >= 30 && code <= 37 || code >= 90 && code <= 97) foreground = String(code);
      else if (code >= 40 && code <= 47 || code >= 100 && code <= 107) background = String(code);
      else if (code === 38 || code === 48 || code === 58) {
        const mode = codes[i + 1];
        const length = mode === 2 ? 4 : mode === 5 ? 2 : 0;
        const channels = codes.slice(i + 2, i + length + 1);
        const color = channels.length === length - 1 &&
          channels.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
          ? [mode, ...channels].join(";") : "";
        if (code === 38) foreground = color;
        if (code === 48) background = color;
        if (!length || i + length >= codes.length) break;
        i += length;
      }
    }
  }
  return screen.replace(/\r/g, "").split("\n").map(line => {
    let offset = 0;
    const cells = [];
    function append(text) {
      const style = {dim: dim && !bold && !reverse, foreground, background, reverse, ordinary: !bold && !reverse};
      for (const character of text) cells.push({character, ...style});
    }
    for (const match of line.matchAll(ansi)) {
      append(line.slice(offset, match.index));
      if (match[3] === "m" && !match[2]) apply(match[1]);
      offset = match.index + match[0].length;
    }
    append(line.slice(offset));
    return cells;
  });
}

function ghost(cell, agent) {
  if (cell.dim) return true;
  if (!cell.ordinary || agent !== "claude") return false;
  return cell.foreground === "90" || cell.foreground === "2;168;168;168";
}

function brailleParticle(cell) {
  if (!cell.ordinary || cell.background !== "2;65;69;76" || !/^[\u2800-\u28ff]$/u.test(cell.character)) return false;
  const [mode, r, g, b] = cell.foreground.split(";").map(Number);
  return mode === 2 && r >= 65 && b <= 190 && r <= g && g <= b && b - r <= 12;
}

function styledContent(cells, agent, { decoratedHint = false, allowCursor = false } = {}) {
  let decorationStarted = false;
  let whitespace = 0;
  let seenText = false;
  let inverseCursor = false;
  let ghostTail = false;
  for (const cell of cells) {
    if (/^\s$/u.test(cell.character)) {
      whitespace++;
      continue;
    }
    if (!ghost(cell, agent)) {
      // The repaint can render a block cursor over the first hint cell without
      // retaining its dim attribute. Require a styled tail before accepting it.
      if (allowCursor && !seenText && cell.reverse && agent === "claude") {
        inverseCursor = true;
        seenText = true;
        whitespace = 0;
        continue;
      }
      // Codex can draw animated gray Braille particles after its startup hint.
      if (!decoratedHint || (!decorationStarted && whitespace < 2) || !brailleParticle(cell)) return false;
      decorationStarted = true;
    } else ghostTail = true;
    seenText = true;
    whitespace = 0;
  }
  return seenText && (!inverseCursor || ghostTail);
}

export function readPanePrompt(screen, agent, {styled = /\x1b\[[\d;:]*m/.test(screen)} = {}) {
  if (typeof screen !== "string" || screen.length > MAX_SCREEN ||
      (agent !== "claude" && agent !== "codex")) return null;
  const rows = renderedRows(screen.replace(/\r?\n+$/u, ""));
  const lines = rows.map(row => row.map(cell => cell.character).join(""));
  const prompt = agent === "claude" ? /^❯/u : /^›/u;
  let index = lines.findLastIndex(line => prompt.test(line));
  if (index < 0) return null;
  if (agent === "claude") {
    // A multiline draft may contain its own prompt glyph. Between the actual
    // composer borders, the first prompt glyph belongs to the input widget.
    const lowerBorder = lines.findIndex((line, offset) => offset > index && separator.test(line));
    const upperBorder = lowerBorder > index ? lines.findLastIndex((line, offset) => offset < index && separator.test(line)) : -1;
    if (upperBorder >= 0) index = lines.findIndex((line, offset) => offset > upperBorder && prompt.test(line));
  }
  // The first space after the marker is the prompt widget’s separator.
  const markEnd = /^[❯›][ \u00a0]?/u.exec(lines[index])[0].length;
  const text = lines[index].slice(markEnd);
  const decoratedHint = agent === "codex" && codexHints.has(text.replace(/[\u2800-\u28ff]+/gu, "").trim());
  let empty = !text || (styled
    ? styledContent(rows[index].slice(markEnd), agent, {decoratedHint, allowCursor:true})
    : agent === "claude" ? /^Try "[^"\r\n]+"$/u.test(text) : codexHints.has(text));
  // A wrapped user draft may start on the next row. Stop only at the known
  // composer separator or status footer; callers verify the footer itself.
  for (let next = index + 1; empty && next < lines.length; next++) {
    const line = lines[next];
    if (agent === "claude" ? separator.test(line) || claudeFooter.test(line) : codexFooter.test(line)) break;
    const particles = decoratedHint && rows[next].some(brailleParticle) && rows[next].every(cell => /^\s$/u.test(cell.character) || brailleParticle(cell));
    if (line.length && (!styled || !particles && !styledContent(rows[next], agent))) empty = false;
  }
  return {lines, index, empty};
}
