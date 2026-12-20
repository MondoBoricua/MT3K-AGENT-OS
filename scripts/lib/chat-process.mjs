import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";

const execute = promisify(execFile);
export async function command(bin, args, timeout = 2500) {
  return (await execute(bin, args, { timeout, killSignal: "SIGKILL", maxBuffer: 2 ** 20,
    env: { ...process.env, LC_ALL: "C" } })).stdout;
}

export async function processEnv(pid) {
  let fields;
  if (process.platform === "linux") {
    fields = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
  } else {
    const args = ["-p", String(pid), "-o", "command="];
    const [full, bare] = await Promise.all(["eww", "-ww"].map(flag => command("ps", [flag,...args])));
    const argv = bare.trimEnd();
    if (!argv || !full.startsWith(argv)) return {};
    fields = full.slice(argv.length).trim().split(/\s+(?=[A-Za-z_]\w*=)/);
  }
  const env = {};
  for (const field of fields) {
    const match = /^(CLAUDE_CONFIG_DIR)=(.*)$/.exec(field);
    if (match) env[match[1]] = match[2];
  }
  return env;
}

export function candidates(output, root) {
  const rows = output.split("\n").flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.+?)\s*$/.exec(line);
    return m ? [m.slice(1)] : [];
  });
  const tree = new Set([String(root)]);
  for (let i = 0; root && i < 20; i++) {
    const prev = tree.size;
    for (const [pid, parent] of rows) if (tree.has(parent)) tree.add(pid);
    if (prev === tree.size) break;
  }
  return rows.flatMap(([pid,,group,fg,path]) => {
    const name = basename(path);
    return (!root || tree.has(pid)) && group === fg && ["claude","codex"].includes(name)
      ? [{pid:Number(pid),name}] : [];
  });
}

const columns = "pid=,ppid=,pgid=,tpgid=,comm=";
const processes = async () => command("ps", ["-axww", "-o", columns]);

export async function tmuxProcess(id, row, run = command) {
  const [pane,pid,tty,...cwd] = row.split("|");
  if (pane !== id || !/^\/dev\/(?:tty[\w.-]+|pts\/\d+)$/.test(tty)) return null;
  const proc = await foreground(pid, () => run("ps", ["-ww", "-t", tty, "-o", columns]));
  return proc && { ...proc, cwd:cwd.join("|") };
}

export async function foreground(root, list = processes) {
  if (!/^[1-9]\d*$/.test(String(root))) return null;
  const matches = candidates(await list(), root);
  return matches.length === 1 ? matches[0] : null;
}

export async function hcProcess(detail, lookup = foreground) {
  const fg = detail.foreground;
  const proc = Number.isSafeInteger(fg?.pid) && fg.pid > 0 && ["claude","codex"].includes(fg.name)
    ? fg : await lookup(detail.pid ?? fg?.pid);
  return proc && { pid: proc.pid, name: proc.name, cwd: fg?.cwd || detail.cwd };
}

// pane process-info supplies the shell PID and foreground group independently
// of the pane title. Refuse multiple agents or a mismatched pane response.
export async function h9Process(info, lookup = foreground) {
  if (!info) return null;
  const rows = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
  const agents = rows.filter(p => Number.isSafeInteger(p?.pid) && p.pid > 0 &&
    ["claude","codex"].includes(p.name));
  if (agents.length > 1) return null;
  if (agents.length) {
    const [{pid,name,cwd}] = agents;
    return {pid,name,cwd};
  }
  const proc = await lookup(info.shell_pid);
  return proc && {...proc, cwd:rows.find(p => p?.pid === proc.pid)?.cwd};
}
