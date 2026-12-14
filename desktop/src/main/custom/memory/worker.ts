import { fileURLToPath } from "node:url";
import type { Encode } from "./encoder";
import { modelHome } from "./model-files";
import { EmbeddingQueue } from "./embedding-queue";
import { retrieve } from "./retrieval";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { ProjectIndex, clearIndex } from "./project-index";
import { databaseHome } from "./catalog";
import { allowed, projectRoot, type Safety, type Scope } from "./paths";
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
  private listener?:FSWatcher;
  private timer?:NodeJS.Timeout;
  private refresh:NodeJS.Timeout;
  private stopped=false;
  private lastPing=0;
  private ping?:NodeJS.Timeout;
  constructor(readonly scope:Scope,safety:Safety) {
    const root=projectRoot(scope.root,safety);
    if(root.identity!==scope.identity || !scope.enabled) throw new Error("目录身份已改变");
    this.index=new ProjectIndex(scope,databaseHome(safety.userData),undefined,()=>{
      const now=Date.now();
      if(now-this.lastPing>=200) {this.lastPing=now; reply({changed:scope.id});}
      else if(!this.ping)this.ping=setTimeout(()=>{this.ping=undefined;reply({changed:scope.id});},200);
    },scope.semantic?encoding(safety):undefined);
    const schedule=(rel?:string)=>{
      if(this.stopped) return;
      try { this.index.invalidate(rel); } catch { this.index.invalidate(); }
      if(!this.timer) reply({changed:scope.id});
      clearTimeout(this.timer);
      this.timer=setTimeout(()=>this.scan(),200);
    };
    try {
      this.listener=watch(scope.root,{recursive:true},(_event,f)=>{
        const rel=f ? f.split(path.sep).join("/") : undefined;
        if(!rel || allowed(scope,rel)) schedule(rel);
      });
      this.listener.on("error",()=>{this.listener?.close();this.listener=undefined;schedule();});
    } catch { /* portable fallback below */ }
    this.refresh=setInterval(()=>{if (!this.index.coverage().scanning) this.scan();},this.listener?120_000:15_000);
    this.scan();
  }
  scan(retry=false) {
    clearTimeout(this.timer);
    this.timer=undefined;
    void this.index.scan(retry).catch(()=>{}).finally(()=>{ if(!this.stopped) reply({changed:this.scope.id}); });
  }
  close() {
    this.stopped=true;
    this.listener?.close();
    clearTimeout(this.timer);
    clearInterval(this.refresh);
    clearTimeout(this.ping);
    this.index.close();
  }
}
const active=new Map<string,Active>();
async function dispatch(m:Request) {
  const existing=active.get(m.project);
  if(m.method==="stop") {
    existing?.close();
    active.delete(m.project);
    if(encoder && ![...active.values()].some(a=>a.scope.semantic)){encoder.stop();encoder=undefined;}
    if (m.data.action!=="close") clearIndex(m.data.home,m.project);
    return;
  }
  if(m.method==="start") {
    if(existing?.scope.epoch===m.epoch) return;
    existing?.close();
    active.delete(m.project);
    active.set(m.project,new Active(m.data.scope,m.data.safety));
    return;
  }
  if(!existing || existing.scope.epoch!==m.epoch) throw new Error("项目已暂停或权限已改变");
  const db=existing.index;
  switch(m.method) {
    case "refresh":return existing.scan(m.data.retry);
    case "list":return db.list(m.data.offset,m.data.limit,m.data.folder,m.data.readable);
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
