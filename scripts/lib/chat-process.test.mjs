import test from "node:test";
import assert from "node:assert/strict";
import { foreground, hcProcess, h9Process, tmuxProcess } from "./chat-process.mjs";

const rows = async () => [
  " 300 100 300 310 /bin/sh",
  " 310 300 310 310 /Applications/Agent Tools/claude",
  " 311 300 311 310 /bin/codex",
  " 401 400 401 401 /bin/codex",
].join("\n");
const lookup = pid => foreground(pid,rows);

test("tmux resolves one foreground agent, preserving spaces in comm",async()=>{
  assert.deepEqual(await lookup("300"),{pid:310,name:"claude"});
  assert.equal(await lookup(undefined),null);
  assert.equal(await foreground("300",async()=>await rows()+"\n312 300 310 310 codex"),null);
});

test("hc uses measured foreground shape or falls back to the terminal process tree",async()=>{
  const proc = {pid:50881,name:"claude",cwd:"/demo"};
  assert.deepEqual(await hcProcess({pid:50881,foreground:proc},lookup),proc);
  assert.deepEqual(await hcProcess({pid:300,foreground:{name:"2.1",cwd:"/demo"}},lookup),
    {pid:310,name:"claude",cwd:"/demo"});
});

test("h9 selects a unique foreground process or falls back to shell PID",async()=>{
  const proc = {pid:310,name:"codex",cwd:"/repo"};
  const info = {shell_pid:300,foreground_processes:[proc]};
  assert.deepEqual(await h9Process(info,lookup),proc);
  assert.equal(await h9Process({...info,foreground_processes:[proc,proc]},lookup),null);
  assert.deepEqual(await h9Process({...info,foreground_processes:[{...proc,name:"2.1"}]},lookup),
    {pid:310,name:"claude",cwd:"/repo"});
});

test("tmux only probes the selected tty and refuses mismatched targets", async () => {
  for (const tty of ["/dev/ttys069","/dev/pts/12"]) {
    const proc = await tmuxProcess("%0", `%0|300|${tty}|/a|b`, async (bin,args) => {
      assert.equal(bin,"ps");
      assert.deepEqual(args.slice(0,3),["-ww","-t",tty]);
      return rows();
    });
    assert.deepEqual(proc,{pid:310,name:"claude",cwd:"/a|b"});
  }
  assert.equal(await tmuxProcess("%0","%1|300|/dev/ttys069|/a",rows),null);
  assert.equal(await tmuxProcess("%0","%0|300|-a|/a",rows),null);
});
