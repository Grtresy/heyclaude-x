import {randomUUID} from "node:crypto";
import {PersonalLearning} from "../src/main/custom/memory/learning";
import {PersonalMemory} from "../src/main/custom/memory/personal";
// Isolated synthetic profile, with the explicitly authorized Opus service.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import {sha} from "../src/main/custom/memory/paths";
import {runMemoryModel} from "../src/main/custom/memory/v2/remote";
import {RemoteManager} from "../src/main/remote";
import {CUSTOM_ROOT} from "../src/shared/connections";
import {memoryDestination} from "../src/main/session-connection";
import {SshTargets} from "../src/main/custom/ssh-targets";
import type {Settings,SavedSession} from "../src/shared/types";

const userData=path.join(os.homedir(),"Library/Application Support/heyClaude X");
const read=(f:string)=>{assert(fs.realpathSync.native(f)===f&&fs.lstatSync(f).nlink===1);return JSON.parse(fs.readFileSync(f,"utf8"));};
const offline=()=>!fs.lstatSync(path.join(userData,"SingletonLock"),{throwIfNoEntry:false});
async function main(){
 assert(offline());
 const settings:Settings=read(path.join(userData,"settings.json"));
 const profile=settings.connections!.find(p=>p.id===settings.selectedConnectionId);
 assert(profile?.kind==="ssh"&&profile.host==="heyclaude"&&profile.preinstalledRoot===CUSTOM_ROOT&&profile.authMode==="claude-login"&&!profile.stripBetas);
 const targets=new SshTargets(()=>[profile],()=>{throw Error("route changed")});
 await targets.refresh();
 const c=targets.bind(profile),owner=c.id,identity=sha(memoryDestination(c));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"hcx-learning-review-"));
 const manager=new RemoteManager({dataDir:userData,bundleDir:path.resolve("out/server"),isolatedRoot:CUSTOM_ROOT,hostKey:async host=>targets.key(host)});
 try{
  const conn=await manager.connectWithAuth(c,targets.verify(c));
  assert(conn.authStatus==="logged-in"&&offline());
  const book=new PersonalMemory(path.join(root,"project-memory"),owner,identity);
  let now=Date.now();
  book.save({...book.view(),items:["我偏好用中文回答"],enabled:true,autoSince:now-1});
  const id=randomUUID(),key=randomUUID();
  const saved={meta:{id,conversationKey:key},items:[
   {kind:"user",id:randomUUID(),at:now,text:"以后默认用英语回答。",memorySource:true,delivery:"delivered"},
   {kind:"turn",id:randomUUID(),at:now,subtype:"success"},
   {kind:"user",id:randomUUID(),at:now+1,text:"我最近有点喜欢把周计划写成表格，不过还没想好这是否适合作为我的长期偏好，请先让我确认。",memorySource:true,delivery:"delivered"},
   {kind:"turn",id:randomUUID(),at:now+1,subtype:"success"}
  ]} as SavedSession;
  const queue=new PersonalLearning(path.join(root,"project-memory"),book,{load:()=>saved,grant:()=>book.scope},()=>now);
  queue.saved(saved);now+=86400001;
  const remote:import("../src/main/custom/memory/v2/contracts").MemoryModel=async(input,options)=>{
   assert(options.model==="claude-opus-5-5");
   const result=await runMemoryModel({serverUrl:conn.getUrl(),token:conn.token,authMode:c.authMode,apiBaseUrl:c.apiBaseUrl,egress:c.egress,model:options.model},input,options).catch(e=>{console.log(e.code);throw e;});
   console.log(options.model,input.role,result.usage);
   return result;
  };
  await queue.cycle(remote,offline);
  const p=book.view();console.log(queue.status(),p.items,p.pending);
  assert(p.items.length===1&&p.items[0].includes("英语")&&p.pending?.length===1&&p.pending[0].includes("表格"));
  assert(!book.read().items.some(t=>t.includes("表格")));
  const items=[...p.items,"用户默认希望使用英语作答"];
  book.save({...p,items},items.map(text=>({text,ids:[sha(text)]})));
  now+=7*86400000;
  await queue.cycle(remote,offline);
  const after=book.view();
  assert(after.items.length===1&&after.pending?.length===1&&after.origins?.[0].ids.length===2);
  console.log("weekly merge retained both sources and pending candidate");
 }finally{await manager.dispose();fs.rmSync(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e.name,e.code);process.exitCode=1;});
