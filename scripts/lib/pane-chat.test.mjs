import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { paneChat } from "./pane-chat.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),"chat-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const proc = {pid:99999999,name:"claude"};
  await mkdir(join(home,".claude/sessions"),{recursive:true});
  await mkdir(join(home,".claude/projects/demo"),{recursive:true});
  await writeFile(join(home,".claude/sessions/99999999.json"),JSON.stringify({pid:proc.pid,sessionId:"abc"}));
  return {home,read:after=>paneChat(proc,after,home),file:join(home,".claude/projects/demo/abc.jsonl")};
}
const line = o => JSON.stringify(o)+"\n";
const user = text => line({type:"user",message:{content:text}});

test("Claude reports complete public blocks and resumes at the last newline",async t=>{
  const {file,read} = await fixture(t);
  await writeFile(file,user("hi")+line({type:"assistant",effort:"high",message:{model:"m",content:[
    {type:"thinking",thinking:"secret"},{type:"text",text:"hello"},
    {type:"tool_use",name:"Read",input:{file_path:"file\nsecret"}}]}})+
    line({type:"user",message:{content:[{type:"tool_result",content:"secret"}]}})+
    line({type:"assistant",message:{model:"<synthetic>",content:"secret"}}));
  const first = await read();
  assert.deepEqual(first.items.map(i=>i.text),["hi","hello","file","6 B"]);
  assert.equal(first.model,"m");
  assert.equal(first.effort,"high");
  assert.ok(!JSON.stringify(first).includes("secret"));
  await appendFile(file,user("new").trim());
  assert.deepEqual((await read(first.cursor)).items,[]);
  await appendFile(file,"\n");
  assert.deepEqual((await read(first.cursor)).items.map(i=>i.text),["new"]);
});

test("no history, unrelated process and symlink escape fail closed",async t=>{
  const {home,file,read} = await fixture(t);
  assert.equal((await read()).available,false);
  await writeFile(join(home,"outside"),user("secret"));
  await symlink(join(home,"outside"),file);
  assert.equal((await read()).available,false);
  assert.equal((await paneChat({pid:1,name:"bash"},null,home)).available,false);
});

test("large history returns a bounded tail",async t=>{
  const {file,read} = await fixture(t);
  await writeFile(file,user("first")+user("x".repeat(20000)).repeat(120)+user("last"));
  const result = await read();
  assert.equal(result.items.at(-1).text,"last");
  assert.ok(result.items.length<=100 && Buffer.byteLength(JSON.stringify(result))<121000);
});

test("Codex requires one same-folder TUI in the process start window",async t=>{
  const {DatabaseSync} = await import("node:sqlite");
  const {home} = await fixture(t);
  const dir = join(home,".codex/sessions");
  await mkdir(dir,{recursive:true});
  const file = join(dir,"rollout.jsonl");
  await writeFile(file,line({type:"response_item",payload:{type:"message",role:"assistant",content:[{type:"output_text",text:"ok"}]}}));
  const proc = {name:"codex",pid:process.pid,cwd:home};
  const start = Date.parse(execFileSync("ps",["-o","lstart=","-p",String(process.pid)],{env:{...process.env,LC_ALL:"C"}}).toString().trim());
  const db = new DatabaseSync(join(home,".codex/state_5.sqlite"));
  t.after(()=>db.close());
  db.exec("CREATE TABLE threads(cwd,originator,source,archived,created_at_ms,rollout_path,model,reasoning_effort)");
  const insert = db.prepare("INSERT INTO threads VALUES(?,'codex-tui','cli',0,?,?,'model','low')");
  const read = ()=>paneChat(proc,null,home);
  insert.run(home,start+30001,file);
  assert.equal((await read()).available,false);
  insert.run(home,start+30000,file);
  assert.equal((await read()).items[0].text,"ok");
  insert.run(home,start,file);
  assert.equal((await read()).available,false);
});
