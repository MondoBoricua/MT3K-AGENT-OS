const OPEN = {
  effort: ["/", "e", "f", "f", "o", "r", "t"],
  model: ["/", "m", "o", "d", "e", "l"],
};
const TIME_LIMIT_MS = 15000;
const MAX_KEYS = 28;

const screenLines = (screen) => String(screen ?? "")
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  .replace(/\r/g, "")
  .trimEnd().split("\n");

function codexFooter(lines) {
  for (const line of lines.slice(-6)) {
    const match = /^\s{2,}(.+?)\s+([a-z]+(?: high)?)\s+·\s+\//i.exec(line);
    if (match) return { model: match[1], effort: match[2] };
  }
}

export function emptyPaneSettingPrompt(screen, name) {
  const lines = screenLines(screen);
  let index = lines.length - 1;
  while (index >= 0 && !/^\s*[❯›]/.test(lines[index])) index--;
  if (index < 0) return false;
  const footer = lines.slice(index + 1).filter(line => line.trim());
  if (footer.length > 5 || footer.some(line => /enter to (?:confirm|select)|esc (?:to cancel|back)|to queue message/i.test(line))) return false;
  if (name === "claude") {
    return /^\s*❯\s*$/.test(lines[index]) && footer.some(line =>
      /^\s*[⏵⏸]+\s+(?:manual mode on|accept edits on|plan mode on|auto mode on)\b/.test(line));
  }
  return /^\s*›\s+(?:Ask Codex to do anything|Find and fix a bug in @filename|Improve documentation in @filename|Explain this codebase|Summarize recent commits)\s*$/.test(lines[index]) &&
    Boolean(codexFooter(lines)) && !lines.slice(Math.max(0, index - 7), index).some(line => /^\s*• Working\b/.test(line));
}

function slashSuggestion(screen, name, kind) {
  const lines = screenLines(screen).slice(-17).filter(line => line.trim());
  const command = `/${kind}`;
  if (name === "codex") {
    const prompt = lines.findLastIndex(line => /^\s*›\s+\/model\s*$/.test(line));
    return prompt > 0 && /^\s*›\s+\/model\s+choose what model and reasoning effort to use\s*$/i.test(lines[prompt - 1]) &&
      Boolean(codexFooter(lines));
  }
  const selected = lines.findLastIndex(line => /^\s{2,}❯\s+/.test(line));
  const description = kind === "effort" ? "Set the model's effort level" : "Switch model";
  return selected > 1 && lines[selected].trim().startsWith(`❯ ${command} `) &&
    lines[selected].includes(description) && lines[selected - 2].trim().replace(/\s+/g, " ") === `❯ ${command}`;
}

function parsePicker(screen, stage) {
  const lines = screenLines(screen);
  const rawFooter = lines.at(-1)?.trim() ?? "";
  const header = {
    "claude-effort": /^\s*Effort\s*$/,
    "claude-model": /^\s*Select model\s*$/,
    "codex-model": /^\s*Select Model and Effort\s*$/,
    "codex-effort": /^\s*Select Reasoning Level for (.+?)\s*$/,
  }[stage];
  const index = lines.findLastIndex(line => header.test(line));
  if (index < 0) return null;
  const body = lines.slice(index + 1, -1);
  if (stage === "claude-effort") {
    if (!rawFooter.includes("s to use this session only")) return null;
    const bar = body.find(line => line.includes("▲"));
    const row = body.find(line => /^\s*low\s+medium\b/i.test(line));
    if (!bar || !row) return null;
    const opts = [...row.matchAll(/\b(?:low|medium|high|xhigh|max|ultra)\b/gi)];
    const caret = bar.indexOf("▲");
    const selected = opts.reduce((best, next, i) =>
      Math.abs(next.index + next[0].length / 2 - caret) < Math.abs(opts[best].index + opts[best][0].length / 2 - caret) ? i : best, 0);
    return { options: opts.map(match => match[0]), selected };
  }
  if (stage === "claude-model" && !rawFooter.includes("s to use this session only")) return null;
  if (stage === "codex-effort" && !/\bs session\b/.test(rawFooter)) return null;
  if (stage === "codex-model" && !/\benter select\b/.test(rawFooter)) return null;
  const options = [];
  const confirmations = [];
  let selected = -1;
  let current = -1;
  for (const line of body) {
    const match = /^\s*([❯›])?\s*\d+\.\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [label, description] = match[2].split(/\s{2,}/);
    if (/^(?:More reasoning…|Other|Custom)/i.test(label)) continue;
    if (/\(current\)|✔/.test(label)) current = options.length;
    if (match[1]) selected = options.length;
    options.push(label.replace(/\s*(?:\((?:current|default)\)|✔)\s*/gi, "").trim());
    confirmations.push(stage === "claude-model"
      ? (description?.split(/ · | ·$/)[0].match(/(?:currently )?([A-Za-z]+ [0-9.]+)\)?$/)?.[1] ?? options.at(-1))
      : options.at(-1));
  }
  return options.length && selected >= 0 && new Set(options).size === options.length
    ? { options, confirmations, selected, current, model: header.exec(lines[index])?.[1] }
    : null;
}

const matches = (first, second) => first?.toLowerCase() === second?.toLowerCase();
const error = (err, status = 409) => ({ ok: false, err, status });
class SettingFailure extends Error {}

const nap = () => new Promise(resolve => setTimeout(resolve, 90));

export function createPaneSetting({ inspect, read, press, now = Date.now, pause = nap }) {
  const active = new Set();
  const apply = async ({ paneId, kind, value } = {}) => {
    if (typeof paneId !== "string" || !paneId || !Object.hasOwn(OPEN, kind) ||
        typeof value !== "string" || !value || value.length > 100) return error("Ajuste inválido", 400);
    if (active.has(paneId)) return error("Ya hay un ajuste en curso en este panel");
    active.add(paneId);
    const deadline = now() + TIME_LIMIT_MS;
    let steps = 0;
    let opened = false;
    let committed = false;
    let pane;
    const tap = async (keys, expected) => {
      if (now() >= deadline || steps + keys.length > MAX_KEYS) throw new SettingFailure("Se alcanzó el límite de navegación");
      steps += keys.length;
      if (!await press(paneId, keys, pane, expected, deadline)) throw new SettingFailure("No se pudo enviar una tecla al selector");
    };
    const poll = async (interpret, stopAt = deadline) => {
      for (let i = 0; i < 5 && now() < stopAt; i++) {
        const result = interpret(await read(paneId));
        if (result) return result;
        if (i < 4) await pause();
      }
      return null;
    };
    const dismiss = async () => {
      const stopAt = now() + 5000;
      if (!await press(paneId, ["esc"], pane, undefined, stopAt)) throw new SettingFailure("No se pudo cerrar el selector");
      const returned = await poll(screen => {
        if (emptyPaneSettingPrompt(screen, pane.name)) return "idle";
        if (pane.name === "codex" && parsePicker(screen, "codex-model")) return "model";
        return null;
      }, stopAt);
      if (returned === "model") {
        if (!await press(paneId, ["esc"], pane, screen => parsePicker(screen, "codex-model"), stopAt)) throw new SettingFailure("No se pudo cerrar el selector de modelo");
        if (!await poll(screen => emptyPaneSettingPrompt(screen, pane.name), stopAt)) throw new SettingFailure("La pantalla no volvió al prompt vacío");
      } else if (!returned) {
        await read(paneId);
        throw new SettingFailure("La pantalla no volvió al prompt vacío");
      }
      opened = false;
    };
    try {
      pane = await inspect(paneId);
      if (!pane || !["claude", "codex"].includes(pane.name)) return error("No hay un agente compatible en primer plano");
      if (pane.status !== "idle") return error("La sesión no está inactiva");
      if (!emptyPaneSettingPrompt(pane.screen, pane.name)) return error("La pantalla no muestra un prompt vacío");
      const initialFooter = codexFooter(screenLines(pane.screen));
      const codex = pane.name === "codex";
      let stage = codex ? "codex-model" : `claude-${kind}`;
      opened = true;
      const command = codex ? "model" : kind;
      await tap(OPEN[command], screen => emptyPaneSettingPrompt(screen, pane.name));
      if (!await poll(screen => slashSuggestion(screen, pane.name, command))) {
        throw new SettingFailure("La pantalla no mostró la sugerencia del comando");
      }
      await tap(["enter"], screen => slashSuggestion(screen, pane.name, command));
      let picker = await poll(screen => parsePicker(screen, stage));
      if (!picker) throw new SettingFailure("La pantalla no mostró el selector esperado");
      const move = async (wanted) => {
        while (picker.options[picker.selected] !== wanted) {
          const target = picker.options.indexOf(wanted);
          if (target < 0) throw new SettingFailure("El valor no aparece en el selector");
          const direction = Math.sign(target - picker.selected);
          const previous = picker;
          const horizontal = stage === "claude-effort";
          await tap([direction < 0 ? (horizontal ? "left" : "up") : (horizontal ? "right" : "down")], screen => {
            const current = parsePicker(screen, stage);
            return current?.selected === previous.selected && current.options.join("\0") === previous.options.join("\0");
          });
          picker = await poll(screen => {
            const next = parsePicker(screen, stage);
            return next?.selected === previous.selected + direction &&
              next.options.join("\0") === previous.options.join("\0") ? next : null;
          });
          if (!picker) throw new SettingFailure("La pantalla no confirmó el desplazamiento esperado");
        }
      };
      if (codex && (kind === "effort" || value !== "?")) {
        const targetModel = kind === "effort" ? picker.options[picker.current] : value;
        if (!targetModel) throw new SettingFailure("El selector no indicó el modelo actual");
        await move(targetModel);
        const verifiedModel = parsePicker(await read(paneId), stage);
        if (verifiedModel?.options[verifiedModel.selected] !== targetModel) throw new SettingFailure("La pantalla cambió antes de elegir el modelo");
        await tap(["enter"], screen => {
          const current = parsePicker(screen, "codex-model");
          return current?.options[current.selected] === targetModel;
        }); // This verified stage labels Enter “select”.
        stage = "codex-effort";
        picker = await poll(screen => {
          const parsed = parsePicker(screen, stage);
          return matches(parsed?.model, targetModel) ? parsed : null;
        });
        if (!picker) throw new SettingFailure("La pantalla no mostró el selector de esfuerzo del modelo");
      }
      if (value === "?") {
        const { options } = picker;
        await dismiss();
        return { ok: true, options };
      }
      const desired = codex && kind === "model"
        ? picker.options.find(option => matches(option, initialFooter?.effort))
        : value;
      if (!desired) throw new SettingFailure("El nuevo modelo no ofrece el esfuerzo actual");
      await move(desired);
      const expectedClaudeValue = picker.confirmations?.[picker.selected] ?? value;
      const beforeCommit = await read(paneId);
      const verified = parsePicker(beforeCommit, stage);
      if (!verified || verified.options[verified.selected] !== desired) throw new SettingFailure("La pantalla cambió antes de confirmar");
      await tap(["s"], screen => {
        const current = parsePicker(screen, stage);
        return current?.options[current.selected] === desired &&
          (stage !== "codex-effort" || matches(current.model, verified.model));
      });
      committed = true;
      const confirmed = await poll(screen => {
        if (!emptyPaneSettingPrompt(screen, pane.name)) return false;
        if (codex) {
          const footer = codexFooter(screenLines(screen));
          return footer && matches(footer[kind], value) && matches(footer[kind === "model" ? "effort" : "model"],
            kind === "model" ? initialFooter?.effort : initialFooter?.model);
        }
        const pattern = kind === "effort" ? /Set effort level to (.+?) \(this session only\)/i
          : /Set model to (.+?) (?:for this session only|\(this session only\))/i;
        const lines = screenLines(screen);
        const commandLine = lines.findLastIndex(line => line.trim().replace(/\s+/g, " ") === `❯ /${kind}`);
        const prompt = lines.findLastIndex(line => /^\s*❯\s*$/.test(line));
        if (commandLine < 0 || prompt <= commandLine) return false;
        return lines.slice(commandLine + 1, prompt).some(line => {
          const option = pattern.exec(line)?.[1];
          return matches(option, expectedClaudeValue) ||
            (kind === "model" && option?.toLowerCase().startsWith(expectedClaudeValue.toLowerCase() + " "));
        });
      });
      if (!confirmed) throw new SettingFailure("La pantalla volvió sin una confirmación del cambio para esta sesión");
      return { ok: true, value };
    } catch (failure) {
      if (opened) {
        try {
          if (!committed || !emptyPaneSettingPrompt(await read(paneId), pane?.name)) await dismiss();
        } catch { /* Keep the original bounded failure. */ }
      }
      return error(failure instanceof SettingFailure ? failure.message : "No se pudo verificar el estado del selector");
    } finally {
      active.delete(paneId);
    }
  };
  return Object.assign(apply, { isActive: paneId => active.has(paneId) });
}
