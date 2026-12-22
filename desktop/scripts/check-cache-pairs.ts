// Isolated synthetic profile, with the explicitly authorized Opus service.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import {runMemoryModel} from "../src/main/custom/memory/v2/remote";
import {RemoteManager} from "../src/main/remote";
import {CUSTOM_ROOT} from "../src/shared/connections";
import {SshTargets} from "../src/main/custom/ssh-targets";
import type {Settings} from "../src/shared/types";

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
 const c=targets.bind(profile);
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"hcx-learning-review-"));
 const manager=new RemoteManager({dataDir:userData,bundleDir:path.resolve("out/server"),isolatedRoot:CUSTOM_ROOT,hostKey:async host=>targets.key(host)});
 try{
  const conn=await manager.connectWithAuth(c,targets.verify(c));
  assert(conn.authStatus==="logged-in"&&offline());
  for(const t of samples()){
    if(!offline())throw Error("app started");
    const r=await runMemoryModel({serverUrl:conn.getUrl(),token:conn.token,authMode:c.authMode,apiBaseUrl:c.apiBaseUrl,egress:c.egress,model:"claude-opus-5-5"},t.input,{valid:offline,signal:new AbortController().signal,onSend(){assert(offline());}});
    let valid=true,quality=false;
    try{quality=t.score(r.text);}catch{valid=false;}
    console.log(JSON.stringify({role:t.input.role,id:t.id,...r.usage,valid,quality,text:r.text}));
  }
 }finally{await manager.dispose();fs.rmSync(root,{recursive:true,force:true});}
}
import {extractInput,validateExtraction} from "../src/main/custom/memory/v2/extract";
import {organizer} from "../src/main/custom/memory/v2/organize";
import type {Atom,Event,Page,Access,Lease} from "../src/main/custom/memory/v2/contracts";
import type {Graph} from "../src/main/custom/memory/v2/graph";
const labels=["竹林","雪松","银杏","紫藤","海棠","木棉"];
function samples(){
 const old=Array.from({length:16},(_,j)=>({
   id:"old"+j,at:j+1,sources:["src"+j],state:"observation",review:false,
   text:["入口","接待处","库房","南厅","北厅","走廊","花园","露台","工作室","阅览室","会议室","礼堂","服务台","车库","中庭","展厅"][j]+"的导览图标为"+["小船","圆月","橙子","纸鸢"][j%4]+"，原始图稿由设计组留存，改稿时保留中文说明与无障碍路线标注。"
 } satisfies Event));
 const pages:Page[]=old.map((e,i)=>({id:"p"+i,title:e.text.split("的")[0]+"导览",state:e.state,kind:"topic",text:e.text,at:e.at,evidenceAt:e.at,version:1,events:[e.id]}));
 return labels.flatMap((name,i)=>{
   const site=["长廊","东馆","西馆","茶室","书屋","正厅"][i];
   const text=site+"的布景最终确定为"+name+"，仅限室内。";
   const other=["请保留无障碍通道。","测试跑通了","测试没过","这次只回复一句。","请保留原始图稿。","入口先不要改。"][i];
   const atoms=[text,other,"我建议改用玻璃隔断。"].map((t,n)=>({id:"a"+n,at:n+1,role:n===2?"assistant":"user",text:t,origin:{kind:"session",turn:"t"}} as Atom));
   const fresh:Event={id:"new"+i,text,at:50+i,sources:["newsrc"],state:"observation",review:false};
   const graph={events:(_:string,ids:string[])=>ids.map(id=>[fresh,...old].find(e=>e.id===id)),pages:()=>pages,recentEvents:()=>[],sources:(_:string,ids:string[])=>ids.map(id=>({id,role:"user"})),db:{get:()=>({n:0})}} as unknown as Graph;
   const work=organizer(graph)({} as Access,{ids:[fresh.id],base:i+30,attempt:1,key:"test"} as Lease);
   return [{id:i,input:extractInput(atoms),score:(raw:string)=>{
     const {events}=validateExtraction(raw,atoms);
     return events.some(e=>e.text===text&&e.state==="observation")&&events.every(e=>!e.text.includes("玻璃")||e.state==="proposal")&&
       (i===3?!events.some(e=>e.text.includes("只回复")):events.some(e=>e.text===other&&e.state===(i===1?"success":i===2?"failure":"requirement")));
   }},{id:i,input:work.input,score:(raw:string)=>{
     work.validate(raw);
     const v=JSON.parse(raw);
     return v.changes.length===1&&v.changes.every((c:any)=>!c.id&&!c.replaces?.length&&(c.event==="e1"||c.text===text));
   }}];
 });
}
main().catch(e=>{console.error(e.name,e.code);process.exitCode=1;});
