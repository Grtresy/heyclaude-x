// Explicit, one-session repair for an existing desktop Code created before automatic binding.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {SshTargets} from "../src/main/custom/ssh-targets";
import {memoryDestination} from "../src/main/session-connection";
import {TranscriptStore} from "../src/main/transcript-store";
import {ProjectCatalog} from "../src/main/custom/memory/catalog";
import {managedRoots,uuid} from "../src/main/custom/chat-workspaces";
import {PrivateHistory} from "../src/main/custom/memory/history";
import type {SavedSession,Settings} from "../src/shared/types";
import {sha} from "../src/main/custom/memory/paths";
import {CUSTOM_ROOT} from "../src/shared/connections";
const userData=path.join(os.homedir(),"Library/Application Support/heyClaude X");
const offline=()=>assert(!fs.lstatSync(path.join(userData,"SingletonLock"),{throwIfNoEntry:false}));
const read=(file:string)=>{
 assert(fs.realpathSync.native(file)===file&&fs.lstatSync(file).nlink===1);
 return fs.readFileSync(file,"utf8");
};
async function repair(){
 offline();
 const settings:Settings=JSON.parse(read(path.join(userData,"settings.json")));
 const c=settings.connections?.find(p=>p.id===settings.selectedConnectionId);
 assert(c?.kind==="ssh"&&uuid(c.id)&&c.host==="heyclaude"&&c.preinstalledRoot===CUSTOM_ROOT);
 const targets=new SshTargets(()=>[c],()=>{throw Error("route changed")});
 await targets.refresh();
 const profile=targets.bind(c),destination=memoryDestination(profile);
 const catalog=new ProjectCatalog({userData,managedRoots:managedRoots(userData)},id=>{assert(id===c.id);return destination;});
 const home=path.join(userData,"servers",c.id),dir=path.join(home,"sessions"),store=new TranscriptStore(dir);
 const root=fs.realpathSync.native(process.argv[2]),created=Number(process.argv[3]);
 const matches=store.memoryInventory().filter(m=>m.createdAt===created&&m.workspace===root);
 assert(matches.length===1&&uuid(matches[0].id));
 const file=path.join(dir,matches[0].id+".json"),prior=read(file);
 const saved:SavedSession=JSON.parse(prior),m=saved.meta;
 assert(m.id===matches[0].id&&m.createdAt===created&&m.workspace===root&&m.surface==="code"&&uuid(m.conversationKey)&&
  !m.projectId&&!m.memoryIdentity&&!m.memoryOff&&!m.taskId&&!m.startedBy&&!m.forkedFrom&&!m.archivedAt&&
  m.sshTarget===profile.sshTarget&&m.connectionId===c.id&&saved.connectionId===c.id&&!new PrivateHistory(c.id,home).disabled(m.conversationKey));
 const grant=catalog.restore(c.id).find(r=>r.auth.projectId===catalog.codeProject(root,c.id));
 assert(grant?.policy&&grant.auth.destination===sha(destination));
 assert(saved.items.length===3&&saved.items[0].kind==="user"&&!saved.items[0].memorySource&&!saved.items[0].memoryReceipt&&saved.items.at(-1)?.kind==="turn");
 const backup=fs.realpathSync.native(process.argv[4]);
 assert(path.dirname(backup)===path.join(os.homedir(),"Applications/HCX Backups"));
 fs.writeFileSync(path.join(backup,"binding.json"),JSON.stringify({id:m.id,previous:sha(prior),added:["projectId","memoryIdentity"]}),{mode:0o600,flag:"wx",flush:true});
 m.projectId=grant.auth.projectId;m.memoryIdentity=grant.auth.destination;
 offline();assert(prior===read(file)&&catalog.valid(grant.auth));
 store.save(saved);store.flushIndex();
 const check=JSON.parse(read(file));
 assert(new TranscriptStore(dir).memoryInventory().find(t=>t.id===m.id)?.projectId===m.projectId);
 delete check.meta.projectId;delete check.meta.memoryIdentity;
 assert(JSON.stringify(check)===JSON.stringify(JSON.parse(prior)));
 console.log("Verified one Code binding, original messages untouched");
}
repair().catch(e=>{console.error(e.name,e.stack?.split("\n").filter((s:string)=>s.startsWith("    at ")).slice(0,2));process.exitCode=1;});
