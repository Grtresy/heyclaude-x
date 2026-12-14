import assert from "node:assert/strict";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
const home=join(lab.root,"home"),dir=join(home,".ssh");
const rewrite=(user:string)=>writeFileSync(join(dir,"config"),"Host example.invalid\n HostName isolated.invalid\n User "+user+"\n Port 2244\n");
type Probe=typeof globalThis&{approveTarget?:()=>void;targetDetail?:string};
try {
  assert.notEqual(process.platform,"win32","POSIX offline fixture");
  const bin=join(home,"bin");
  mkdirSync(bin,{mode:0o700});
  writeFileSync(join(bin,"ssh"),"#!/bin/sh\nexit 99\n",{mode:0o700});
  process.env.PATH=bin+":"+process.env.PATH;
  const page=await lab.launch();
  // SSH config uses Node's homedir. The macOS app home path is an OS setting independent of HOME.
  assert(await lab.app.evaluate((_,expected)=>process.getBuiltinModule("node:os").homedir()===expected,home));
  mkdirSync(dir,{recursive:true,mode:0o700});
  rewrite("first");
  const owner="isolated";
  const settings=await page.evaluate(async id=>{
    const current=await window.heyclaude.getSettings();
    return window.heyclaude.saveSettings({selectedConnectionId:id,connections:[...current.connections!,{
      id,kind:"ssh",name:"离线别名",host:"example.invalid",authMode:"claude-login",apiBaseUrl:"",
      isolation:"container",stripBetas:false,nativeAuto:false,sshTarget:"do-not-use",
    }]});
  },owner);
  const first=settings.connections?.find(c=>c.id===owner);
  assert(first?.kind==="ssh"&&first.sshTarget?.match(/^[a-f0-9]{64}$/));
  assert(!readFileSync(join(lab.userData,"settings.json"),"utf8").includes("sshTarget"));
  await lab.app.evaluate(({dialog},folder)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  },lab.code);
  const id=await page.evaluate(async()=>{
    const p=await window.heyclaude.pickProject();
    return window.heyclaude.createProject(p!.ticket,"临时项目",["md"]);
  });
  const allow=()=>page.evaluate(({id,owner})=>window.heyclaude.allowProject(id,owner,"full"),{id,owner});
  const access=()=>page.evaluate(async()=>(await window.heyclaude.projects())[0].access);
  await allow();
  assert.equal(await access(),"full");
  await page.evaluate(workspace=>window.heyclaude.saveTask({
    title:"核对前请勿发送",prompt:"测试",workspace,mode:"ask",enabled:true,schedule:{type:"once",at:Date.now()+3600_000}
  }),lab.code);
  await lab.app.evaluate(({dialog})=>{
    dialog.showMessageBox=(async (...args:unknown[])=>new Promise(resolve=>{
      (globalThis as Probe).targetDetail=(args.at(-1) as {detail:string}).detail;
      (globalThis as Probe).approveTarget=()=>resolve({response:1,checkboxChecked:false});
    })) as typeof dialog.showMessageBox;
  });
  const waiting=assert.rejects(allow(),/目标已变化|授权范围已变化/);
  let shown="";
  for(let i=0;i<100&&!shown;i++){
    shown=await lab.app.evaluate(()=>(globalThis as Probe).targetDetail??"");
    if(!shown)await page.waitForTimeout(30);
  }
  assert(shown.includes("first@isolated.invalid:2244"));
  rewrite("second");
  await lab.app.evaluate(()=>(globalThis as Probe).approveTarget!());
  await waiting;
  const current=await page.evaluate(async id=>(await window.heyclaude.getSettings()).connections?.find(c=>c.id===id),owner);
  assert(current?.kind==="ssh"&&current.sshTarget&&current.sshTarget!==first.sshTarget);
  assert.equal(await access(),"local");
  const task=await page.evaluate(async()=>(await window.heyclaude.listTasks()).tasks[0]);
  assert(!task.enabled&&task.reviewDestination);
  await assert.rejects(page.evaluate(id=>window.heyclaude.runTaskNow(id),task.id),/目标|核对/);
  assert(!lab.events.some(e=>e.type==="user_message"));
  assert.deepEqual(lab.errors,[]);
  console.log("PASS main-generated SSH target, changed account during grant, denied old and late grants, paused schedule");
} finally {await lab.close();}
