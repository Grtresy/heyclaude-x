import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {TranscriptStore} from "../src/server/session-state";
import type {WorkspaceInfo} from "../src/protocol";

export type ContextPlan={id:string;digest:string;bytes:number;files:number};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fail=(kind="invalid")=>new Error("archive-"+kind);
export function projectDir(root:string,id:string){
  if(!uuid.test(id))throw fail("stage1");
  const work=path.join(root,id,"work");
  return path.join(root,id,".claude","projects",work.replace(/[^a-zA-Z0-9]/g,"-"));
}
function owned(file:string){
  const st=fs.lstatSync(file);
  if(st.uid!==process.getuid?.()||fs.realpathSync.native(file)!==file||st.isSymbolicLink())throw fail("stage2");
  return st;
}
// Only user-owned conversation files. Exclude application state, authentication and runtime directories.
export function inspectContext(dir:string,id:string,to?:string):ContextPlan {
  if(!uuid.test(id)||!owned(dir).isDirectory())throw fail("stage3");
  const hash=createHash("sha256");let bytes=0,files=0,main=false;
  function visit(rel:string){
    const src=path.join(dir,rel),st=owned(src);
    const dst=to&&path.join(to,rel);
    if(st.isDirectory()){
      if(dst)fs.mkdirSync(dst,{mode:0o700});
      for(const entry of fs.readdirSync(src).sort()){
        if(!rel&&![id,id+".jsonl","memory"].includes(entry))throw fail("stage4");
        visit(path.join(rel,entry));
      }
      return;
    }
    if(!st.isFile()||st.nlink!==1||st.size>512*1024*1024||!/[.](jsonl|json|txt|md|png|jpe?g|webp)$/i.test(rel))throw fail("stage5");
    const data=fs.readFileSync(src);
    if(rel===id+".jsonl"){
      let seen=false;
      for(const line of data.toString("utf8").trim().split("\n")){
        if(JSON.parse(line).type==="user")seen=true;
      }
      if(!seen)throw fail("stage6");
      main=true;
    }
    if(st.size!==data.length||owned(src).mtimeMs!==st.mtimeMs)throw fail("stage7");
    hash.update(JSON.stringify([rel,data.length])).update(data);
    files++;bytes+=data.length;
    if(dst)fs.writeFileSync(dst,data,{flag:"wx",mode:0o600,flush:true});
  }
  visit("");
  if(!main)throw fail("stage8");
  return {id,digest:hash.digest("hex"),bytes,files};
}
/** Reconstruct the original hash if either app has appended native rows since copy. */
export function verifySnapshot(dir:string,plan:ContextPlan,now=inspectContext(dir,plan.id)){
  if(now.digest===plan.digest)return {preserved:true,added:0,dialogue:0};
  const extra=now.bytes-plan.bytes;
  if(now.files!==plan.files||!Number.isSafeInteger(extra)||extra<=0)return {preserved:false,added:0,dialogue:0};
  const hash=createHash("sha256");
  let added=0,dialogue=0;
  function visit(rel:string){
    const file=path.join(dir,rel),stat=owned(file);
    if(stat.isDirectory()){
      for(const name of fs.readdirSync(file).sort())visit(path.join(rel,name));
      return;
    }
    if(!stat.isFile()||stat.nlink!==1||stat.size>512*1024*1024)throw fail("stage12");
    let data=fs.readFileSync(file);
    if(rel===plan.id+".jsonl"){
      if(extra>=data.length)throw fail("stage13");
      for(const line of data.subarray(data.length-extra).toString("utf8").split("\n")){
        if(!line.trim())continue;
        added++;
        if(["user","assistant"].includes(JSON.parse(line).type))dialogue++;
      }
      data=data.subarray(0,data.length-extra);
    }
    hash.update(JSON.stringify([rel,data.length])).update(data);
  }
  visit("");
  return {preserved:hash.digest("hex")===plan.digest,added,dialogue};
}
export function importContext(source:string,destination:string,plan:ContextPlan,workspace:WorkspaceInfo){
  if(source===destination||!owned(destination).isDirectory())throw fail("stage9");
  const src=projectDir(source,plan.id);
  if(inspectContext(src,plan.id).digest!==plan.digest)throw fail("stage10");
  // Fresh X-owned session through its standard constructor. No old account or session state is read.
  const store=new TranscriptStore(destination);
  const created=store.create(workspace);
  const {record}=created;
  const dir=projectDir(destination,record.sessionId);
  fs.mkdirSync(path.dirname(dir),{recursive:true,mode:0o700});
  if(inspectContext(src,plan.id,dir).digest!==plan.digest||inspectContext(dir,plan.id).digest!==plan.digest||
    inspectContext(src,plan.id).digest!==plan.digest)throw fail("stage11");
  record.native=plan.id;
  store.save(record);
  if(!store.available(record))throw fail("stage12");
  return created;
}
