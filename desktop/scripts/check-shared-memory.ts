// Four live foreground checks, only on the already authorized project and connection.
// It uses the desktop UI bridge and reports receipt counts, never model text.
import { _electron } from "playwright-core";
import assert from "node:assert/strict";
import fs from "node:fs";
import {maintenanceConfig} from "../../scripts/maintenance-config";
import os from "node:os";
import path from "node:path";
import {draftScope} from "../src/shared/types";
import {CUSTOM_ROOT} from "../src/shared/connections";
async function run(){
 const local=maintenanceConfig();
 const data=path.join(os.homedir(),"Library/Application Support/heyClaude X");
 assert(!fs.lstatSync(path.join(data,"SingletonLock"),{throwIfNoEntry:false})&&!process.env.HEYCLAUDE_USER_DATA);
 const app=await _electron.launch({executablePath:path.join(os.homedir(),"Applications/heyClaude X.app/Contents/MacOS/heyClaude X"),args:["--hcx-test-hidden"],timeout:25000});
 try{
  const page=await app.firstWindow({timeout:20000});
  await page.waitForFunction(()=>!!window.heyclaude);
  await page.evaluate(()=>window.heyclaude.cancelAutoResume());
  const settings=await page.evaluate(()=>window.heyclaude.getSettings());
  const connection=settings.connections?.find(c=>c.id===settings.selectedConnectionId);
  assert(connection?.kind==="ssh"&&connection.host==="heyclaude"&&connection.preinstalledRoot===CUSTOM_ROOT&&connection.authMode==="claude-login");
  const root=local.pinnedProject;
  const projects=await page.evaluate(()=>window.heyclaude.projects());
  const p=projects.find(p=>p.root===root);assert(p?.persistent&&p.access==="full");

  const config=await page.evaluate(async({owner,ids})=>{
    const policies=[];
    for(const id of ids){
      const v=await window.heyclaude.memoryV2(owner,id);
      if(v.active&&v.policy.background)policies.push({model:v.policy.model,limit:v.policy.dailyCalls,read:v.policy.read,paused:v.policy.paused,cache:v.status.cache?.total});
    }
    return policies;
  },{owner:connection.id,ids:projects.filter(row=>row.persistent&&row.access==="full").map(row=>row.id)});
  console.log("background policies",config.length,[...new Set(config.map(c=>c.model))],[...new Set(config.map(c=>c.limit))],"reports",config.reduce((n,c)=>n+(c.cache?.reports??0),0));
  assert(config.length===8&&config.every(c=>c.model==="claude-opus-5-5"&&c.read&&!c.paused));
  const personal=await page.evaluate(()=>window.heyclaude.personalMemory());
  console.log("profile",personal.enabled,personal.items.length);
  const active=personal;
  assert(active.pending?.length===5&&active.items.length===14);
  assert(active.enabled);
  if(process.argv[2]==="settings"){
   page.setDefaultTimeout(10000);
   await page.locator('button[aria-label="设置"]').click();
   await page.getByRole("tab",{name:"记忆",exact:true}).click();
   const panel=page.locator("#settings-panel .personal-editor");
   await panel.locator(":scope > summary").click();
   assert(await panel.locator('input[type=checkbox]').isChecked());
   assert.equal((await panel.locator("textarea").inputValue()).split("\n").length,14);
   assert.equal(await panel.getByText("采用",{exact:true}).count(),5);
   assert.equal(await panel.getByText("移除",{exact:true}).count(),15);
   console.log("settings verified");
   return;
  }
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"hcx-memory-"));
  try{for(const mode of ["chat","code","project-chat","project-code"]){
   if(process.argv[2]&&process.argv[2]!==mode)continue;
   const project:string|undefined=mode.startsWith("project")?p.id:undefined;
   const before=await page.evaluate(()=>window.heyclaude.getView().then(v=>v.meta?.id));
   const text:string=project?"只根据本轮自动提供的跨会话项目记忆和个人记忆，简述两项项目工作并附记忆引用，再列出我个人的长期偏好。不要调用工具，不读文件，不根据目录猜测。":"介绍一下你对我的了解，包括我的软件使用计划和长期偏好。仅根据本轮提供的个人记忆，不调用工具，不查看文件，不根据环境猜测。";
   await page.evaluate(async({mode,project,root,owner,text,scope})=>{
    const api=window.heyclaude,first={text,model:"opus",effort:null,mode:"ask" as const};
    if(mode.endsWith("chat"))await api.startChat(await api.prepareChat(owner,project,undefined,true),crypto.randomUUID(),first);
    else await api.newSession(root,owner,first,scope);
   },{mode,project,root:project?root:dir,owner:connection.id,text,scope:draftScope(connection)});
   for(let i=0;i<240;i++){
    await page.waitForTimeout(500);
    const report:{bound:boolean;phase?:string;personal?:number;finished:boolean;tools:number;files?:number;opus:boolean;hcx:boolean;count:number;refs?:number}|undefined=await page.evaluate(async({before,text,project,interests,pendingTerms})=>{
     const v=await window.heyclaude.getView(),user=v.items.find(i=>i.kind==="user"&&i.text===text);
     if(v.meta?.id===before||user?.kind!=="user"||!v.items.some(i=>i.kind==="turn"))return;
     const replay=await window.heyclaude.memoryReplay(v.meta!.id,user.id);
     const snapshot=replay.find(f=>f.kind==="send")?.body;
     const verified=replay.some(f=>f.kind==="ack"&&f.body.stage==="context"&&f.body.matched===true);
     if(!verified||!snapshot?.context)throw Error("missing verified memory replay");
     const r=user.memoryReceipt,answer=v.items.filter(i=>i.kind==="assistant").map(i=>i.text).join("");
     return {verified,candidates:Array.isArray(snapshot.candidates)?snapshot.candidates.length:0,bound:v.meta?.projectId===project,phase:r?.phase,reason:r?.reason,personal:r?.personalCount,count:r?.memoryV2?.count??0,
       files:r?.refs.filter(row=>row.citation||row.kind==="file").length,tools:v.items.filter(i=>i.kind==="tool").length,
       refs:r?.refs.filter(f=>answer.includes(f.ref)).length,opus:/opus/i.test(answer),hcx:/hey\s*claude\s*x|hcx/i.test(answer),
       interest:interests.some(t=>answer.includes(t)),pending:pendingTerms.some(t=>answer.toLowerCase().includes(t.toLowerCase())),chars:answer.length,model:v.meta?.model,finished:v.items.some(i=>i.kind==="turn"&&i.subtype==="success")};
    },{before,text,project,interests:local.interests,pendingTerms:local.pendingTerms});
    if(report){
      console.log(mode,report);
      assert(report.bound&&report.phase==="received"&&report.personal===active.items.length&&report.finished&&!report.tools&&!report.files&&
       report.opus&&(project?report.count&&report.refs:!report.count&&report.hcx));
      await page.evaluate(async owner=>{
       const api=window.heyclaude,v=await api.getView();
       if(v.meta&&v.status==="ready")await api.disconnectSession(v.meta.id,owner);
      },connection.id);
      await page.waitForTimeout(2200);
      break;
    }
    if(i===239)throw Error("timeout");
   }
  }
  }finally{
    await page.evaluate(({model,effort})=>window.heyclaude.saveSettings({model,effort}),{model:settings.model,effort:settings.effort});
  }
 }catch(e){
   const page=app.windows()[0];
   console.log(await page.evaluate(async()=>{
    const api=window.heyclaude,v=await api.getView(),s=await api.getSettings(),r=await api.remoteState(s.selectedConnectionId!);
    return {memory:v.memoryLow,status:v.status,step:r.step};
   }));throw e;
 }finally{await app.close();}
}
run().catch(e=>{console.error(e.name,e.message?.slice(0,150),e.stack?.split("\n").filter((s:string)=>s.startsWith("    at ")).slice(0,2));process.exitCode=1;});
