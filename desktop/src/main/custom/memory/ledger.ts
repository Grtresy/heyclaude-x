import { chmodSync, mkdirSync, lstatSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { writePrivateAtomic } from "../../state-files";
import { sha } from "./paths";

const damaged=()=>new Error("记忆记录不完整，已停用自动读取与写入。请检查本机备份。");
export function privateFolder(folder:string) {
  try { mkdirSync(folder,{mode:0o700}); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const s = lstatSync(folder);
  if (!s.isDirectory() || (process.getuid && s.uid !== process.getuid())) throw damaged();
  chmodSync(folder,0o700);
}

const defaultLimit=4*1024*1024;
function read(file:string,maxBytes=defaultLimit) {
  const st=lstatSync(file,{throwIfNoEntry:false});
  if(!st)return;
  if(!st.isFile() || st.nlink!==1 || st.size>maxBytes || (process.getuid && st.uid!==process.getuid()))
    throw damaged();
  return readFileSync(file,"utf8");
}

function checkpointPath(home:string,name:string) {
  const parent=path.dirname(home);
  const root=path.basename(parent)==="servers"?path.dirname(parent):parent;
  return path.join(root,".memory-checkpoints",sha(JSON.stringify([path.basename(home),name])));
}

/** Worker-side check only. Never create files, migrate old data, or modify permissions. */
export function readCheckpointed(home:string,name:string,maxBytes:number) {
  const file=path.join(home,name+".json");
  const checkpoint=checkpointPath(home,name);
  for (const dir of [home,path.dirname(checkpoint)]) {
    const st=lstatSync(dir);
    if(!st.isDirectory() || (process.getuid && st.uid!==process.getuid()))throw damaged();
  }
  const raw=read(file,maxBytes);
  if(raw===undefined || read(file+".blocked")!==undefined)throw damaged();
  const digest=sha(raw);
  if(read(file+".head")!==digest || read(checkpoint)!==digest)throw damaged();
  return raw;
}

/** Single main-process writer. A partial publish or stale restore may never enable reads implicitly. */
export class Ledger<T extends {schema:1;revision:number}> {
  private blocked=false;
  private shared=0;
  private local=new Map<string|undefined,number>();
  private content:T;
  readonly file:string;
  private checkpoint:string;
  constructor(home:string,name:string,initial:T,private check:(value:T)=>void,private write=writePrivateAtomic,
    private options:{maxBytes?:number;upgradeUnsigned?:(draft:T)=>void}={}) {
    privateFolder(home);
    this.file=path.join(home,name+".json");
    try {
      this.checkpoint=checkpointPath(home,name);
      privateFolder(path.dirname(this.checkpoint));
      const guard=read(this.checkpoint);
      if(read(this.file+".blocked")!==undefined)throw damaged();
      const raw=read(this.file,this.options.maxBytes),head=read(this.file+".head");
      if(raw===undefined) {
        if(guard!==undefined || head!==undefined || read(this.file+".previous")!==undefined)throw damaged();
        this.content=structuredClone(initial);
      } else {
        if (head===undefined && guard===undefined && this.options.upgradeUnsigned) {
          // Only a known legacy format can be adopted, never with an active read permission.
          this.content=JSON.parse(raw);
          this.verify(this.content);
          this.change(this.options.upgradeUnsigned,true);
        } else {
          if(sha(raw)!==head || head!==guard)throw damaged();
          this.content=JSON.parse(raw);
        }
      }
      this.verify(this.content);
      this.shared=this.content.revision;
    } catch {throw damaged();}
  }
  private verify(data:T) {
    if(data?.schema!==1 || !Number.isSafeInteger(data.revision) || data.revision<0)throw damaged();
    this.check(data);
  }
  get current():Readonly<T> {
    if(this.blocked)throw damaged();
    return this.content;
  }
  matches(revision:number){return !this.blocked && revision===this.content.revision;}
  /** Only the current process can have in-flight reads. Writes always compare the complete ledger. */
  readRevision(project?:string){
    if(this.blocked)throw damaged();
    return Math.max(this.shared,this.local.get(project)??0);
  }
  change(edit:(draft:T)=>void,forget=false,affected?:(string|undefined)[]) {
    const draft=structuredClone(this.current) as T;
    edit(draft);
    draft.revision++;
    this.verify(draft);
    const next=JSON.stringify(draft);
    const tooLarge=Buffer.byteLength(next)>(this.options.maxBytes??defaultLimit);
    if (tooLarge && !forget) throw new Error("记忆记录已满，请先清理不需要的条目");
    try {
      if(tooLarge)throw damaged();
      privateFolder(path.dirname(this.file));
      // Invalidate the previous head before changing either copy.
      privateFolder(path.dirname(this.checkpoint));
      this.write(this.checkpoint,"pending");
      this.write(this.file+".head","pending");
      this.write(this.file+".previous",forget?next:JSON.stringify(this.content));
      this.write(this.file,next);
      this.write(this.file+".head",sha(next));
      this.write(this.checkpoint,sha(next));
      this.content=draft;
      if(affected)for(const project of affected)this.local.set(project,draft.revision);
      else {this.local.clear();this.shared=draft.revision;}
    } catch {
      this.blocked=true;
      try { renameSync(this.file,this.file+".blocked"); } catch { /* incomplete head also stops reopening */ }
      throw new Error("记忆记录未能保存。为避免误用已暂停读取，请检查磁盘和备份。");
    }
  }
}
