import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, rm, symlink, rename, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createPaneReader, historyRoot, paneChat, redactToolDetail, restrictPaneChat } from "./pane-chat.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),"chat-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const proc = {pid:process.pid,name:"claude",cwd:"/demo"};
  await mkdir(join(home,".claude/sessions"),{recursive:true});
  await mkdir(join(home,".claude/projects/-demo"),{recursive:true});
  const pointer = join(home,".claude/sessions",proc.pid+".json");
  await writeFile(pointer,JSON.stringify({pid:proc.pid,sessionId:"abc",cwd:proc.cwd}));
  return {home,proc,pointer,read:after=>paneChat(proc,after,home),file:join(home,".claude/projects/-demo/abc.jsonl")};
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
  assert.deepEqual(first.items.map(i=>i.text),["hi","hello",""]);
  assert.deepEqual(first.items[2].tools,[["Read",1]]);
  assert.equal(first.model,"m");
  assert.equal(first.effort,"high");
  assert.ok(!JSON.stringify(first).includes("secret"));
  await appendFile(file,user("new").trim());
  assert.deepEqual((await read(first.cursor)).items,[]);
  await appendFile(file,"\n");
  assert.deepEqual((await read(first.cursor)).items.map(i=>i.text),["new"]);
});

test("Code Mode: the tools run inside a REPL call are listed, their synthetic row adds no model or text", async t => {
  const {file,read} = await fixture(t);
  await writeFile(file,user("hi")+line({type:"assistant",message:{model:"m",content:[{type:"tool_use",name:"REPL",input:{code:"x"}}]}})+
    line({type:"assistant",isVirtual:true,message:{model:"<synthetic>",content:[{type:"text",text:"secret"},{type:"tool_use",name:"Bash",input:{command:"ls"}},
      {type:"function_call",name:"Bash",arguments:"{}"},{type:"custom_tool_call",name:"Bash",input:"x"},{type:"tool_result",content:"secret"}]}})+
    line({type:"user",isVirtual:true,message:{content:[{type:"tool_result",content:"out"}]}})+
    line({type:"assistant",message:{model:"<synthetic>",content:[{type:"tool_use",name:"Edit",input:{}}]}}));
  const chat = await read();
  assert.deepEqual(chat.items.at(-1).tools,[["REPL",1],["Bash",1]]);
  assert.equal(chat.model,"m");
  assert.ok(!JSON.stringify(chat).includes("secret"));
});

test("slash commands run in the TUI are not shown as user messages", async t => {
  const {file,read} = await fixture(t);
  await writeFile(file,user("hi")+user("<command-name>/effort</command-name>\n  <command-message>effort</command-message>\n  <command-args></command-args>")+
    user("<local-command-stdout>Set effort level to low</local-command-stdout>")+user("<local-command-caveat>The command below was run directly</local-command-caveat>")+
    user("[Request interrupted by user for tool use]")+user("<repl-output><error>The user doesn't want to proceed</error></repl-output>")+
    user("hablo de <command-name> en medio de una frase"));
  assert.deepEqual((await read()).items.map(i=>i.text),["hi","hablo de <command-name> en medio de una frase"]);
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

test("tool descriptions, paths, commands, queries and Codex arguments stay private", async t => {
  const {file,read} = await fixture(t);
  const input = {description:"private",file_path:"/secret",command:"curl -H 'Authorization: Bearer token' --token sk-test",query:"key=123"};
  await writeFile(file,line({type:"assistant",message:{content:[{type:"tool_use",name:"Bash",input}]}})+
    line({type:"response_item",payload:{type:"function_call",name:"shell",arguments:JSON.stringify(input)}}));
  const {items} = await read();
  assert.deepEqual(items[0].tools,[["Bash",1],["shell",1]]);
  assert.doesNotMatch(JSON.stringify(items),/private|secret|curl|token|key=|sk-test/);
});

test("symlinked account under home works, external account and wrong project fail closed", async t => {
  const {home,file,read,pointer,proc} = await fixture(t);
  await writeFile(file,user("hello"));
  await rename(join(home,".claude"),join(home,"account"));
  await symlink("account",join(home,".claude"));
  assert.equal((await read()).items[0].text,"hello");
  await assert.rejects(historyRoot(home,tmpdir()));
  await symlink(tmpdir(),join(home,"external"));
  await assert.rejects(historyRoot(home,join(home,"external")));
  await writeFile(pointer,JSON.stringify({pid:proc.pid,sessionId:"abc",cwd:"/other"}));
  assert.equal((await read()).available,false);
});

test("recycled PID cannot use an older session record or stale pointer",async t=>{
  const {file,pointer,proc,read} = await fixture(t);
  await writeFile(file,user("old"));
  await utimes(pointer,1,1);
  assert.equal((await read()).available,false);
  await writeFile(pointer,JSON.stringify({pid:proc.pid,sessionId:"abc",startedAt:1}));
  assert.equal((await read()).available,false);
});

test("one flight per pane, independent cursors, expiry and replacement protection",async t=>{
  const {file,home,proc} = await fixture(t);
  await writeFile(file,user("hi"));
  let calls = 0, clock = 0;
  const poll = createPaneReader(async ()=>{ calls++; return proc; },home,()=>clock);
  const [a,b] = await Promise.all([poll("x"),poll("x")]);
  assert.equal(a.available,true);
  assert.equal(a,b);
  assert.equal(calls,1);
  await appendFile(file,user("two"));
  const [full,delta] = await Promise.all([poll("x"),poll("x",a.cursor)]);
  assert.equal(full.items.length,2);
  assert.deepEqual(delta.items.map(i=>i.text),["two"]);
  assert.equal(calls,3);
  clock = 5001;
  await poll("x");
  assert.equal(calls,4);
  await rename(file,file+".saved");
  await writeFile(file,user("replaced"));
  assert.equal((await poll("x")).available,false);
  await poll("x");
  await rm(file);
  await symlink(file+".saved",file);
  assert.equal((await poll("x")).available,false);
});

test("a pane swap or PID reuse invalidates the binding before TTL expiry", async t => {
  const {home,proc,file,pointer} = await fixture(t);
  await writeFile(file,user("previous"));
  let current = proc;
  let start = 1000;
  const poll = createPaneReader(async () => current,home,()=>0,async()=>start);
  const first = await poll("pane");
  assert.equal(first.items[0].text,"previous");
  await writeFile(pointer,JSON.stringify({pid:proc.pid,sessionId:"new",cwd:proc.cwd}));
  await writeFile(join(home,".claude/projects/-demo/new.jsonl"),user("replacement"));
  assert.equal((await poll("pane")).items[0].text,"previous"); // same binding is cached
  start++;
  const reused = await poll("pane",first.cursor);
  assert.equal(reused.reset,true);
  assert.deepEqual(reused.items.map(i=>i.text),["replacement"]);
  current = {...proc,pid:proc.pid+1};
  assert.equal((await poll("pane")).available,false);
  current = null;
  assert.equal((await poll("pane")).available,false);
});

test("tool runs count calls before capping and keep the preceding conversation", async t => {
  const {file,read} = await fixture(t);
  const call = name => line({type:"assistant",message:{content:[{type:"tool_use",name}]}});
  const result = line({type:"user",message:{content:[{type:"tool_result",content:"secret"}]}});
  await writeFile(file,Array.from({length:99},(_,i)=>user(String(i))).join("") +
    (call("Bash")+result).repeat(120) + (call("Read")+result).repeat(4) + call("sk-secret"));
  const initial = await read();
  assert.equal(initial.items.length,100);
  assert.equal(initial.items[0].text,"0");
  assert.deepEqual(initial.items.at(-1).tools,[["Bash",120],["Read",4],["Herramienta",1]]);
  assert.doesNotMatch(JSON.stringify(initial),/secret|Argumentos ocultos|0 B/);
  await appendFile(file,result + user("next") + call("Edit"));
  const delta = await read(initial.cursor);
  assert.deepEqual(delta.items.map(i=>i.role),["tool","user","tool"]);
  assert.deepEqual(delta.items[0].tools,[]);
  assert.deepEqual(delta.items[2].tools,[["Edit",1]]);
});

test("many distinct tool names stay bounded without losing call totals", async t => {
  const {file,read} = await fixture(t);
  await writeFile(file,Array.from({length:500},(_,i)=>line({type:"response_item",payload:{type:"function_call",name:"name"+i}})).join(""));
  const data = await read();
  assert.equal(data.items.length,1);
  assert.equal(data.items[0].tools.length,33);
  assert.equal(data.items[0].tools.reduce((n,[,count])=>n+count,0),500);
  assert.ok(Buffer.byteLength(JSON.stringify(data))<121000);
});

test("tool detail redacts credentials before truncation", () => {
  const cases = [
    ['curl -H "Authorization: Bearer ' + 'demoAuth" https://example.org', "demoAuth"],
    ['curl -H "Authorization: Basic ' + 'demoBasic" https://example.org', "demoBasic"],
    ["echo Bearer demoBearer", "demoBearer"],
    ["export GH_TOKEN='demo token' OTHER_KEY=demoKey AUTH_COOKIE=demoCookie", "demo token", "demoKey", "demoCookie"],
    ["git remote add origin https://demoUser:demoPass@example.org/repo", "demoUser", "demoPass"],
    ["aws --access-key AKIAEXAMPLEKEYVALUE", "AKIAEXAMPLEKEYVALUE"],
    ['cmd --password "two words" --PASSWD another --api_key third', "two words", "another", "third"],
    ["cmd ToKeN=four KeY: five secret six", "four", "five", "six"],
    ["cmd sk-demo ghp_demo gho_demo github_pat_demo xoxa-demo xoxb-demo xoxp-demo", "sk-demo", "ghp_demo", "gho_demo", "github_pat_demo", "xoxa-demo", "xoxb-demo", "xoxp-demo"],
    ["cmd 0123456789abcdef0123456789abcdef abcdefghijklmnopqrstuvwxyz0123456789+/==", "0123456789abcdef0123456789abcdef", "abcdefghijklmnopqrstuvwxyz0123456789+/=="],
    ["export SERVICE_SECRET=one DB_PASS=two AUTH_HEADER=three SESSION_COOKIE=four PRIVATE_KEY=five", "one", "two", "three", "four", "five"],
    ['Authorization: "Basic mockSecret"', "mockSecret"],
    ['{"Authorization":"Basic mockSecret"}', "mockSecret"],
    ['echo Bearer "mockSecret"', "mockSecret"],
    ['export "SESSION_COOKIE=mock secret"', "mock secret", "secret"],
    ['postgres://name:with@password@example.test/db', "with", "password"],
    ["curl -u admin:hunter2", "admin:hunter2"],
    ["curl --user admin:hunter2", "admin:hunter2"],
    ['curl "--user" "dummy:example" https://example.org', "dummy:example"],
    ["mysql '-pexample'", "example"],
    ["curl -sSu dummy:example https://example.org", "dummy:example"],
    ['curl -H "Cookie: session=hunter2"', "hunter2"],
    ['curl -b "session=hunter2"', "hunter2"],
    ["curl --cookie sid=hunter2", "hunter2"],
    ['curl -H "Set-Cookie: sid=hunter2"', "hunter2"],
    ["mysql -uroot -phunter2", "hunter2"],
    ["mysql --user=root -p hunter2", "hunter2"],
    ["sshpass -p xx ssh example.org", "xx"],
    ["docker login -p zz", "zz"],
    ["redis-cli -a yy", "yy"],
    ["htpasswd -b file user ww", "ww"],
    ["cmd --pwd xx", "xx"],
    ["cmd --passphrase xx", "xx"],
    ["cmd --sig=xx", "xx"],
    ["curl https://example.org/?sig=xx", "xx"],
    ["npm config set //registry.example/:_authToken npm_short", "npm_short"],
    ["cmd --pass\x1b[31mword\tvalue", "value"],
  ];
  for (const [input, ...secrets] of cases) {
    const output = redactToolDetail(input);
    assert.ok(output.includes("•••"));
    for (const secret of secrets) assert.ok(!output.includes(secret), output);
  }
  assert.equal(redactToolDetail("echo hello\necho hidden"), "echo hello");
  assert.equal(redactToolDetail("ab ".repeat(100)).length, 160);
});

test("ordinary short flags remain readable outside credential-taking commands", () => {
  for (const command of [
    "ls -la /tmp", "mkdir -p demo", "git push -u origin branch", "grep -a needle sample",
    "cp -a src dst", "tar -p -xf backup.tar", "ssh -p 22 example.org", "scp -P 22 local example.org:remote", "rsync -a src dst",
    "docker run -p 80:80 example", "curl -XPUT https://example.org", "curl -zu https://example.org",
  ]) assert.equal(redactToolDetail(command), command);
});

test("credential flags retain recognizable command prefixes", () => {
  for (const [command, prefix] of [
    ["curl -sSu sample:fixture", "curl"],
    ["curl -4u sample:fixture", "curl"],
    ["curl -gu sample:fixture", "curl"],
    ["mysql -vvpfixture", "mysql"],
    ["curl -b fixture", "curl"],
    ["mysql -pfixture", "mysql"],
    ["mariadb -pfixture", "mariadb"],
    ["psql -p fixture", "psql"],
    ["sshpass -p fixture", "sshpass"],
    ["docker login -u fixture", "docker login"],
    ["docker login -p fixture", "docker login"],
    ["redis-cli -a fixture", "redis-cli"],
    ["htpasswd -b names user fixture", "htpasswd"],
    ["mongo -p fixture", "mongo"],
    ["mongosh -u fixture", "mongosh"],
    ["mongosh -p x", "mongosh"],
    ["smbclient -U user%pass", "smbclient"],
    ["openssl enc -aes-256-cbc -k x", "openssl"],
    ["unzip -P x archive.zip", "unzip"],
    ["7z -pX x archive.7z", "7z"],
    ["sqlcmd -P x -S localhost", "sqlcmd"],
    ["ftp -u fixture", "ftp"],
    ["lftp -u fixture", "lftp"],
    ["wget --password fixture", "wget"],
    ["wget --user fixture", "wget"],
    ["custom-cli --password fixture", "custom-cli"],
    ["export GH_TOKEN=fixture", "export"],
    ["sudo -n curl -u sample:fixture", "curl"],
    ["sudo -u root mysql -pfixture", "mysql"],
    ["docker --config /tmp login -p fixture", "docker login"],
    ["docker --context staging login -p fixture", "docker login"],
    ["FOO=bar curl -u sample:fixture", "curl"],
    ["AWS_SECRET_ACCESS_KEY=synthetic/path/FRAGMENT aws s3 ls", "aws s3"],
    ['TOKEN="synthetic/path/quoted fragment" env sudo -u nobody time -f elapsed nohup curl example.org', "curl"],
    ["ONE=alpha/key TOKEN=beta/path/SUFFIX THREE=yes /usr/bin/redis-cli -a x", "redis-cli"],
    ["git config --password fixture", "git config"],
    ["echo `curl -u sample:fixture`", "echo"],
    ["echo x | curl -u sample:fixture", "echo"],
  ]) assert.equal(redactToolDetail(command), prefix + " •••", command);
  assert.equal(redactToolDetail('{"Authorization":"Basic fixture"}'), "•••");
});

test("concurrent owner and device readers share counts but never detail", async t => {
  const {home,proc,file} = await fixture(t);
  await writeFile(file,line({type:"assistant",message:{content:[
    {type:"tool_use",name:"Bash",input:{description:"Read the config",command:"git status"}},
    {type:"tool_use",name:"Bash",input:{command:"curl --token privateValue\necho hidden"}},
    {type:"tool_use",name:"Read",input:{file_path:"/tmp/config"}},
    {type:"tool_use",name:"Search",input:{query:"https://example.org/path?token=privateValue"}},
  ]}})+line({type:"user",message:{content:[{type:"tool_result",content:"hidden output"}]}}));
  const read = createPaneReader(async () => proc, home, Date.now, async () => Date.now() - 500);
  const [owner, device] = await Promise.all([read("pane", null, true), read("pane", null, false)]);
  assert.deepEqual(owner.items[0].calls, [
    {name:"Bash",detail:"git status",command:true,description:"Read the config"},
    {name:"Bash",detail:"curl •••",command:true},
    {name:"Read",detail:"/tmp/config"},
    {name:"Search",detail:"•••"},
  ]);
  assert.equal(owner.items[0].resultBytes, 13);
  assert.deepEqual(device.items, [{role:"tool",text:"",tools:[["Bash",2],["Read",1],["Search",1]]}]);
  assert.deepEqual(restrictPaneChat(owner, false).items, device.items);
  assert.deepEqual(restrictPaneChat(owner, true), owner);
  assert.ok(!JSON.stringify(owner).includes("hidden"));
});


test("federated replies allowlist fields and redact remote tool details again", () => {
  const response = {available:true,cursor:"fixture:1",reset:true,extra:"discard",items:[
    {role:"tool",text:"discard",tools:[["Bash",1]],extra:"discard",calls:[
      {name:"Bash",detail:"docker login -p short",description:"Cookie: sid=short",command:true,extra:"discard"},
    ]},
    {role:"assistant",text:"a".repeat(12001),extra:"discard"},
  ]};
  const summary = restrictPaneChat(response, false);
  assert.deepEqual(summary.items[0],{role:"tool",text:"",tools:[["Bash",1]]});
  const owner = restrictPaneChat(response, true);
  assert.deepEqual(owner.items[0].calls,[{name:"Bash",detail:"docker login •••",command:true,description:"•••"}]);
  assert.equal(owner.items[1].text.length,12000);
  assert.ok(!JSON.stringify(owner).includes("discard"));
  assert.ok(!JSON.stringify(owner).includes("short"));
});
