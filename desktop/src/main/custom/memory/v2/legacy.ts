import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, realpathSync, mkdirSync,
  readdirSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { SavedSession, ChatItem } from "../../../../shared/types";
import { uuid } from "../../chat-workspaces";
import { sha, MAX_FILE, stamp } from "../paths";
import { legacyCandidates, safeMemoryText } from "./conversations";

type Scope = {owner:string;project:string;identity:string;root:string};
const stale=()=>new Error("旧版历史或目标已变化，请重新预览。");
const idOk=(id:string)=>typeof id==="string"&&/^[\w-]{8,64}$/.test(id);
function read(file:string) {
  if(realpathSync.native(file)!==file)throw stale();
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=fstatSync(fd,{bigint:true});
    if(!st.isFile()||st.nlink!==1n||st.size>BigInt(MAX_FILE)||Number(st.uid)!==process.getuid?.())throw stale();
    const text=readFileSync(fd,"utf8");
    if(stamp(lstatSync(file,{bigint:true}))!==stamp(st))throw stale();
    return text;
  } finally {closeSync(fd);}
}
function directory(dir:string){
  if(realpathSync.native(dir)!==dir||!lstatSync(dir).isDirectory())throw stale();
}
function privateDir(dir:string){
  if(!lstatSync(dir,{throwIfNoEntry:false}))mkdirSync(dir,{mode:0o700});
  directory(dir);
  const st=lstatSync(dir);
  if(st.uid!==process.getuid?.()||(st.mode&0o077))throw stale();
}
function save(file:string,data:string){
  writeFileSync(file,data,{mode:0o600,flag:"wx",flush:true});
  if(read(file)!==data)throw stale();
}
function exists(file:string){return !!lstatSync(file,{throwIfNoEntry:false});}
type Row={id:string;title:string;count:number;status:"new"|"same"|"conflict";fingerprint:string};
type Entry={row:Row;copy:SavedSession};
export type LegacyPreview={rows:Row[];skipped:number};
export class LegacyHistory {
  constructor(private source:string,private target:string,private scope:Scope){
    if(!uuid(scope.project)||!/^\w[\w-]{0,79}$/.test(scope.owner)||!/^([a-f0-9]{64})$/.test(scope.identity))throw stale();
    directory(scope.root);
    directory(source);
    directory(target);
    if(source===target)throw stale();
  }
  private file(id:string){
    if(!/^legacy-[a-f0-9]{40}$/.test(id))throw stale();
    return path.join(this.target,id+".json");
  }
  private scan():{entries:Entry[];skipped:number}{
    const {root,owner,project,identity}=this.scope;
    const entries:Entry[]=[];
    let skipped=0;
    for(const server of readdirSync(this.source,{withFileTypes:true})){
      if(!server.isDirectory()||!/^[\w-]{1,80}$/.test(server.name)||server.name==="_unassigned")continue;
      const dir=path.join(this.source,server.name,"sessions");
      if(!exists(path.join(dir,"index.json")))continue;
      const index=JSON.parse(read(path.join(dir,"index.json")));
      if(index.version!==2||!index.sessions||typeof index.sessions!=="object")throw stale();
      for(const [indexId,{meta}] of Object.entries(index.sessions as Record<string,{meta:SavedSession["meta"]}>)){
        if(meta?.workspace!==root)continue;
        try {
          if(indexId!==meta.id||!idOk(meta.id))throw stale();
          const old:SavedSession=JSON.parse(read(path.join(dir,meta.id+".json")));
          const m=old.meta;
          if(m.id!==meta.id||m.workspace!==root||m.taskId!==undefined||m.startedBy!==undefined||
            m.forkedFrom!==undefined||m.memoryOff||m.projectId!==undefined||m.surface==="chat"||
            [old.connectionId,m.connectionId].some(v=>v!==undefined&&v!==server.name)||
            !Number.isSafeInteger(m.createdAt)||!Number.isSafeInteger(m.updatedAt))throw stale();
          const turns=legacyCandidates(old.items);
          if(!turns.length)throw stale();
          // Distinct, stable ID leaves the native conversation slot free. Never copy connection secrets.
          const id="legacy-"+sha(JSON.stringify([server.name,m.id])).slice(0,40);
          const title="旧版原话 · "+(safeMemoryText(m.title,100)?m.title:"未命名对话");
          const items:ChatItem[]=turns.flatMap<ChatItem>(t=>[
            {kind:"user",id:t.id,text:t.text,at:t.at,delivery:"delivered"},
            {kind:"turn",id:t.end,at:t.finished,subtype:"success"}
          ]);
          const fingerprint=sha(JSON.stringify([{owner,project,identity,root},id,title,items]));
          const copy:SavedSession={connectionId:owner,legacyReview:fingerprint,items,
            meta:{id,workspace:root,title,model:"",createdAt:m.createdAt,updatedAt:m.updatedAt,
              archivedAt:m.updatedAt,connectionId:owner,projectId:project,memoryIdentity:identity,
              surface:"code",conversationKey:randomUUID()}};
          const file=this.file(id);
          let status:Row["status"]="new";
          if(exists(file)){
            status="conflict";
            try{
              const prior:SavedSession=JSON.parse(read(file));
              if(prior.legacyReview===fingerprint&&prior.meta.id===id&&prior.meta.projectId===project&&
                prior.meta.memoryIdentity===identity&&JSON.stringify(prior.items)===JSON.stringify(items))status="same";
            }catch{/* an unreadable target is a conflict */}
          }
          entries.push({row:{id,title,count:turns.length,status,fingerprint},copy});
        }catch{skipped++;}
      }
    }
    if(new Set(entries.map(e=>e.row.id)).size!==entries.length)throw stale();
    return {entries,skipped};
  }
  preview():LegacyPreview{
    const {entries,skipped}=this.scan();
    return {rows:entries.map(e=>e.row),skipped};
  }
  private folder(batch:string){
    if(!uuid(batch))throw stale();
    const parent=path.join(path.dirname(this.target),"legacy-backups");
    privateDir(parent);
    return path.join(parent,batch);
  }
  apply(chosen:string[]){
    if(!Array.isArray(chosen)||!chosen.length||new Set(chosen).size!==chosen.length)throw stale();
    const selected=this.scan().entries.filter(e=>e.row.status==="new"&&chosen.includes(e.row.fingerprint));
    if(selected.length!==chosen.length)throw stale();
    const batch=randomUUID(),folder=this.folder(batch);
    privateDir(folder);
    const files=selected.map(({copy})=>{
      const text=JSON.stringify(copy),id=copy.meta.id;
      save(path.join(folder,id+".json"),text);
      return {id,digest:sha(text)};
    });
    save(path.join(folder,"manifest.json"),JSON.stringify({scope:this.scope,files}));
    const written:string[]=[];
    try{
      for(const {id,digest} of files){
        const file=this.file(id),tmp=path.join(folder,id+".stage");
        save(tmp,read(path.join(folder,id+".json")));
        linkSync(tmp,file);
        written.push(id);
        unlinkSync(tmp);
        if(sha(read(file))!==digest)throw stale();
      }
    }catch{
      for(const id of written)if(sha(read(this.file(id)))===files.find(f=>f.id===id)!.digest)unlinkSync(this.file(id));
      throw stale();
    }
    return batch;
  }
  rollback(batch:string,forget:(key:string)=>void){
    const folder=this.folder(batch);
    const manifest=JSON.parse(read(path.join(folder,"manifest.json")));
    if(JSON.stringify(manifest.scope)!==JSON.stringify(this.scope))throw stale();
    const matching:{id:string;key:string;digest:string}[]=[];
    for(const {id,digest} of manifest.files){
      const file=this.file(id);
      if(!exists(file))continue;
      const text=read(file),copy:SavedSession=JSON.parse(text);
      if(sha(text)!==digest||!copy.legacyReview||copy.meta.id!==id||!uuid(copy.meta.conversationKey))throw stale();
      matching.push({id,key:copy.meta.conversationKey,digest});
    }
    for(const {key} of matching)forget(key);
    for(const {id,digest} of matching){
      if(sha(read(this.file(id)))!==digest)throw stale();
      unlinkSync(this.file(id));
    }
    return matching.length;
  }
}
