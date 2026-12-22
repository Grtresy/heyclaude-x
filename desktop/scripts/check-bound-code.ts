// One live foreground check, only on the already authorized project and connection.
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
 const config=maintenanceConfig();
 const data=path.join(os.homedir(),"Library/Application Support/heyClaude X");
 assert(!fs.lstatSync(path.join(data,"SingletonLock"),{throwIfNoEntry:false})&&!process.env.HEYCLAUDE_USER_DATA);
 const app=await _electron.launch({executablePath:path.join(os.homedir(),"Applications/heyClaude X.app/Contents/MacOS/heyClaude X"),args:["--hcx-test-hidden"],timeout:25000});
 try{
  const page=await app.firstWindow({timeout:20000});
  await page.waitForFunction(()=>!!window.heyclaude);
  const settings=await page.evaluate(()=>window.heyclaude.getSettings());
  const connection=settings.connections?.find(c=>c.id===settings.selectedConnectionId);
  assert(connection?.kind==="ssh"&&connection.host==="heyclaude"&&connection.preinstalledRoot===CUSTOM_ROOT&&connection.authMode==="claude-login");
  const root=config.pinnedProject;
  const projects=await page.evaluate(()=>window.heyclaude.projects());
  const p=projects.find(p=>p.root===root);assert(p?.persistent&&p.access==="full");
  const before=await page.evaluate(()=>window.heyclaude.getView().then(v=>v.meta?.id));
  const text="只根据本轮自动提供的跨会话项目记忆，说明项目具体内容及以前的两项工作，附上所用的记忆引用。不调用任何工具，不查看文件，不根据路径猜测。没有收到记忆就直接说明。";
  await page.evaluate(({root,owner,text,scope,model,effort})=>window.heyclaude.newSession(root,owner,
    {text,model,effort,mode:"ask"},scope),{root,owner:connection.id,text,scope:draftScope(connection),model:"opus",effort:settings.effort??null});
  for(let i=0;i<200;i++){
   await page.waitForTimeout(500);
   const report=await page.evaluate(({before,text})=>{
    return window.heyclaude.getView().then(v=>{
     const user=v.items.find(i=>i.kind==="user"&&i.text===text);
     if(v.meta?.id===before||user?.kind!=="user"||!v.items.some(i=>i.kind==="turn"))return;
     const r=user.memoryReceipt,answer=v.items.filter(i=>i.kind==="assistant").map(i=>i.text).join("");
     return {id:v.meta?.projectId,phase:r?.phase,reason:r?.reason,count:r?.memoryV2?.count,files:r?.refs.filter(row=>row.citation||row.kind==="file").length,
      tools:v.items.filter(i=>i.kind==="tool").length,refs:r?.refs.filter(f=>answer.includes(f.ref)).length,
      chars:answer.length,model:v.meta?.model,finished:v.items.some(i=>i.kind==="turn"&&i.subtype==="success")};
    });
   },{before,text});
   if(report){console.log({...report,id:report.id===p.id});assert(report.id===p.id&&report.phase==="received"&&report.count&&report.finished&&!report.tools&&!report.files&&report.refs);return;}
  }
  throw Error("timeout");
 }finally{await app.close();}
}
run().catch(e=>{console.error(e.name,e.stack?.split("\n").filter((s:string)=>s.startsWith("    at ")).slice(0,2));process.exitCode=1;});
