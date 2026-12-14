import {outline} from "./outline";
import { fileURLToPath } from "node:url";
import type { Encode } from "./encoder";
import { modelHome } from "./model-files";
import { EmbeddingQueue } from "./embedding-queue";
import { retrieve } from "./retrieval";
import { ProjectWatch } from "./watch";
import { ProjectIndex, clearIndex } from "./project-index";
import { databaseHome, indexPermission } from "./catalog";
import { projectRoot, type Safety, type Scope } from "./paths";
import type { Request, Response } from "./rpc";

let encoder:EmbeddingQueue|undefined;
function encoding(safety:Safety):Encode {
  return async(text,query,signal)=>{
    signal?.throwIfAborted();
    if(!encoder || encoder.closed)
      encoder=new EmbeddingQueue(fileURLToPath(new URL("./encoder-worker.js",import.meta.url)),modelHome(safety.userData));
    return encoder.encode(text,query,signal);
  };
}
const reply=(response:Response)=>process.parentPort.postMessage(response);
class Active {
  readonly index:ProjectIndex;
  private watcher:ProjectWatch;
  private stopped=false;
  private lastPing=0;
  private ping?:NodeJS.Timeout;
  private readonly audit:NodeJS.Timeout;
  private recheck?:NodeJS.Timeout;
  readonly permit:()=>void;
  constructor(readonly scope:Scope,safety:Safety) {
    const home=databaseHome(safety.userData);
    const check=indexPermission(home,scope);
    check();
    this.permit=()=>{
      try { check(); } catch (error) {
        // Any failed read stops this operation immediately. An unrelated catalog write
        // may be between checkpoints, so recheck once before closing the watcher.
        if(!this.stopped && !this.recheck)this.recheck=setTimeout(()=>{
          this.recheck=undefined;
          if(this.stopped || active.get(scope.id)!==this)return;
          try { check(); } catch {
            deactivate(scope.id);
            reply({deactivated:scope.id,epoch:scope.epoch});
            return;
          }
          this.scan();
        },250);
        throw error;
      }
    };
    const root=projectRoot(scope.root,safety);
    if(root.identity!==scope.identity || !scope.enabled) throw new Error("目录身份已改变");
    this.index=new ProjectIndex(scope,home,undefined,()=>{
      const now=Date.now();
      if(now-this.lastPing>=200) {this.lastPing=now; reply({changed:scope.id});}
      else if(!this.ping)this.ping=setTimeout(()=>{this.ping=undefined;reply({changed:scope.id});},200);
    },scope.semantic?encoding(safety):undefined,this.permit);
    this.audit=setInterval(()=>{try{this.permit();}catch{/* recheck scheduled */}},1000);
    this.audit.unref();
    this.watcher=new ProjectWatch(scope,this.index,()=>reply({changed:scope.id}),()=>this.scan());
    this.scan();
  }
  scan(retry=false) {
    void this.index.scan(retry).catch(()=>{}).finally(()=>{ if(!this.stopped) reply({changed:this.scope.id}); });
  }
  close() {
    this.stopped=true;
    clearInterval(this.audit);
    clearTimeout(this.recheck);
    this.watcher.close();
    clearTimeout(this.ping);
    this.index.close();
  }
}
const active=new Map<string,Active>();
function deactivate(id:string) {
  active.get(id)?.close();
  active.delete(id);
  if(encoder && ![...active.values()].some(a=>a.scope.semantic)){encoder.stop();encoder=undefined;}
}
async function dispatch(m:Request) {
  const existing=active.get(m.project);
  if(m.method==="stop") {
    deactivate(m.project);
    if (m.data.action!=="close") clearIndex(m.data.home,m.project);
    return;
  }
  if(m.method==="start") {
    if(existing?.scope.epoch===m.epoch) return existing.permit();
    existing?.close();
    active.delete(m.project);
    active.set(m.project,new Active(m.data.scope,m.data.safety));
    return;
  }
  if(!existing || existing.scope.epoch!==m.epoch) throw new Error("项目已暂停或权限已改变");
  existing.permit();
  const db=existing.index;
  switch(m.method) {
    case "refresh":return existing.scan(m.data.retry);
    case "list":return db.list(m.data.offset,m.data.limit,m.data.folder,m.data.readable);
    case "outline":return outline(db,m.data.folder);
    case "search":return retrieve(db,m.data.q,m.data.limit,{folder:m.data.folder,method:m.data.rerank?"rerank":"hybrid"});
    case "read":return db.read(m.data.id,m.data.version,m.data.start,m.data.limit,m.data.folder);
    case "validate":return db.validate(m.data.refs,m.data.folder);
  }
}
process.parentPort.on("message",({data}: {data:Request})=>{
  void dispatch(data).then(value=>reply({key:data.key,value}),error=>{
    const reason=String(error?.message??"");
    reply({key:data.key,failure:/^(来源已改变|项目正在核对|本机索引损坏|无法核验项目|超出请求范围|查询限|项目已暂停|目录身份)/.test(reason)
      ?reason.slice(0,96):"项目索引暂时不可用，请检查原目录或重建索引"});
  });
});
