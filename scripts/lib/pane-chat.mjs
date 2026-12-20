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

function parse(row, meta, add) {
  const p = row.type === "response_item" ? row.payload : null;
  if (row.type === "turn_context") {
    meta.model = row.payload.model ?? meta.model;
    meta.effort = row.payload.effort ?? row.payload.reasoning_effort ?? meta.effort;
    meta.mode = row.payload.sandbox_policy?.type ?? meta.mode;
  }
  if (row.type === "permission-mode") meta.mode = row.permissionMode;
  if (row.type === "mode") meta.mode = row.mode;
  if (row.message?.model === "<synthetic>" || row.isMeta || row.isSidechain) return;
  if (row.type === "assistant") {
    meta.model = row.message.model ?? meta.model;
    meta.effort = row.effort ?? meta.effort;
  }
  const role = p?.type === "message" ? p.role : row.type;
  const content = p?.content ?? row.message?.content;
  const message = role === "assistant" || role === "user";
  const blocks = message ? (Array.isArray(content) ? content : [{type:"text",text:content}]) : [p];
  for (const b of blocks) {
    if (!b) continue;
    if (message && ["text","input_text","output_text"].includes(b.type)) add(role,b.text);
    if (["tool_use","function_call","custom_tool_call"].includes(b.type)) {
      // Arguments, descriptions and paths can all contain credentials.
      const name = typeof b.name === "string" && /^[a-zA-Z0-9_.:-]{1,80}$/.test(b.name)
        && !/sk-|token=|bearer/i.test(b.name) ? b.name : "Herramienta";
      add("tool","",name);
    }
    if (["tool_result","function_call_output","custom_tool_call_output"].includes(b.type)) {
      add("result","");
    }
  }
}

async function history(session,after,identity) {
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
    function flushTools() {
      if (!tools) return;
      push({role:"tool", text:"", tools:[...tools]});
      tools = undefined;
    }
    function add(role,text,name) {
      if (role === "tool" || role === "result") {
        tools ??= new Map();
        if (role === "tool") {
          const label = tools.size >= 32 && !tools.has(name) ? "Otras" : name;
          tools.set(label,(tools.get(label) ?? 0)+1);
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
      try { parse(JSON.parse(line),meta,add); } catch { /* malformed history row */ }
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
  async function read(id, after) {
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
      return await history(entry.session,after,pid+":"+start);
    } catch {
      cache.delete(id);
      return unavailable;
    }
  }
  return async function poll(id, after) {
    while (running.has(id)) {
      const current = running.get(id);
      if (current.after === after) return current.promise;
      await current.promise;
    }
    const promise = read(id,after).finally(()=>running.delete(id));
    running.set(id,{after,promise});
    return promise;
  };
}
