import { lstatSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { writePrivateAtomic } from "../../state-files";
import { privateFolder } from "./catalog";
import { sha } from "./paths";

const damaged=()=>new Error("记忆记录不完整，已停用自动读取与写入。请检查本机备份。");
const maxBytes=4*1024*1024;
function read(file:string) {
  const st=lstatSync(file,{throwIfNoEntry:false});
  if(!st)return;
  if(!st.isFile() || st.nlink!==1 || st.size>maxBytes || (process.getuid && st.uid!==process.getuid()))
    throw damaged();
  return readFileSync(file,"utf8");
}

/** Single main-process writer. A partial publish or stale restore may never enable reads implicitly. */
export class Ledger<T extends {schema:1;revision:number}> {
  private blocked=false;
  private shared=0;
  private local=new Map<string|undefined,number>();
  private content:T;
  readonly file:string;
  private checkpoint:string;
  constructor(home:string,name:string,initial:T,private check:(value:T)=>void,private write=writePrivateAtomic) {
    privateFolder(home);
    this.file=path.join(home,name+".json");
    try {
      const parent=path.dirname(home);
      const root=path.basename(parent)==="servers"?path.dirname(parent):parent;
      const guards=path.join(root,".memory-checkpoints");
      privateFolder(guards);
      this.checkpoint=path.join(guards,sha(JSON.stringify([path.basename(home),name])));
      const guard=read(this.checkpoint);
      if(read(this.file+".blocked")!==undefined)throw damaged();
      const raw=read(this.file),head=read(this.file+".head");
      if(raw===undefined) {
        if(guard!==undefined || head!==undefined || read(this.file+".previous")!==undefined)throw damaged();
        this.content=structuredClone(initial);
      } else {
        if(sha(raw)!==head || head!==guard)throw damaged();
        this.content=JSON.parse(raw);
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
    if(Buffer.byteLength(next)>maxBytes)throw new Error("记忆记录已满，请先清理不需要的条目");
    try {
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
