import { lstatSync } from "node:fs";
import { installed, modelHome, removeModel } from "./model-files";
import { randomUUID } from "node:crypto";
import { utilityProcess, type UtilityProcess } from "electron";
import type { AccessLevel, Citation, Format } from "../../../shared/projects";
import { ProjectCatalog, type Authorization } from "./catalog";
import { type Safety, type Scope, type Folder } from "./paths";
import type { Method, Operations, Request, Response } from "./rpc";

export type ProjectChange={semantic?:boolean;enabled?:boolean;formats?:Format[];exclude?:string;include?:string};
type Pending={project:string;done:(value:unknown)=>void;fail:(e:Error)=>void;timer:NodeJS.Timeout};
const unavailable=()=>new Error("本机资料暂不可用，请刷新项目或重新打开应用");
export class Projects {
  readonly catalog:ProjectCatalog;
  private next=1;
  private worker?:UtilityProcess;
  private requests=new Map<number,Pending>();
  private starting=new Map<string,{epoch:string;ready:Promise<void>}>();
  private closed=false;
  private removing=false;
  async modelInfo(){
    const present=!!lstatSync(modelHome(this.safety.userData),{throwIfNoEntry:false});
    return {present,installed:await installed(this.safety.userData)};
  }
  async removeModel(){
    if(this.removing || this.changing.size)throw unavailable();
    this.removing=true;
    try {
      for(const p of this.catalog.all) if(p.semantic) await this.configure(p.id,{semantic:false});
      await removeModel(this.safety.userData);
      this.changed("");
    } finally {this.removing=false;}
  }
  private changing=new Set<string>();
  private selections=new Map<string,{root:string;identity:string;expires:number}>();
  constructor(private script:string,private safety:Safety,endpoint:(owner:string)=>string,private changed:(id:string)=>void) {
    this.catalog=new ProjectCatalog(safety,endpoint,undefined,()=>{
      // A broken registry is global. No other project in this process may continue its previous watch.
      this.stop();
      this.changed("");
    });
  }
  pick(dir:string) {
    const chosen=this.catalog.inspect(dir);
    this.selections.clear();
    const ticket=randomUUID();
    this.selections.set(ticket,{...chosen,expires:Date.now()+300_000});
    return {root:chosen.root,ticket};
  }
  async add(ticket:string,name:string,formats:Format[]) {
    const selection=this.selections.get(ticket);
    this.selections.delete(ticket);
    if(!selection || selection.expires<Date.now()) throw new Error("请重新选择项目目录");
    const p=this.catalog.add(selection.root,selection.identity,name,formats);
    this.changed(p.id);
    await this.ensure(p);
    return p.id;
  }
  private process() {
    if(this.closed) throw unavailable();
    if(this.worker) return this.worker;
    const env:NodeJS.ProcessEnv={ORT_DISABLE_TELEMETRY:"1"};
    for(const key of ["HOME","USERPROFILE","SystemRoot","TMP","TEMP","TMPDIR","LANG","APPDATA","LOCALAPPDATA"])
      if(process.env[key]) env[key]=process.env[key];
    const proc=utilityProcess.fork(this.script,[],{env,stdio:"ignore",serviceName:"本机项目索引"});
    this.worker=proc;
    proc.on("message",(response:Response)=>{
      if(proc!==this.worker) return;
      if("changed" in response){ this.changed(response.changed); return; }
      const pending=this.requests.get(response.key);
      if(!pending) return;
      this.requests.delete(response.key);
      clearTimeout(pending.timer);
      if(response.failure) pending.fail(new Error(response.failure));
      else pending.done(response.value);
    });
    proc.on("exit",()=>{
      if(this.worker!==proc) return;
      this.worker=undefined;
      this.starting.clear();
      this.cancel();
      this.catalog.revoke();
      if(!this.closed) this.changed("");
    });
    // Never log the diagnostic report. It may contain private paths or process state.
    proc.on("error",()=>{ if(this.worker===proc) proc.kill(); });
    return proc;
  }
  private cancel(project?:string) {
    for(const [id,req] of this.requests) if(!project || req.project===project) {
      clearTimeout(req.timer); req.fail(unavailable()); this.requests.delete(id);
    }
  }
  private call<K extends Method>(scope:Scope,method:K,data:Operations[K][0],timeout=10_000):Promise<Operations[K][1]> {
    if(this.requests.size>=128) return Promise.reject(unavailable());
    const key=this.next++;
    return new Promise((resolve,reject)=>{
      const worker=this.process();
      const timer=setTimeout(()=>{ this.requests.delete(key); reject(unavailable()); },timeout);
      this.requests.set(key,{project:scope.id,done:value=>resolve(value as Operations[K][1]),fail:reject,timer});
      try { worker.postMessage({key,project:scope.id,epoch:scope.epoch,method,data} as Request); }
      catch { clearTimeout(timer); this.requests.delete(key); reject(unavailable()); }
    });
  }
  private ensure(scope:Scope) {
    const current=this.starting.get(scope.id);
    if(current?.epoch===scope.epoch) return current.ready;
    const ready=this.call(scope,"start",{scope,safety:this.safety});
    this.starting.set(scope.id,{ready,epoch:scope.epoch});
    void ready.catch(()=>{if(this.starting.get(scope.id)?.ready===ready) this.starting.delete(scope.id);});
    return ready;
  }
  private async request<K extends Exclude<Method,"start"|"stop">>(id:string,method:K,data:Operations[K][0]) {
    if(this.changing.has(id)) throw unavailable();
    const scope=this.catalog.get(id);
    await this.ensure(scope);
    if(scope.epoch!==this.catalog.get(id).epoch) throw unavailable();
    const answer=await this.call(scope,method,data);
    if(scope.epoch!==this.catalog.get(id).epoch) throw unavailable();
    return answer;
  }
  startAll(wake=false) {
    for(const p of this.catalog.all) if(p.enabled && !this.changing.has(p.id)) {
      try { void (wake?this.refresh(p.id):this.ensure(this.catalog.get(p.id))).catch(()=>this.changed(p.id)); }
      catch { this.changed(p.id); }
    }
  }
  async configure(id:string,patch:ProjectChange|"remove"|"rebuild",beforeRemoval?:()=>void) {
    if(this.changing.has(id)) throw unavailable();
    const scope=this.catalog.get(id,true);
    if(typeof patch==="object" && patch.semantic===true) {
      if(this.removing || !await installed(this.safety.userData))throw new Error("请先导入校验通过的模型");
      if(this.removing || this.changing.has(id) || scope.epoch!==this.catalog.get(id,true).epoch)throw unavailable();
    }
    this.changing.add(id);
    this.cancel(id);
    this.starting.delete(id);
    try {
      // Keep a paused entry until the worker confirms disk cleanup. A crash leaves a retry path.
      const next=patch==="remove" || patch==="rebuild" ? {} : patch;
      const resume=patch!=="remove" && (next.enabled??scope.enabled);
      this.catalog.configure(id,{...next,enabled:false});
      this.changed(id);
      await this.call(scope,"stop",{home:this.catalog.home,action:"purge"});
      if(patch==="remove") {beforeRemoval?.();this.catalog.remove(id);}
      else if(resume) this.catalog.configure(id,{enabled:true});
    } catch(error) {
      // Even if committing a revocation fails, stop reading the old scope.
      this.catalog.revoke(id);
      void this.call(scope,"stop",{home:this.catalog.home,action:"close"}).catch(()=>{});
      throw error;
    } finally {
      this.changing.delete(id);
      this.changed(id);
    }
    if(patch!=="remove" && this.catalog.get(id,true).enabled) await this.ensure(this.catalog.get(id));
  }
  allow(id:string,owner:string,level:AccessLevel,folder?:Folder) {
    this.catalog.allow(id,owner,level,folder);
    this.changed(id);
  }
  /** Desktop-only local search. Outbound requests must go through a separate checked grant. */
  refresh(id:string) {return this.request(id,"refresh",{retry:true});}
  list(id:string,offset?:number,limit?:number,folder?:string,readable?:string) {return this.request(id,"list",{offset,limit,folder,readable});}
  setRanking(id:string,enabled:boolean) {
    if(this.changing.has(id))throw unavailable();
    this.catalog.setRanking(id,enabled);
    this.changed(id);
  }
  async search(id:string,q:string,limit?:number,folder?:string) {
    const {rerank}=this.catalog.get(id);
    const result=await this.request(id,"search",{q,limit,folder,rerank});
    if(!!this.catalog.get(id).rerank!==!!rerank)throw unavailable();
    return result;
  }
  read(id:string,c:Citation,limit?:number,folder?:string) {return this.request(id,"read",{id:c.id,version:c.version,start:c.part,limit,folder});}
  validate(id:string,refs:Pick<Citation,"id"|"version">[],folder?:string) {return this.request(id,"validate",{refs,folder});}
  authorize(a:Authorization) {if(!this.catalog.valid(a)) throw unavailable();}
  stop() {
    this.closed=true;
    this.cancel();
    this.selections.clear();
    this.catalog.revoke();
    this.worker?.kill();
  }
}
