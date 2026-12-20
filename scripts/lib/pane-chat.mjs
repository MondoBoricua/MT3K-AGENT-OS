import { open, realpath, readdir, lstat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";

const execute = promisify(execFile);
async function command(bin, args) {
  return (await execute(bin, args, { timeout: 2500, maxBuffer: 2 ** 20,
    env: { ...process.env, LC_ALL: "C" } })).stdout;
}

export async function foreground(root) {
  const rows = (await command("ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,comm="]))
    .trim().split("\n").map(s => s.trim().split(/\s+/));
  const tree = new Set([root]);
  for (let i = 0; i < 20; i++) {
    const prev = tree.size;
    for (const [pid, parent] of rows) if (tree.has(parent)) tree.add(pid);
    if (prev === tree.size) break;
  }
  const matches = rows.filter(([pid,,group,fg,name]) =>
    tree.has(pid) && group === fg && /(^|\/)(claude|codex)$/.test(name));
  if (matches.length !== 1) return null;
  const [pid,,,,name] = matches[0];
  return { pid: Number(pid), name: name.split("/").pop() };
}

async function inside(root, file) {
  const path = await realpath(file);
  if (!path.startsWith(resolve(root) + sep) || !(await lstat(path)).isFile()) throw Error();
  return path;
}

async function claude(root, pid) {
  const file = await inside(join(root,"sessions"), join(root,"sessions",pid+".json"));
  if ((await lstat(file)).size > 65536) return;
  const handle = await open(file,"r");
  try {
    const info = JSON.parse(await handle.readFile("utf8"));
    if (info.pid !== pid || !/^[\w-]{1,128}$/.test(info.sessionId) || typeof info.sessionId !== "string") return;
    const projects = join(root,"projects");
    if (!(await lstat(projects)).isDirectory()) return;
    if (typeof info.cwd === "string") {
      const slug = info.cwd.replace(/[^a-zA-Z0-9]/g, "-");
      const direct = await inside(projects, join(projects,slug,info.sessionId+".jsonl")).catch(()=>null);
      if (direct) return { path: direct };
    }
    const dirs = await readdir(projects,{withFileTypes:true});
    for (const dir of dirs.slice(0,4096)) {
      if (!dir.isDirectory()) continue;
      const path = await inside(projects,join(projects,dir.name,info.sessionId+".jsonl")).catch(()=>null);
      if (path) return { path };
    }
  } finally { await handle.close(); }
}

async function codex(root, cwd, start) {
  if (!cwd || !Number.isSafeInteger(start)) return;
  if (!(await lstat(root)).isDirectory()) return;
  const db = await inside(root,join(root,"state_5.sqlite"));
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
  if (rows.length !== 1) return;
  const {rollout_path,model,reasoning_effort} = rows[0];
  return {path:await inside(join(root,"sessions"),rollout_path),model,effort:reasoning_effort};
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
      let input = b.input;
      if (b.arguments) try { input = JSON.parse(b.arguments); } catch {}
      const summary = input?.description || input?.command || input?.cmd || input?.file_path || input?.query || "";
      add("tool",String(summary).split("\n")[0].slice(0,180),String(b.name || "Herramienta").slice(0,80));
    }
    if (["tool_result","function_call_output","custom_tool_call_output"].includes(b.type)) {
      const value = b.output ?? b.content ?? "";
      add("result",Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value))+" B");
    }
  }
}

async function history({path,model,effort},after) {
  const file = await open(path,"r");
  try {
    const {size,ino} = await file.stat();
    const key = createHash("sha256").update(path+":"+ino).digest("hex").slice(0,20);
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
    function add(role,text,name) {
      if (typeof text !== "string") return;
      const item = {role,text:text.slice(0,12000),name};
      bytes += Buffer.byteLength(JSON.stringify(item));
      items.push(item);
      while (items.length > 100 || bytes > 120000) bytes -= Buffer.byteLength(JSON.stringify(items.shift()));
    }
    const lines = buf.toString("utf8",0,end).split("\n");
    if (reset && start) lines.shift();
    for (const line of lines) if (line) {
      try { parse(JSON.parse(line),meta,add); } catch { /* malformed history row */ }
    }
    for (const k in meta) if (typeof meta[k] !== "string" || meta[k].length > 100) delete meta[k];
    return {available:true,items,...meta,reset,cursor:key+":"+(start+end)};
  } finally { await file.close(); }
}

export async function paneChat(proc,after,home=homedir()) {
  try {
    const {pid,name,cwd} = proc;
    home = await realpath(home);
    if (!Number.isSafeInteger(pid) || pid<=0) throw Error();
    let session;
    if (name === "claude") {
      const env = await command("ps",["eww","-p",String(pid),"-o","command="]).catch(()=>"");
      const argv = env && (await command("ps",["-ww","-p",String(pid),"-o","command="])).trimEnd();
      const config = (argv && env.startsWith(argv) ? env.slice(argv.length) : "").match(/(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/)?.[1];
      const root = config || join(home,".claude");
      if (!(await lstat(root)).isDirectory()) throw Error();
      session = await claude(root,pid);
    } else if (name === "codex") {
      const start = Date.parse((await command("ps",["-o","lstart=","-p",String(pid)])).trim());
      session = await codex(join(home,".codex"),cwd,start);
    }
    if (session) return await history(session,after);
  } catch { /* Never expose filesystem or process details. */ }
  return {available:false,reason:"Chat no disponible para esta sesión"};
}
