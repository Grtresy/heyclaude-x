import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { SemanticProgress } from "../../../shared/projects";
import { projectModel } from "../../../shared/project-model";
import { cosine,dimension,type Encode } from "./encoder";

const model=projectModel.revision+":v1-mean-split";
const maxParts=40_000;
type Chunk={key:number;version:string;source:string;part:number;heading:string|null;body:string};
const missing=" FROM parts p JOIN sources s ON p.source=s.id LEFT JOIN vectors v ON v.chunk=p.id WHERE v.chunk IS NULL";
export class Vectors {
  private task?:AbortController;
  private failedQuery=false;
  private state:SemanticProgress["state"];
  private active:Promise<void>=Promise.resolve();
  constructor(private db:DatabaseSync,private encode?:Encode,private notify=()=>{},private permit?:()=>void) {
    this.state=encode?"pending":"off";
    db.exec("CREATE TABLE IF NOT EXISTS vectors(chunk INTEGER PRIMARY KEY REFERENCES parts(id) ON DELETE CASCADE,model TEXT NOT NULL,value BLOB NOT NULL)");
    if(!encode) db.exec("DELETE FROM vectors");
    else db.prepare("DELETE FROM vectors WHERE model<>? OR length(value)<>?").run(model,4*dimension);
  }
  progress(folder?:string):SemanticProgress {
    if(!this.encode)return {state:"off",done:0,total:0};
    if(folder) {
      const row=this.db.prepare("SELECT count(v.chunk) AS done,count(p.id) AS total FROM parts p JOIN sources s ON p.source=s.id LEFT JOIN vectors v ON v.chunk=p.id WHERE instr(s.rel,?)=1").get(folder+"/")!;
      const total=Number(row.total),done=Number(row.done);
      return {total,done,state:this.failedQuery||this.state==="failed"?"failed":done===total?"ready":this.state==="limited"?"limited":"pending"};
    }
    const {done,total}=this.db.prepare("SELECT (SELECT count(*) FROM vectors) AS done,(SELECT count(*) FROM parts) AS total").get()!;
    return {state:this.failedQuery?"failed":this.state,done:Number(done),total:Number(total)};
  }
  private again=false;
  async settled(){do {await this.active;} while(this.task);}
  cancel(){
    this.again=false;
    this.task?.abort();
    this.task=undefined;
    if(this.encode)this.state="pending";
  }
  build(){
    if(!this.encode)return;
    if(this.task){this.again=true;return;}
    this.again=false;
    this.state="pending";
    const controller=this.task=new AbortController();
    const {signal}=controller;
    const encode=this.encode;
    this.active=(async()=>{
      const next=this.db.prepare("SELECT p.id AS key,p.body,p.heading,p.source,p.part,s.version"+missing+" AND p.id>? ORDER BY p.id LIMIT 32");
      const insert=this.db.prepare("INSERT OR IGNORE INTO vectors SELECT p.id,?,? FROM parts p JOIN sources s ON p.source=s.id WHERE p.id=? AND p.part=? AND p.source=? AND s.version=?");
      let last=0,count=this.progress().done;
      while(count<maxParts) {
        signal.throwIfAborted();
        const rows=next.all(last) as unknown as Chunk[];
        if(!rows.length)break;
        for(const row of rows) {
          signal.throwIfAborted();
          const text=(row.heading&&!row.body.startsWith(row.heading)?row.heading.slice(-140)+"\n":"")+row.body;
          this.permit?.();
          const vec=await encode(text,false,signal);
          signal.throwIfAborted();
          this.permit?.();
          if(vec.length!==dimension || !vec.every(Number.isFinite)) throw new Error("向量无效");
          insert.run(model,new Uint8Array(vec.buffer,vec.byteOffset,vec.byteLength),row.key,row.part,row.source,row.version);
          last=row.key;
          count++;
          if(count%10===0)this.notify();
          if(count===maxParts)break;
        }
        await yieldLoop();
      }
      signal.throwIfAborted();
      this.state=this.progress().total>maxParts?"limited":"ready";
    })().catch(()=>{if(!signal.aborted)this.state="failed";}).finally(()=>{
      if(this.task===controller){
        this.task=undefined;
        if(this.again)this.build();
        this.notify();
      }
    });
  }
  async nearest(query:string,limit:number,signal?:AbortSignal,folder?:string) {
    if(!this.encode || this.state==="failed" || !this.progress().done)return [];
    const q=await this.encode(query,true,signal).catch(e=>{
      if(!signal?.aborted){this.failedQuery=true;this.notify();}
      throw e;
    });
    if(this.failedQuery){this.failedQuery=false;this.notify();}
    signal?.throwIfAborted();
    this.permit?.();
    const best:{key:number;score:number}[]=[];
    // Per-project table only. Bound candidate memory and fetch full source text just for the top hits.
    const rows=folder ?
      this.db.prepare("SELECT v.chunk,v.value FROM vectors v JOIN parts p ON p.id=v.chunk JOIN sources s ON s.id=p.source WHERE instr(s.rel,?)=1").iterate(folder+"/") :
      this.db.prepare("SELECT chunk,value FROM vectors").iterate();
    for(const {chunk,value} of rows) {
      if(!(value instanceof Uint8Array) || value.byteLength!==dimension*4) continue;
      const bytes=value.byteOffset%4 ? value.slice() : value;
      const score=cosine(q,new Float32Array(bytes.buffer,bytes.byteOffset,dimension));
      if(!Number.isFinite(score) || score<=0 || best.length>=limit && best.at(-1)!.score>=score) continue;
      const at=best.findIndex(b=>score>b.score);
      best.splice(at<0?best.length:at,0,{key:Number(chunk),score});
      if(best.length>limit)best.pop();
    }
    // SQLite may reuse a rowid between selecting the nearest neighbors and reading them.
    const versionAt=this.db.prepare("SELECT s.version FROM parts p JOIN sources s ON s.id=p.source WHERE p.id=?");
    return best.map(({key})=>({key,version:versionAt.get(key)?.version}));
  }
}
