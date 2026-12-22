import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Instructions, instructionState, targetPaths} from "../src/main/custom/instructions";
import {validInstructions,versionOf} from "../../src/project-instructions";
import {readStoredSettings} from "../src/main/settings-state";

function fixture(t:import("node:test").TestContext) {
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"hc-instructions-")));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const state={root:path.join(base,"A"),personal:"",target:"one",trust:true,chat:false};
  const write=(name:string,text:string)=>{
    const file=path.join(state.root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,text);
  };
  write("AGENTS.md","test module");
  write("CLAUDE.md","report results");
  write("frontend/AGENTS.md","pnpm");
  write("frontend/src/CLAUDE.md","login");
  write("backend/CLAUDE.md","npm");
  const host={storage:path.join(base,"grants"),personal:()=>state.personal,root:()=>state.root,
    destination:()=>state.target,rootOnly:()=>state.chat,consent:()=>state.trust};
  const channel=new Instructions(host);
  channel.supported=true;
  t.after(()=>channel.close());
  const texts=(id="1",targets:string[]=[],agent="main")=>{
    const packet=channel.prepare(id,agent,targets);
    if (!packet) return [];
    assert.ok(validInstructions(JSON.parse(JSON.stringify(packet))));
    return packet.rules.map(rule=>rule.text);
  };
  return {channel,base,state,host,write,texts};
}

test("I01 I04 personal settings default empty, chat only gets authorized roots",t=>{
  const {base,state,texts,channel}=fixture(t);
  const file=path.join(base,"legacy.json");
  fs.writeFileSync(file,JSON.stringify({localSkills:true,personalMemory:"not a rule"}));
  assert.equal(readStoredSettings(file).personalInstructions ?? "","");
  state.personal="personal";
  state.chat=true;
  state.trust=false;
  assert.deepEqual(texts("1",["frontend/a"]),["personal"]);
  state.trust=true;
  channel.panel("trust");
  assert.deepEqual(texts("2",["backend/x"]),["personal","test module","report results"]);
  state.personal="";
  state.root="";
  assert.deepEqual(texts("3"),[]);
});

test("I02 I03 I14 exact candidates, order, deduplication, independent scopes",t=>{
  const {write,texts,channel,state}=fixture(t);
  for(const name of ["GEMINI.md","AGENTS.override.md","HEYCLAUDE.md",".claude/rules/no.md","CLAUDE.local.md"]) write(name,"ignore");
  write(".claude/CLAUDE.md","extra @other");
  write("other","never");
  assert.deepEqual(texts(),["test module","extra @other","report results"]);
  write("CLAUDE.md","test module");
  const rules=channel.prepare("2")!.rules;
  assert.equal(rules.length,2);
  assert.equal(rules.find(r=>r.text==="test module")?.sources.length,2);
  for(const name of ["CLAUDE.md",".claude/CLAUDE.md","AGENTS.md"]) fs.unlinkSync(path.join(state.root,name));
  assert.deepEqual(texts("3"),[]);
});

test("I05 I06 I08 I09 paths are scoped by root and recipient",t=>{
  const {texts,state,channel}=fixture(t);
  assert.deepEqual(texts("a",targetPaths("edit frontend/src/login.ts"),"child"),["test module","report results","pnpm","login"]);
  assert.deepEqual(texts("b",["backend/login.ts"]),["test module","report results","npm"]);
  channel.acknowledge("b",channel.prepare("confirm")!.revision);
  assert.equal(channel.prepare("again"),undefined);
  const moved=channel.checkShell("move","main",{command:"mv frontend/src/login.ts backend/login.ts"}).instructions!.rules.map(r=>r.text);
  assert.ok(moved.includes("login") && moved.includes("npm"));
  const check=channel.checkShell("find","main",{command:"find . -name '*.ts' | xargs script"});
  assert.equal(channel.panel().unknownShell,true);
  assert.ok(check.reason);
  state.root=path.join(state.root,"frontend");
  assert.deepEqual(texts("c",["src/login.ts","../backend/login.ts"]),["pnpm","login"]);
});

test("I10 I11 stale receipts, additions, replacement, deletion, temporary disable and resume",t=>{
  const {channel,state,write,texts}=fixture(t);
  const old=channel.prepare("a","main",["frontend/src/login.ts"])!;
  write("frontend/src/CLAUDE.md","updated");
  write("frontend/src/AGENTS.md","new");
  assert.deepEqual(texts("b").slice(-2),["new","updated"]);
  channel.acknowledge("a",old.revision);
  assert.equal(channel.status,"待发送");
  channel.acknowledge("b",channel.prepare("confirm")!.revision);
  assert.equal(channel.status,"已送达");
  fs.unlinkSync(path.join(state.root,"frontend/src/CLAUDE.md"));
  assert.ok(!texts("c").includes("updated"));
  channel.panel("toggle");
  assert.deepEqual(texts("d"),[]);
  channel.panel("toggle");
  assert.ok(texts("e").includes("new"));
  channel.reset(true);
  assert.ok(texts("f").includes("new"));
});

test("I12 I13 directory identity, destination, revocation and links",t=>{
  const {channel,base,state,write,texts}=fixture(t);
  texts();
  state.root=path.join(base,"B");
  write("CLAUDE.md","B");
  state.trust=false;
  assert.deepEqual(texts("b"),[]);
  state.root=path.join(base,"A");
  assert.equal(texts("a").length,2);
  state.target="other";
  assert.deepEqual(texts("c"),[]);
  state.target="one";
  channel.panel("revoke");
  assert.deepEqual(texts("d"),[]);
  state.trust=true;
  channel.panel("trust");
  fs.symlinkSync(path.join(base,"B"),path.join(state.root,".claude"),"dir");
  assert.ok(!texts("e").includes("B"));
  assert.ok(channel.prepare("incomplete")?.incomplete);
  fs.renameSync(state.root,path.join(base,"original"));
  write("AGENTS.md","replacement");
  state.trust=false;
  assert.deepEqual(texts("f"),[]);
});

test("I12 instructions follow a real Git worktree, restoration and exit",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {WorktreeManager}=await import("../../src/client/worktrees");
  const {state,host}=fixture(t);
  const git=(...args:string[])=>execFileSync("git",["-C",state.root,...args],{
    env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"}
  });
  git("init","-q");
  git("add","AGENTS.md");
  git("-c","user.email=fixture@example.invalid","-c","user.name=Fixture","commit","-qm","fixture");
  const manager=()=>new WorktreeManager(state.root,p=>path.resolve(state.root,p));
  let tree=manager();
  const open=()=>{
    const active=new Instructions({...host,root:()=>tree.cwd});
    active.supported=active.indexSupported=true;
    t.after(()=>active.close());
    return active;
  };
  const active=open();
  assert.equal(active.prepare("a")?.rules.length,2);
  await tree.enter({name:"fixture"});
  assert.ok(tree.current);
  const saved={...tree.current};
  fs.writeFileSync(path.join(tree.cwd,"AGENTS.md"),"branch rule");
  assert.equal(active.prepare("b")?.rules[0].text,"branch rule");
  await until(()=>active.panel().index?.state==="ready");
  assert.deepEqual(active.panel().index!.files,["AGENTS.md"]);
  tree=manager();
  await tree.restore(saved);
  const restored=open();
  assert.equal(restored.prepare("c")?.rules[0].text,"branch rule");
  await tree.exit({keep:true});
  assert.equal(restored.prepare("d")?.rules[0].text,"test module");
  await until(()=>restored.panel().index?.state==="ready");
  assert.ok(restored.panel().index!.files.includes("backend/CLAUDE.md"));
});

test("I15 I16 incomplete receipt, expanded budget, malformed packets and old server",t=>{
  const {channel,write}=fixture(t);
  write("AGENTS.md","a".repeat(70000));
  assert.ok(channel.prepare("large")?.incomplete);
  assert.equal(channel.status,"内容不完整");
  channel.panel("more");
  const packet=channel.prepare("more")!;
  assert.equal(packet.incomplete,false);
  assert.ok(validInstructions(packet));
  assert.ok(!validInstructions({...packet,revision:"wrong"}));
  const rules=[{directory:"../outside",sources:["CLAUDE.md"],text:"invalid"}];
  assert.ok(!validInstructions({rules,incomplete:false,revision:versionOf(rules,false)}));
  channel.supported=false;
  assert.equal(channel.prepare("legacy"),undefined);
  assert.equal(channel.status,"服务端不支持");
});

import {analyzeShell} from "../src/main/custom/instruction-shell";
import {InstructionCatalog} from "../src/main/custom/instruction-index";

async function until(check:()=>boolean){
  for(let i=0;i<300 && !check();i++) await new Promise(r=>setTimeout(r,10));
  assert.ok(check());
}
test("I08-P0-01/02/03 P1-06 repeated calls require coverage and current per-agent receipt",async t=>{
  const {channel,write}=fixture(t);
  write("docs/AGENTS.md","docs");
  channel.indexSupported=true;
  const command="find . -name '*.ts' | xargs script";
  const check=(id:string,agent="main",prior?:string)=>channel.checkShell(id,agent,{command},prior);
  for (const id of ["1","2","3"]) assert.match(check(id).reason!,/清单/);
  channel.prepare("read","main",["docs"]);
  assert.ok(channel.checkShell("4","main",{command:" "+command}).reason);
  await until(()=>channel.panel().index?.state==="ready");
  const a=check("a"),b=check("b"),worker=check("w","worker");
  assert.ok(a.reason && b.reason && worker.reason);
  assert.deepEqual(new Set(a.instructions!.rules.map(r=>r.text)),new Set(["test module","report results","docs","login","pnpm","npm"]));
  channel.acknowledge("w",worker.instructions!.revision);
  channel.acknowledge("a","stale");
  assert.ok(check("5").reason);
  channel.acknowledge("b",b.instructions!.revision);
  const approved=check("6");
  assert.equal(approved.reason,undefined);
  assert.match(channel.panel().scope!,/未知，已覆盖/);
  write("frontend/AGENTS.md","changed");
  assert.ok(check("7","main",approved.evidence).reason);
  channel.panel("revoke");
  channel.acknowledge("7");
  assert.ok(check("8","main",approved.evidence).reason);
  assert.equal(channel.panel().index,undefined);
});

test("I08-P0-04/05 P1-04/05/06 AST, read pipeline, unions and scoped glob", async t=>{
  const {state,write,channel}=fixture(t);
  write("front end/a|b","data");
  const parse=(s:string,d?:unknown)=>analyzeShell(state.root,s,d);
  assert.deepEqual(parse("mv frontend/a backend/a").paths,["frontend/a","backend/a"]);
  assert.deepEqual(parse("cp -R frontend backend").trees,["frontend","backend"]);
  assert.deepEqual(parse("prettier --write '*.ts'").trees,["."]);
  assert.equal(parse("cat frontend/a.ts | head").writes,false);
  for(const cmd of ["cat frontend/a.ts | head > backend/b","cat frontend/a.ts | tee backend/b"]){
    const r=parse(cmd);
    assert.ok(r.writes && r.paths.includes("backend/b"));
  }
  assert.deepEqual(parse("(cd frontend && cat a); cat 'front end/a|b'").paths,["frontend","frontend/a","front end/a|b"]);
  for(const cmd of ["cat $name","echo $(touch poison)","for i in *; do echo $i; done","node scripts/format.js"]){
    assert.ok(parse(cmd,["frontend"]).unknown);
  }
  assert.ok(!fs.existsSync(path.join(state.root,"poison")));
  fs.symlinkSync("frontend",path.join(state.root,"alias"));
  for(const invalid of [["alias"],["../external"],[false],"dir",Array(65).fill("frontend")]) assert.ok(parse("cat x",invalid).reason);
  const declared=parse("touch backend/b",["frontend","frontend"]);
  assert.deepEqual(declared.paths,["backend/b","frontend"]);
  const first=channel.checkShell("read","main",{command:"cat frontend/a.ts | head"});
  assert.ok(!first.reason && first.instructions!.rules.some(r=>r.text==="pnpm"));
  await until(()=>channel.panel().index?.state==="ready");
  const batch=channel.checkShell("g","main",{command:"prettier --write 'frontend/**/*.ts'"});
  assert.deepEqual(batch.instructions!.rules.map(r=>r.text),["test module","report results","pnpm","login"]);
  const all=channel.checkShell("all","child",{command:"node scripts/format.js",affectedPaths:["frontend"]});
  assert.ok(all.instructions!.rules.some(r=>r.text==="npm"));
});

test("I08-P0-06 package lifecycle, nested, changed, missing and dynamic definitions",t=>{
  const {state,write}=fixture(t);
  const parse=(cmd:string)=>analyzeShell(state.root,cmd);
  write("package.json",JSON.stringify({secretField:"unused",scripts:{preformat:"touch frontend/pre",format:"npm run inner",inner:"touch backend/a",postformat:"touch completed",cycle:"yarn cycle",dyn:"echo $target"}}));
  for(const pm of ["npm","yarn","pnpm"]){
    const result=parse(pm+" run format");
    assert.equal(result.unknown,false);
    assert.deepEqual(result.paths,["frontend/pre","backend/a","completed"]);
    assert.ok(!JSON.stringify(result).includes("unused"));
    for(const name of ["missing","cycle","dyn"]) assert.ok(parse(pm+" run "+name).unknown);
  }
  write("frontend/package.json",JSON.stringify({scripts:{format:"touch src/a"}}));
  for(const cmd of ["npm --prefix frontend run format","pnpm -C frontend format","yarn --cwd frontend format","cd frontend/src && npm run format"]) assert.ok(parse(cmd).paths.includes("frontend/src/a"));
  const before=parse("npm run format");
  write("package.json",JSON.stringify({scripts:{format:"touch other"}}));
  assert.notEqual(parse("npm run format").evidence,before.evidence);
  assert.ok(!fs.existsSync(path.join(state.root,"completed")));
});

test("I08-P1-01/02/03 cold start, metadata only, incremental changes and isolation",async t=>{
  const {state,write,channel,host}=fixture(t);
  for(const name of ["AGENTS.md","CLAUDE.md"]) fs.unlinkSync(path.join(state.root,name));
  for(let i=0;i<350;i++) write("mod"+i+"/x","test");
  channel.indexSupported=true;
  channel.panel("trust");
  const start=performance.now();
  const cold=channel.prepare("cold")!;
  assert.equal(cold.index?.state,"scanning");
  assert.equal(cold.rules.length,0);
  channel.acknowledge("cold",cold.revision);
  const coldMs=performance.now()-start;
  const known=channel.prepare("known","main",["frontend/a"])!;
  assert.ok(known.rules.some(r=>r.text==="pnpm"));
  channel.acknowledge("known",known.revision);
  const pre=channel.checkShell("pre","main",{command:"touch frontend/a"});
  assert.ok(!pre.reason);
  await until(()=>channel.panel().index?.state==="ready");
  const post=channel.checkShell("post","main",{command:"touch frontend/a"},pre.evidence);
  assert.ok(post.instructions?.index && !post.reason);
  const hot=performance.now();
  const packet=channel.prepare("hot","planner")!;
  t.diagnostic("cold ms "+coldMs+" warm ms "+(performance.now()-hot));
  assert.ok(validInstructions(packet) && packet.index?.files.includes("frontend/src/CLAUDE.md"));
  assert.equal(packet.rules.length,0);
  write("backend/AGENTS.md","new");
  const seen=(name:string)=>!!channel.panel().index?.files.includes(name);
  await until(()=>seen("backend/AGENTS.md"));
  fs.renameSync(path.join(state.root,"backend/AGENTS.md"),path.join(state.root,"moved"));
  await until(()=>!seen("backend/AGENTS.md"));
  const startup=performance.now();
  const next=new Instructions(host);
  t.after(()=>next.close());
  next.supported=next.indexSupported=true;
  assert.equal(next.prepare("cold")!.rules.length,0);
  t.diagnostic("new trusted session ms "+(performance.now()-startup));
  state.target="other";
  state.trust=false;
  assert.equal(next.prepare("changed")?.index,undefined);
  state.chat=true;
  assert.equal(channel.panel().index,undefined);
  state.chat=false;
  state.root=path.join(state.root,"frontend");
  state.trust=true;
  channel.panel("trust");
  await until(()=>channel.panel().index?.state==="ready");
  assert.deepEqual(channel.panel().index!.files,["AGENTS.md","src/CLAUDE.md"]);
});

test("I08-P1-02 scoped failure, lost watch and stale directory evidence", async t=>{
  const {state,write}=fixture(t);
  const original=fs.promises.readdir;
  t.mock.method(fs.promises,"readdir",async (dir:string,options:any)=>{
    if(dir===path.join(state.root,"backend")) throw Error("unreadable");
    return original(dir,options);
  });
  const catalog=new InstructionCatalog(state.root,()=>true,()=>{});
  t.after(()=>catalog.close());
  // A failed sibling marks the catalog partial before the frontend scan necessarily finishes.
  await until(()=>catalog.summary().state==="partial" && catalog.summary().files.includes("frontend/src/CLAUDE.md"));
  assert.equal(catalog.coverage(["."]),undefined);
  assert.ok(catalog.coverage(["frontend"]));
  (catalog as any).watcher?.emit("error",Error("lost"));
  write("frontend/CLAUDE.md","later");
  assert.equal(catalog.coverage(["frontend"]),undefined);
  await until(()=>catalog.summary().files.includes("frontend/CLAUDE.md"));
  catalog.refresh();
  assert.equal(catalog.coverage(["."]),undefined);
  catalog.close();
  assert.equal(catalog.coverage(["."]),undefined);
});

test("I08-P1-07 exact JSON accounting, duplicate sources, hard cap and split",t=>{
  const {state,write,channel}=fixture(t);
  state.personal="个人";
  for(const name of ["AGENTS.md","CLAUDE.md"]) write(name,"a");
  const bytes=Buffer.byteLength(JSON.stringify(channel.prepare("base")!.rules));
  for(const extra of [0,1]){
    for(const name of ["AGENTS.md","CLAUDE.md"]) write(name,"a".repeat(65536-bytes+1+extra));
    const packet=channel.prepare("test")!;
    assert.equal(packet.incomplete,!!extra);
    if(!extra) assert.equal(Buffer.byteLength(JSON.stringify(packet.rules)),65536);
  }
  assert.ok(channel.checkShell("x","main",{command:"touch frontend/x"}).reason);
  channel.panel("more");
  const expanded=channel.prepare("more")!;
  assert.ok(!expanded.incomplete);
  channel.reset();
  channel.acknowledge("more",expanded.revision);
  assert.ok(channel.checkShell("interrupted","main",{command:"touch frontend/a"}).reason);
  write("frontend/AGENTS.md","x".repeat(262145));
  for(let i=0;i<4;i++)channel.panel("more");
  assert.ok(channel.checkShell("too","main",{command:"touch frontend/x"}).instructions?.incomplete);
  assert.ok(!channel.checkShell("r","main",{command:"cat frontend/x"}).reason);
  assert.equal(channel.checkShell("split","main",{command:"touch backend/y"}).instructions?.incomplete,false);
  write("frontend/AGENTS.md","bad");
  fs.writeFileSync(path.join(state.root,"frontend/AGENTS.md"),Buffer.of(255));
  assert.ok(channel.prepare("bad","main",["frontend"])?.incomplete);
  assert.equal(channel.panel().disabled,false);
});


test("I08-P1-03/05 revoked in-flight scan cannot publish into a replacement grant",async t=>{
  const {channel,state,base,write}=fixture(t);
  channel.indexSupported=true;
  const oldRoot=state.root;
  const original=fs.promises.readdir;
  let release!:()=>void;
  const hold=new Promise<void>(r=>release=r);
  let started=false,returned=false;
  t.mock.method(fs.promises,"readdir",async (dir:string,options:any)=>{
    const result=await original(dir,options);
    if(dir===oldRoot){started=true;await hold;returned=true;}
    return result;
  });
  channel.prepare("first");
  await until(()=>started);
  channel.panel("revoke");
  state.root=path.join(base,"other","A");
  write("other/CLAUDE.md","private");
  channel.panel("trust");
  release();
  await until(()=>returned && channel.panel().index?.state==="ready");
  const packet=channel.prepare("second")!;
  assert.deepEqual(packet.index?.files,["other/CLAUDE.md"]);
  assert.deepEqual(packet.rules,[]);
  const index={...packet.index!,files:["../outside/CLAUDE.md"]};
  assert.equal(validInstructions({...packet,index,revision:versionOf([],false,index)}),false);
});


test("every instruction label has a machine-readable state", () => {
  for (const [text, state, reason] of [
    ["待检查", "pending"], ["待发送", "pending"], ["已送达", "ok"],
    ["无指令", "none"], ["服务端不支持", "unsupported"],
    ["已停用", "attention", "disabled"], ["内容不完整", "attention", "incomplete"],
    ["项目未授权", "attention", "unauthorized"], ["命令覆盖范围未知", "attention", "unknownShell"],
  ] as const) {
    assert.deepEqual(instructionState(text), { instructionState: state, ...(reason && { instructionReason: reason }) });
  }
});
