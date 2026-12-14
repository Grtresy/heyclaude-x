import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { ProjectIndex, clearIndex, isolateBrokenIndex } from "./project-index";
import { databaseHome } from "./catalog";
import { projectRoot, type Safety, type Scope } from "./paths";
import type { Request, Response } from "./rpc";

const reply=(response:Response)=>process.parentPort.postMessage(response);
class Active {
  readonly index:ProjectIndex;
  private listener?:FSWatcher;
  private timer?:NodeJS.Timeout;
  private refresh:NodeJS.Timeout;
  private stopped=false;
  private lastPing=0;
  constructor(readonly scope:Scope,safety:Safety) {
    const root=projectRoot(scope.root,safety);
    if(root.identity!==scope.identity || !scope.enabled) throw new Error("目录身份已改变");
    this.index=new ProjectIndex(scope,databaseHome(safety.userData),undefined,()=>{
      const now=Date.now();
      if(now-this.lastPing>=200) {this.lastPing=now; reply({changed:scope.id});}
    });
    const schedule=(rel?:string)=>{
      if(this.stopped) return;
      try { this.index.invalidate(rel); } catch { this.index.invalidate(); }
      reply({changed:scope.id});
      clearTimeout(this.timer);
      this.timer=setTimeout(()=>this.scan(),200);
    };
    try {
      this.listener=watch(scope.root,{recursive:true},(_event,f)=>{
        const rel=f ? f.split(path.sep).join("/") : undefined;
        schedule(rel);
      });
      this.listener.on("error",()=>{this.listener?.close();this.listener=undefined;schedule();});
    } catch { /* portable fallback below */ }
    this.refresh=setInterval(()=>{if (!this.index.coverage().scanning) this.scan();},this.listener?120_000:15_000);
    this.scan();
  }
  scan(retry=false) {
    clearTimeout(this.timer);
    void this.index.scan(retry).catch(()=>{}).finally(()=>{ if(!this.stopped) reply({changed:this.scope.id}); });
  }
  close() {
    this.stopped=true;
    this.listener?.close();
    clearTimeout(this.timer);
    clearInterval(this.refresh);
    this.index.close();
  }
}
const active=new Map<string,Active>();
async function dispatch(m:Request) {
  const existing=active.get(m.project);
  if(m.method==="stop") {
    existing?.close();
    active.delete(m.project);
    if (m.data.action==="purge") clearIndex(m.data.home,m.project);
    if (m.data.action==="rebuild") isolateBrokenIndex(m.data.home,m.project);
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
    case "list":return db.list(m.data.offset,m.data.limit);
    case "search":return db.lookup(m.data.q,m.data.limit);
    case "read":return db.read(m.data.id,m.data.version,m.data.start,m.data.limit);
    case "validate":return db.validate(m.data.refs);
  }
}
process.parentPort.on("message",({data}: {data:Request})=>{
  void dispatch(data).then(value=>reply({key:data.key,value}),error=>{
    const reason=String(error?.message??"");
    reply({key:data.key,failure:/^(来源已改变|项目正在核对|本机索引损坏|无法核验项目|超出请求范围|查询限|项目已暂停|目录身份)/.test(reason)
      ?reason.slice(0,96):"项目索引暂时不可用，请检查原目录或重建索引"});
  });
});
