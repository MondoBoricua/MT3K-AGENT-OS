import { open, realpath, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { join, isAbsolute, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { command, processEnv } from "./chat-process.mjs";

export async function historyRoot(home, config) {
  const base = await realpath(home);
  if (!isAbsolute(config)) throw Error();
  const root = await realpath(config);
  if (!root.startsWith(base + sep)) throw Error();
  return root;
}

async function inside(root, file) {
  const path = await realpath(file);
  if (!path.startsWith(root + sep) || (await lstat(file)).isSymbolicLink()) throw Error();
  const stat = await lstat(path);
  if (!stat.isFile()) throw Error();
  return { path, dev:stat.dev, ino:stat.ino };
}

async function checkedOpen({path,dev,ino}) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== dev || stat.ino !== ino) throw Error();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function claude(root, pid, start, cwd) {
  const sessions = join(root,"sessions");
  const handle = await checkedOpen(await inside(sessions, join(sessions,pid+".json")));
  try {
    const stat = await handle.stat();
    if (stat.size > 65536 || stat.mtimeMs < start) return;
    const buffer = Buffer.alloc(65537);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > 65536) return;
    const info = JSON.parse(buffer.toString("utf8",0,bytesRead));
    if (info.pid !== pid || typeof info.sessionId !== "string" || !/^[\w-]{1,128}$/.test(info.sessionId)) return;
    if (info.startedAt != null && (!Number.isFinite(info.startedAt) || info.startedAt < start)) return;
    if (info.cwd && cwd && info.cwd !== cwd && await realpath(info.cwd) !== await realpath(cwd)) return;
    const project = cwd || info.cwd;
    if (!project || !isAbsolute(project)) return;
    const slug = (info.cwd || project).replace(/[^a-zA-Z0-9]/g, "-");
    const dir = join(root,"projects",slug);
    return await inside(dir, join(dir,info.sessionId+".jsonl"));
  } finally { await handle.close(); }
}

async function codex(root, cwd, start) {
  if (!cwd || !Number.isSafeInteger(start)) return;
  if (!(await lstat(root)).isDirectory()) return;
  const index = await inside(root,join(root,"state_5.sqlite"));
  const guard = await checkedOpen(index);
  let rows;
  try {
    // SQLite reopens the pathname for sidecar discovery. These checks detect
    // persistent replacements, not a swap restored before the second check.
    rows = await threadRows(index.path,cwd,start);
    const check = await checkedOpen(index);
    await check.close();
  } finally { await guard.close(); }
  if (rows.length !== 1) return;
  const {rollout_path,model,reasoning_effort} = rows[0];
  if (!isAbsolute(rollout_path)) return;
  return {...await inside(join(root,"sessions"),rollout_path),model,effort:reasoning_effort};
}

async function threadRows(db, cwd, start) {
  const sql = "SELECT rollout_path,model,reasoning_effort FROM threads WHERE archived=0 AND originator='codex-tui' AND source IN ('cli','vscode') AND cwd=? AND created_at_ms BETWEEN ? AND ? LIMIT 2";
  let rows;
  const sqlite = await import("node:sqlite").catch(()=>null);
  if (sqlite) {
    const conn = new sqlite.DatabaseSync(db,{readOnly:true});
    try { rows = conn.prepare(sql).all(cwd,start,start+30000); }
    finally { conn.close(); }
  } else {
    const args = ["CAST(X'"+Buffer.from(cwd).toString("hex")+"' AS TEXT)",start,start+30000];
    rows = JSON.parse(await command("sqlite3",["-readonly","-json",db,sql.replace(/\?/g,()=>String(args.shift()))]) || "[]");
  }
  return rows;
}

const hidden = "•••";
// Credential-bearing commands retain only a known program and fixed subcommand.
const credentialMarker = /\b(?:authorization|bearer|(?:set-)?cookie)\b|(?:^|[\s"'?&#])(?:[\w-]*(?:token|key|secret|pass(?:word|wd|phrase)?|auth|cookie|sig|pwd)[\w-]*)["']?\s*[:=]|(?:^|[\s"'`])--[\w-]*(?:token|key|secret|pass(?:word|wd|phrase)?|auth|cookie|sig|pwd)[\w-]*\b|\b(?:token|key|secret|password|passwd|passphrase|pwd)\s+|_authToken\b|\b[a-z][\w+.-]*:\/\/[^\s/]+:[^\s/]*@/i;
const safeSubcommands = new Set(["docker login", "docker run", "docker compose", "npm config", "git remote", "git push", "git config", "aws s3"]);
const credentialOptions = new Map([
  ["curl", { short: "ub", bundle: "sSkviILlfqNO46g", user: true }],
  ["wget", { user: true }],
  ["mysql", { short: "p", bundle: "NBAstv", user: true }],
  ["mysqldump", { short: "p", user: true }],
  ["mariadb", { short: "p", bundle: "NBAstv", user: true }],
  ["psql", { short: "p", bundle: "qXtA", user: true }],
  ["sshpass", { short: "p" }],
  ["docker login", { short: "pu", user: true }],
  ["redis-cli", { short: "a", bundle: "cn" }],
  ["htpasswd", { short: "b", bundle: "cnmBsdDv" }],
  ["mongo", { short: "pu", user: true }],
  ["mongosh", { short: "pu", user: true }],
  ["ftp", { short: "u", bundle: "niv", user: true }],
  ["lftp", { short: "u", user: true }],
  ["smbclient", { short: "U" }],
  ["openssl", { short: "k" }],
  ["unzip", { short: "P" }],
  ["7z", { short: "p" }],
  ["sqlcmd", { short: "P" }],
]);

function commandWords(line) {
  return line.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"';&|()`])+|[;&|()`]+/g) ?? [];
}

function commandName(word) {
  if (!word || word.includes("=") || /^[a-z][a-z\d+.-]*:\/\//i.test(word)) return "";
  const name = word.split("/").at(-1);
  return name && /^[a-z0-9._-]{1,31}$/i.test(name) && !/^(?:sk-|ghp_|gho_|github_pat_|npm_|xox[abp]-|AKIA)/i.test(name)
    ? name : "";
}

const unquote = word => word?.replace(/^(["'])(.*)\1$/, "$2");

const assignment = /^[a-z_]\w*=/i;
const sudoValueOption = /^(?:-[ughpCDRT]|--(?:user|group|host|prompt|chdir|chroot|role|type))$/;
const environmentValueOption = /^(?:-u|--unset|-C|--chdir)$/;
const timeValueOption = /^(?:-f|-o|--format|--output)$/;
const dockerValueOption = /^(?:-H|-c|--(?:host|context|config|log-level|tlscacert|tlscert|tlskey))$/;

function skipOptions(words, index, takesValue) {
  while (words[index]?.startsWith("-")) {
    const option = words[index++];
    if (option === "--") break;
    if (takesValue.test(option)) index++;
  }
  return index;
}

function firstProgram(words) {
  let index = 0;
  while (assignment.test(unquote(words[index]) ?? "")) index++;
  return index;
}

function commandPrefix(words) {
  const index = firstProgram(words);
  const name = commandName(unquote(words[index]));
  if (!name) return "";
  const subcommand = name === "docker" ? skipOptions(words, index + 1, dockerValueOption) : index + 1;
  const pair = name + " " + unquote(words[subcommand]);
  return safeSubcommands.has(pair) ? pair : name;
}

function unwrapCommand(words) {
  let args = words.slice(firstProgram(words));
  for (;;) {
    const head = commandName(unquote(args[0]));
    if (!["sudo", "env", "time", "command", "exec", "nohup"].includes(head)) return args;
    const takesValue = head === "sudo" ? sudoValueOption
      : head === "time" ? timeValueOption : environmentValueOption;
    args = args.slice(skipOptions(args, 1, takesValue));
    args = args.slice(firstProgram(args));
  }
}

function hasCredentialOption(words) {
  let start = 0;
  for (let end = 0; end <= words.length; end++) {
    if (end !== words.length && !/^[;&|()`]+$/.test(words[end])) continue;
    const args = unwrapCommand(words.slice(start, end));
    start = end + 1;
    const prefix = commandPrefix(args);
    const options = credentialOptions.get(prefix);
    if (!options) continue;
    const optionsStart = prefix === "docker login" ? skipOptions(args, 1, dockerValueOption) + 1 : 1;
    for (const raw of args.slice(optionsStart)) {
      const word = unquote(raw);
      if (word === "--") break;
      if (options.user && /^--user(?:=|$)/.test(word)) return true;
      if (!options.short || !/^-[a-z46]/i.test(word)) continue;
      for (const flag of word.slice(1)) {
        if (options.short.includes(flag)) return true;
        if (!options.bundle?.includes(flag)) break;
      }
    }
  }
  return false;
}

export function redactToolDetail(value) {
  const line = value.split(/[\r\n\u0085\u2028\u2029]/u, 1)[0]
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\t/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  const words = commandWords(line);
  if (credentialMarker.test(line) || hasCredentialOption(words)) {
    const prefix = commandPrefix(unwrapCommand(words));
    return prefix ? prefix + " " + hidden : hidden;
  }
  return Array.from(line
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_|npm_|xox[abp]-|AKIA)[\w-]+/gi, hidden)
    .replace(/[a-z\d+/_-]{32,}={0,2}/gi, hidden)).slice(0, 160).join("");
}

function toolCall(block, name) {
  let args = block.input ?? block.arguments;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { args = undefined; }
  }
  const command = [args?.command, args?.cmd, block.type === "custom_tool_call" ? block.input : null]
    .find(value => typeof value === "string" && value.trim());
  const description = [block.description, args?.description]
    .find(value => typeof value === "string" && value.trim());
  const candidate = command ?? description ?? [args?.file_path, args?.path, args?.query, args?.pattern]
    .find(value => typeof value === "string" && value.trim());
  return {
    name,
    ...(candidate && { detail: redactToolDetail(candidate) }),
    ...(command && { command: true, ...(description && { description: redactToolDetail(description) }) }),
  };
}

function safeToolName(name) {
  return typeof name === "string" && /^[a-zA-Z0-9_.:-]{1,80}$/.test(name)
    && !/sk-|token=|bearer/i.test(name) && redactToolDetail(name) === name ? name : "Herramienta";
}

export function restrictPaneChat(result, owner) {
  if (result?.available !== true || !Array.isArray(result.items) ||
      typeof result.cursor !== "string" || result.cursor.length > 128) return unavailable;
  const projected = { available: true, reset: result.reset === true, cursor: result.cursor, items: [] };
  for (const field of ["model", "effort", "mode"]) {
    if (typeof result[field] === "string") projected[field] = result[field].slice(0, 100);
  }
  for (const item of result.items.slice(-100)) {
    if (item?.role === "user" || item?.role === "assistant") {
      if (typeof item.text === "string") projected.items.push({role:item.role, text:item.text.slice(0,12000)});
      continue;
    }
    if (item?.role !== "tool" && item?.role !== "result") continue;
    const tools = Array.isArray(item.tools) ? item.tools.slice(0,33)
      .filter(entry => Array.isArray(entry) && Number.isSafeInteger(entry[1]) && entry[1] > 0 && entry[1] <= 2097152)
      .map(([name,count]) => [safeToolName(name),count]) : [];
    const tool = {role:"tool", text:"", tools};
    if (owner) {
      if (Array.isArray(item.calls)) tool.calls = item.calls.slice(0,100).filter(call => call && typeof call.name === "string")
        .map(call => ({
          name: safeToolName(call.name),
          ...(typeof call.detail === "string" && {detail:redactToolDetail(call.detail)}),
          ...(call.command === true && {command:true}),
          ...(call.command === true && typeof call.description === "string" && {description:redactToolDetail(call.description)}),
        }));
      if (Number.isSafeInteger(item.resultBytes) && item.resultBytes > 0 && item.resultBytes <= 2097152) tool.resultBytes = item.resultBytes;
    }
    projected.items.push(tool);
  }
  return projected;
}

// Also the notes Claude Code writes on the user's behalf when a tool is cancelled, and the raw REPL output block.
const LOCAL_COMMAND_RE = /^\s*(?:<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|repl-output)>|\[Request interrupted by user)/;
function parse(row, meta, add, includeDetails) {
  const p = row.type === "response_item" ? row.payload : null;
  if (row.type === "turn_context") {
    meta.model = row.payload.model ?? meta.model;
    meta.effort = row.payload.effort ?? row.payload.reasoning_effort ?? meta.effort;
    meta.mode = row.payload.sandbox_policy?.type ?? meta.mode;
  }
  if (row.type === "permission-mode") meta.mode = row.permissionMode;
  if (row.type === "mode") meta.mode = row.mode;
  // Code Mode runs its tools inside one REPL call and records each of them as a virtual assistant row with a
  // synthetic model: the calls are real (Bash, Read, Edit), so they are listed, but the row carries no model or text.
  const virtualCall = row.isVirtual === true && row.type === "assistant" && row.message?.model === "<synthetic>";
  if ((row.message?.model === "<synthetic>" && !virtualCall) || row.isMeta || row.isSidechain) return;
  if (row.type === "assistant" && !virtualCall) {
    meta.model = row.message.model ?? meta.model;
    meta.effort = row.effort ?? meta.effort;
  }
  const role = p?.type === "message" ? p.role : row.type;
  const content = p?.content ?? row.message?.content;
  const message = role === "assistant" || role === "user";
  const blocks = message ? (Array.isArray(content) ? content : [{type:"text",text:content}]) : [p];
  for (const b of blocks) {
    if (!b || (virtualCall && b.type !== "tool_use")) continue; // a virtual row contributes its tool call and nothing else
    // Slash commands run in the TUI (/effort, /model, /exit) are stored as user rows; they are not something the user said.
    if (role === "user" && typeof b.text === "string" && LOCAL_COMMAND_RE.test(b.text)) continue;
    if (message && ["text","input_text","output_text"].includes(b.type)) add(role,b.text);
    if (["tool_use","function_call","custom_tool_call"].includes(b.type)) {
      const name = safeToolName(b.name);
      add("tool","",name,includeDetails ? toolCall(b, name) : undefined);
    }
    if (["tool_result","function_call_output","custom_tool_call_output"].includes(b.type)) {
      const body = b.content ?? b.output;
      const bytes = includeDetails && body != null
        ? Buffer.byteLength(typeof body === "string" ? body : JSON.stringify(body)) : 0;
      add("result","",undefined,undefined,bytes);
    }
  }
}

async function history(session,after,identity,includeDetails = false) {
  const {path,model,effort} = session;
  const file = await checkedOpen(session);
  try {
    const {size,ino} = await file.stat();
    const key = createHash("sha256").update(identity+":"+path+":"+ino).digest("hex").slice(0,20);
    const offset = Number(after?.split(":")[1]);
    let reset = !after?.startsWith(key+":") || !Number.isSafeInteger(offset) || offset < 0 || offset > size || size-offset > 2097152;
    // A caller cannot start parsing inside a JSON string or other partial record.
    if (!reset && offset) {
      const previous = Buffer.alloc(1);
      await file.read(previous,0,1,offset-1);
      reset = previous[0] !== 10;
    }
    const start = reset ? Math.max(0,size-2097152) : offset;
    const buf = Buffer.alloc(size-start);
    const {bytesRead} = await file.read(buf,0,buf.length,start);
    const end = buf.subarray(0,bytesRead).lastIndexOf(10)+1;
    const items = [], meta = {model,effort};
    let bytes = 0;
    function push(item) {
      bytes += Buffer.byteLength(JSON.stringify(item));
      items.push(item);
      while (items.length > 100 || bytes > 120000) bytes -= Buffer.byteLength(JSON.stringify(items.shift()));
    }
    // Collapse a run before either cap. A result-only delta extends the
    // previous group in the browser without counting a call twice.
    let tools;
    let calls = [];
    let resultBytes = 0;
    function flushTools() {
      if (!tools) return;
      push({role:"tool", text:"", tools:[...tools], ...(calls.length && {calls}), ...(resultBytes && {resultBytes})});
      calls = [];
      resultBytes = 0;
      tools = undefined;
    }
    function add(role,text,name,call,bytes = 0) {
      if (role === "tool" || role === "result") {
        tools ??= new Map();
        resultBytes += bytes;
        if (role === "tool") {
          const label = tools.size >= 32 && !tools.has(name) ? "Otras" : name;
          tools.set(label,(tools.get(label) ?? 0)+1);
          if (call && calls.length < 100) calls.push(call);
        }
        return;
      }
      if (typeof text !== "string" || !text.trim()) return;
      flushTools();
      push({role,text:text.slice(0,12000)});
    }
    const lines = buf.toString("utf8",0,end).split("\n");
    if (reset && start) lines.shift();
    for (const line of lines) if (line) {
      try { parse(JSON.parse(line),meta,add,includeDetails); } catch { /* malformed history row */ }
    }
    flushTools();
    for (const k in meta) if (typeof meta[k] !== "string" || meta[k].length > 100) delete meta[k];
    return {available:true,items,...meta,reset,cursor:key+":"+(start+end)};
  } finally { await file.close(); }
}

async function processStart(proc) {
  if (!proc || !Number.isSafeInteger(proc.pid) || proc.pid <= 0) return;
  return Date.parse((await command("ps",["-o","lstart=","-p",String(proc.pid)])).trim());
}

async function resolveSession(proc, home, start) {
  if (!Number.isFinite(start)) return;
  const {pid,name,cwd} = proc;
  if (name === "claude") {
    const env = await processEnv(pid).catch(()=>({}));
    const root = await historyRoot(home,env.CLAUDE_CONFIG_DIR || join(home,".claude"));
    return claude(root,pid,start,cwd);
  }
  if (name === "codex") return codex(await historyRoot(home,join(home,".codex")),cwd,start);
}

const unavailable = {available:false,reason:"Chat no disponible para esta sesión"};
export async function paneChat(proc,after,home=homedir()) {
  try {
    const start = await processStart(proc);
    const session = await resolveSession(proc, home, start);
    if (session) return await history(session,after,proc.pid+":"+start);
  } catch { /* Never expose filesystem or process details. */ }
  return unavailable;
}

// Share resolution and identical reads. Different cursors must never receive
// another reader's delta, so serialize them and reuse the validated file identity.
export function createPaneReader(lookup, home=homedir(), now=Date.now, startOf=processStart) {
  const cache = new Map();
  const running = new Map();
  async function read(id, after, includeDetails) {
    try {
      // A live PID alone does not establish foreground ownership. Refresh the
      // pane binding even within the TTL, including when a PID is recycled.
      const proc = await lookup(id);
      const start = proc && await startOf(proc);
      if (!proc || !Number.isFinite(start)) {
        cache.delete(id);
        return unavailable;
      }
      const {pid,name,cwd} = proc;
      let entry = cache.get(id);
      if (!entry || now() >= entry.expires || entry.pid !== pid || entry.start !== start ||
          entry.name !== name || entry.cwd !== cwd) {
        cache.delete(id);
        const session = await resolveSession(proc,home,start);
        if (!session) return unavailable;
        entry = {pid,start,name,cwd,session,expires:now()+5000};
        if (cache.size >= 256) cache.delete(cache.keys().next().value);
        cache.set(id,entry);
      }
      return await history(entry.session,after,pid+":"+start,includeDetails);
    } catch {
      cache.delete(id);
      return unavailable;
    }
  }
  return async function poll(id, after, includeDetails = false) {
    while (running.has(id)) {
      const current = running.get(id);
      if (current.after === after && current.includeDetails === includeDetails) return current.promise;
      await current.promise;
    }
    const promise = read(id,after,includeDetails).finally(()=>running.delete(id));
    running.set(id,{after,includeDetails,promise});
    return promise;
  };
}
