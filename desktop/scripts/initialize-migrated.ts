// Offline maintenance. Only run with explicit approval for the exact reviewed projects.
import {retryInput} from "./reviewed-retry";
import fs from "node:fs";
import {maintenanceConfig} from "../../scripts/maintenance-config";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import {ProjectCatalog} from "../src/main/custom/memory/catalog";
import {DraftStore} from "../src/main/drafts";
import {managedRoots,uuid,ChatWorkspaces} from "../src/main/custom/chat-workspaces";
import {sha} from "../src/main/custom/memory/paths";
import {PrivateHistory} from "../src/main/custom/memory/history";
import {Sources} from "../src/main/custom/memory/v2/sources";
import {Graph} from "../src/main/custom/memory/v2/graph";
import {MemoryDatabase} from "../src/main/custom/memory/v2/sqlite";
import {MemoryQueue} from "../src/main/custom/memory/v2/queue";
import {MemoryRuntime} from "../src/main/custom/memory/v2/runtime";
import {HistoryImports} from "../src/main/custom/memory/v2/imports";
import {eligibleConversation,reviewedPrefix} from "../src/main/custom/memory/v2/conversations";
import {spaceKey,partition,type Access} from "../src/main/custom/memory/v2/contracts";
import {runMemoryModel} from "../src/main/custom/memory/v2/remote";
import {RemoteManager,type RemoteEndpoint} from "../src/main/remote";
import {CUSTOM_ROOT} from "../src/shared/connections";
import {formats} from "../src/shared/projects";
import {memoryDestination,connectionScope} from "../src/main/session-connection";
import {TranscriptStore} from "../src/main/transcript-store";
import {SshTargets} from "../src/main/custom/ssh-targets";
import type {Settings,SavedSession} from "../src/shared/types";

const userData=path.join(os.homedir(),"Library/Application Support/heyClaude X");
const read=(f:string)=>{assert(fs.realpathSync.native(f)===f&&fs.lstatSync(f).nlink===1);return JSON.parse(fs.readFileSync(f,"utf8"));};
const offline=()=>!fs.lstatSync(path.join(userData,"SingletonLock"),{throwIfNoEntry:false});
const config=maintenanceConfig();
const plan=new Map(Object.entries(config.projects));
async function main(){
 const op=process.argv[2];assert(["inspect","initialize","verify","resume"].includes(op));
 const settings:Settings=read(path.join(userData,"settings.json"));
 const profile=settings.connections!.find(p=>p.id===settings.selectedConnectionId);
 assert(profile?.kind==="ssh"&&profile.host==="heyclaude"&&profile.preinstalledRoot===CUSTOM_ROOT&&profile.authMode==="claude-login"&&!profile.stripBetas);
 const targets=new SshTargets(()=>[profile],()=>{throw Error("route changed")});
 await targets.refresh();
 const c=targets.bind(profile),owner=c.id,identity=sha(memoryDestination(c));
 const home=path.join(userData,"servers",owner),dir=path.join(home,"sessions");
 const roots=managedRoots(userData);
 const chats=new ChatWorkspaces(owner,path.join(home,"chat-workspaces.json"),roots[0],userData,()=>connectionScope(c),new DraftStore({file:path.join(home,"drafts.json")}));
 const store=new TranscriptStore(dir),inventory=store.memoryInventory();
 for(const m of inventory)if(m.surface==="chat"){
  try{chats.validate(m.workspace,m);console.log("chat valid");}catch{console.log("chat unavailable");}
 }
 const registry=read(path.join(userData,"project-memory/catalog.json"));
 const projects=registry.projects;
 if(op==="initialize")assert(!registry.trusted?.length&&projects.every((p:{formats:string[]})=>p.formats.join()==="txt"));
 assert(projects.length===plan.size);
 const reviews=new Map<string,string>();
 const approved=new Set<string>();
 for(const p of projects){
  assert(p.enabled&&p.name===path.basename(p.root)&&plan.has(p.name));
  const folder=path.join(home,"context-imports",p.id);
  const rows=fs.readdirSync(folder).filter(f=>f.endsWith(".json"));assert(rows.length===plan.get(p.name));plan.delete(p.name);
  let total=0,n=0;
  for(const f of rows){
   const id=read(path.join(folder,f)).destination;assert(uuid(id)&&!approved.has(id));
   const m=inventory.find(m=>m.id===id);assert(m&&m.projectId===p.id&&m.workspace===p.root&&m.memoryIdentity===identity);
   if(m.memoryOff||m.forkedFrom)continue;
   const saved:SavedSession=read(path.join(dir,id+".json"));
   assert(eligibleConversation(saved.meta,{owner,project:p.id,identity,id,key:m.conversationKey})&&saved.meta.workspace===p.root);
   const review=reviewedPrefix(saved);if(!review.turns)continue;
   if(p.name!==config.previouslyImported){
    reviews.set(m.conversationKey!,JSON.stringify(review));approved.add(id);
   }
   total+=review.turns;n++;
  }
  console.log(p.name,rows.length,n,total);
 }
 if(op==="inspect")return;
 assert(offline());
 const catalog=new ProjectCatalog({userData,managedRoots:roots},id=>{assert(id===owner);return memoryDestination(c);});
 const db=new MemoryDatabase(catalog.home),queue=new MemoryQueue(db),bank=new PrivateHistory(owner,home);
 const blocked=()=>{throw Error("history only")};
 const sources=new Sources(new Graph(queue),{files:{catalog,list:blocked,validate:blocked,read:blocked},history:id=>id===owner?bank:blocked()});
 let endpoint:RemoteEndpoint|undefined;
 const manager=new RemoteManager({dataDir:userData,bundleDir:path.resolve("out/server"),isolatedRoot:CUSTOM_ROOT,hostKey:async host=>targets.key(host)});
 const runtime=new MemoryRuntime(sources,{eligible:a=>offline()&&a.owner===owner&&a.destination===identity,available:offline,changed:()=>{},
 model:()=>endpoint?async(input,options)=>{
  await targets.refresh();targets.verify(c);assert(offline());
  const retry=op==="resume"?retryInput(input):undefined;
  const result=await runMemoryModel({serverUrl:endpoint!.getUrl(),token:endpoint!.token,authMode:c.authMode,apiBaseUrl:c.apiBaseUrl,egress:c.egress,model:options.model},retry?.input??input,options);
  return retry?{...result,text:retry.decode(result.text)}:result;
 }:undefined});
 const accesses:Access[]=[];
 const temporary=new Set<string>();
 const revision=(a:Access)=>queue.settings(a.key).revision;
 const policy={read:true,contribute:true,background:true,share:false,paused:false,model:"claude-opus-5-5",dailyCalls:10};
 try{
  if(op==="initialize"){
   const folder=path.join(home,"reviewed-history");
   fs.mkdirSync(folder,{recursive:true,mode:0o700});assert(fs.realpathSync.native(folder)===folder);
   for(const [key,json] of reviews){
    const f=path.join(folder,key+".json");
    if(!fs.existsSync(f))fs.writeFileSync(f,json,{flag:"wx",mode:0o600,flush:true});
    assert(JSON.stringify(read(f))===json);
   }
   for(const p of catalog.all){
    assert(offline());
    if(p.formats.join()==="txt"){
     for(const include of p.excluded)catalog.configure(p.id,{include});
     catalog.configure(p.id,{formats:[...formats]});
    }
    const auth=catalog.allow(p.id,owner,"full",undefined,true)!;
    accesses.push(runtime.bind(auth,policy,queue.settings(spaceKey(partition(auth))).revision));
   }
  }else{
   runtime.restore(owner);
   for(const p of catalog.all){
    const auth=catalog.access(p.id,owner);assert(auth?.persistent);
    const a=runtime.access(auth);assert(a?.policy.read&&a.policy.contribute);accesses.push(a);
   }
  }
  const imports=new HistoryImports(sources,()=>inventory.filter(m=>approved.has(m.id)));
  for(const a of accesses){
   const preview=await imports.preview(a);
   console.log("new",catalog.get(a.auth.projectId).name,preview.sessions.length,preview.sessions.reduce((n,s)=>n+s.newMessages,0));
   if(op==="resume")assert(!preview.sessions.length&&a.policy.read&&a.policy.contribute&&a.policy.background&&!a.policy.paused&&
     !a.policy.share&&a.policy.model===policy.model&&a.policy.dailyCalls===10);
   if(op==="initialize"&&preview.sessions.length)await imports.commit(a,revision(a),preview.ticket,preview.sessions.map(s=>s.id),async()=>true);
  }
  if(op==="verify"){
   assert(db.get<{quick_check:string}>("PRAGMA quick_check")?.quick_check==="ok");
   assert(!db.get("SELECT 1 FROM sources WHERE origin NOT LIKE 's:%'"));
   assert(!db.get("SELECT 1 FROM scopes WHERE owner<>? OR destination<>?",owner,identity));
   for(const a of accesses){
    const batches=imports.batches(a);
    const recall=runtime.recall(a.auth,false);
    const view=await recall.select("继续上次的项目工作","new",new AbortController().signal);
    assert(recall.valid());
    const stat=queue.status(a.key);
    assert(a.policy.dailyCalls===10&&!a.policy.share&&a.policy.background&&!a.policy.paused);
    const records=db.get<{n:number}>("SELECT count(*) n FROM events WHERE k=? AND retired=0 AND review=0",a.key)!.n;
    if(records)assert(view.records.length>0);
    console.log("verified",catalog.get(a.auth.projectId).name,batches.reduce((n,b)=>n+b.processed,0),batches.reduce((n,b)=>n+b.total,0),
      "visible",view.records.length,"pending",stat.pendingSources,stat.pendingEvents,"cache",stat.cache?.total.reports,stat.calls);
   }
   return;
  }
  const conn=await manager.connectWithAuth(c,targets.verify(c));
  assert(conn.authStatus==="logged-in");endpoint=conn;
  for(const a of accesses){
   let access=a;
   const status=queue.status(a.key);
   if(status.pendingSources||status.pendingEvents||status.failed){
    access=runtime.bind(a.auth,{...policy,dailyCalls:op==="resume"?120:100},revision(a),true);
    temporary.add(a.key);
    runtime.request(access,revision(access));
   }
  }
  for(let i=0;i<200;i++){
   const outcome=await runtime.cycle();
   console.log("cycle",i,outcome,accesses.map(a=>queue.status(a.key).pending).join(","));
   if(outcome==="idle"||!offline())break;
  }
 }finally{
  for(const a of accesses){
   if(temporary.has(a.key)&&offline())runtime.bind(a.auth,a.policy,revision(a));
   console.log("status",catalog.get(a.auth.projectId).name,queue.status(a.key).pending,queue.status(a.key).reason,runtime.reason(a));
  }
  runtime.close();await manager.dispose();
 }
}
main().catch(e=>{console.error(e.name,e.code??"",e.stack?.split("\n").filter((s:string)=>s.includes("    at ")).slice(0,4));process.exitCode=1;});
