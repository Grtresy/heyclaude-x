import { lstatSync } from "node:fs";
import { installed, modelHome, removeModel } from "./model-files";
import { randomUUID } from "node:crypto";
import type { UtilityProcess } from "electron";
import type { AccessLevel, Citation, Coverage, Format } from "../../../shared/projects";
import { ProjectCatalog, type Authorization } from "./catalog";
import { type Safety, type Scope, type Folder } from "./paths";
import type { Method, Operations, Request, Response } from "./rpc";

export type ProjectChange={semantic?:boolean;enabled?:boolean;formats?:Format[];exclude?:string;include?:string};
type Pending={project:string;done:(value:unknown)=>void;fail:(e:Error)=>void;timer:NodeJS.Timeout};
const unavailable=()=>new Error("本机资料暂不可用，请刷新项目或重新打开应用");
const noDocuments=():Coverage=>({unindexed:true,total:0,complete:0,partial:0,skipped:0,failed:0,
  pending:0,ignored:0,clipped:false,scanning:false});
export class Projects {
  readonly catalog:ProjectCatalog;
  private next=1;
  private worker?:UtilityProcess;
  private retiring?:UtilityProcess;
  private requests=new Map<number,Pending>();
  private starting=new Map<string,{epoch:string;ready:Promise<void>}>();
  // A timed-out start may still create a watcher. Keep the sent epoch until the worker stops it.
  private watching=new Map<string,string>();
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
  constructor(private fork:(env:NodeJS.ProcessEnv)=>UtilityProcess,private safety:Safety,endpoint:(owner:string)=>string,private notify:(id:string)=>void) {
    this.catalog=new ProjectCatalog(safety,endpoint,undefined,()=>{
      // A broken registry is global. No other project in this process may continue its previous watch.
      this.stop();
      this.changed("");
    });
  }
  private changed(id:string) {
    try { this.notify(id); } catch { /* Window teardown cannot cancel a revocation or stop. */ }
  }
  pick(dir:string) {
    const chosen=this.catalog.inspect(dir);
    this.selections.clear();
    const ticket=randomUUID();
    this.selections.set(ticket,{...chosen,expires:Date.now()+300_000});
    return {root:chosen.root,ticket};
  }
  async add(ticket:string,name:string,formats?:Format[]) {
    const selection=this.selections.get(ticket);
    this.selections.delete(ticket);
    if(!selection || selection.expires<Date.now()) throw new Error("请重新选择项目目录");
    const p=this.catalog.add(selection.root,selection.identity,name,formats);
    this.changed(p.id);
    if(p.formats.length)await this.ensure(p);
    return p.id;
  }
  private process() {
    if(this.closed||this.retiring) throw unavailable();
    if(this.worker) return this.worker;
    const env:NodeJS.ProcessEnv={ORT_DISABLE_TELEMETRY:"1"};
    for(const key of ["HOME","USERPROFILE","SystemRoot","TMP","TEMP","TMPDIR","LANG","APPDATA","LOCALAPPDATA"])
      if(process.env[key]) env[key]=process.env[key];
    const proc=this.fork(env);
    this.worker=proc;
    proc.on("message",(response:Response)=>{
      if(proc!==this.worker || this.retiring || this.closed) return;
      if("changed" in response){ this.changed(response.changed); return; }
      if("deactivated" in response){
        const id=response.deactivated;
        if(!response.epoch||this.watching.get(id)!==response.epoch||this.changing.has(id))return;
        this.watching.delete(id);
        this.starting.delete(id);
        this.cancel(id);
        this.catalog.revoke(id);
        this.changed(id);
        return;
      }
      const pending=this.requests.get(response.key);
      if(!pending) return;
      this.requests.delete(response.key);
      clearTimeout(pending.timer);
      if(response.failure) pending.fail(new Error(response.failure));
      else pending.done(response.value);
    });
    proc.on("exit",()=>{
      if(this.worker!==proc) return;
      const restart=this.retiring===proc;
      this.retiring=undefined;
      this.worker=undefined;
      this.watching.clear();
      this.starting.clear();
      this.cancel();
      this.catalog.revokeIndexed();
      if(!this.closed) this.changed("");
      if(restart && !this.closed) queueMicrotask(()=>this.startAll());
    });
    // Never log the diagnostic report. It may contain private paths or process state.
    proc.on("error",()=>{ if(this.worker===proc) this.terminate(proc); });
    return proc;
  }
  /** Without an acknowledged stop the old watcher could still read a revoked directory. */
  private retire(proc:UtilityProcess) {
    if(this.closed || this.retiring || this.worker!==proc)return;
    this.retiring=proc;
    this.watching.clear();
    this.starting.clear();
    this.cancel();
    this.catalog.revokeIndexed();
    this.changed("");
    this.terminate(proc);
  }
  private terminating = new WeakSet<UtilityProcess>();
  private terminate(proc:UtilityProcess) {
    // A very early fork may not have a PID yet. Only this exact utility process may be retried.
    if (this.terminating.has(proc)) return;
    this.terminating.add(proc);
    let timer:NodeJS.Timeout|undefined, delay=500;
    const kill=()=>{
      clearTimeout(timer);
      if (this.worker!==proc) return;
      try { if (proc.kill()) { proc.off("spawn",kill); return; } } catch { /* retry below */ }
      timer=setTimeout(kill,delay).unref();
      delay=Math.min(5000,delay*2);
    };
    proc.once("spawn",kill);
    proc.once("exit",()=>{clearTimeout(timer);proc.off("spawn",kill);});
    kill();
  }
  private cancel(project?:string) {
    for(const [id,req] of this.requests) if(!project || req.project===project) {
      clearTimeout(req.timer); req.fail(unavailable()); this.requests.delete(id);
    }
  }
  private call<K extends Method>(scope:Scope,method:K,data:Operations[K][0],timeout=10_000):Promise<Operations[K][1]> {
    if(method!=="stop" && this.requests.size>=128) return Promise.reject(unavailable());
    const key=this.next++;
    return new Promise((resolve,reject)=>{
      const worker=this.process();
      const timer=setTimeout(()=>{ this.requests.delete(key); reject(unavailable()); },timeout);
      this.requests.set(key,{project:scope.id,done:value=>resolve(value as Operations[K][1]),fail:reject,timer});
      try {
        if(method==="start")this.watching.set(scope.id,scope.epoch);
        worker.postMessage({key,project:scope.id,epoch:scope.epoch,method,data} as Request);
      }
      catch { clearTimeout(timer); this.requests.delete(key); reject(unavailable()); }
    });
  }
  private ensure(scope:Scope) {
    if(!scope.formats.length)throw new Error("此项目不使用文档索引");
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
    if(this.closed||this.retiring)return;
    for(const p of this.catalog.all) if(p.enabled && p.formats.length && !this.changing.has(p.id)) {
      try { void (wake?this.refresh(p.id):this.ensure(this.catalog.get(p.id))).catch(()=>this.changed(p.id)); }
      catch { this.changed(p.id); }
    }
  }
  async configure(id:string,patch:ProjectChange|"remove"|"rebuild",beforeRemoval?:()=>void) {
    if(this.changing.has(id)) throw unavailable();
    const scope=this.catalog.get(id,true);
    if(!scope.formats.length) {
      if(patch!=="remove")throw new Error("此项目不使用文档索引");
      beforeRemoval?.();
      this.catalog.remove(id);
      this.changed(id);
      return;
    }
    if(typeof patch==="object" && patch.semantic===true) {
      if(this.removing || !await installed(this.safety.userData))throw new Error("请先导入校验通过的模型");
      if(this.removing || this.changing.has(id) || scope.epoch!==this.catalog.get(id,true).epoch)throw unavailable();
    }
    this.changing.add(id);
    this.cancel(id);
    this.watching.delete(id);
    this.starting.delete(id);
    try {
      // Keep a paused entry until the worker confirms disk cleanup. A crash leaves a retry path.
      const next=patch==="remove" || patch==="rebuild" ? {} : patch;
      const resume=patch!=="remove" && (next.enabled??scope.enabled);
      this.catalog.configure(id,{...next,enabled:false});
      this.changed(id);
      const proc=this.process();
      try {await this.call(scope,"stop",{home:this.catalog.home,action:"purge"});}
      catch {
        this.retire(proc);
        throw new Error("项目登记已暂停，尚未确认后台读取已停止或索引已清理。请退出应用后重试。");
      }
      if(patch==="remove") {beforeRemoval?.();this.catalog.remove(id);}
      else if(resume) this.catalog.configure(id,{enabled:true});
    } catch(error) {
      // Registry write failures stop the whole service via onBlocked.
      this.catalog.revoke(id);
      throw error;
    } finally {
      this.changing.delete(id);
      this.changed(id);
    }
    if(patch!=="remove" && this.catalog.get(id,true).enabled) await this.ensure(this.catalog.get(id));
  }
  allow(id:string,owner:string,level:AccessLevel,folder?:Folder,persistent=false) {
    if(level!=="local" && (this.closed||this.changing.has(id)||this.retiring&&this.catalog.get(id).formats.length))throw unavailable();
    this.catalog.allow(id,owner,level,folder,persistent);
    this.changed(id);
  }
  /** Desktop-only local search. Outbound requests must go through a separate checked grant. */
  refresh(id:string) {return this.request(id,"refresh",{retry:true});}
  async list(id:string,offset?:number,limit?:number,folder?:string,readable?:string):Promise<Operations["list"][1]> {
    const p=this.catalog.get(id);
    if(!p.formats.length)return {stamp:p.epoch,sources:[],total:0,coverage:noDocuments()};
    return this.request(id,"list",{offset,limit,folder,readable});
  }
  setRanking(id:string,enabled:boolean) {
    if(this.changing.has(id))throw unavailable();
    this.catalog.setRanking(id,enabled);
    this.changed(id);
  }
  async outline(id:string,folder?:string):Promise<Operations["outline"][1]> {
    if(!this.catalog.get(id).formats.length)return {matches:[],method:"unindexed",coverage:noDocuments()};
    return this.request(id,"outline",{folder});
  }
  async search(id:string,q:string,limit?:number,folder?:string):Promise<Operations["search"][1]> {
    const {rerank,formats}=this.catalog.get(id);
    if(!formats.length)return {matches:[],method:"unindexed",coverage:noDocuments()};
    const result=await this.request(id,"search",{q,limit,folder,rerank});
    if(!!this.catalog.get(id).rerank!==!!rerank)throw unavailable();
    return result;
  }
  read(id:string,c:Citation,limit?:number,folder?:string) {return this.request(id,"read",{id:c.id,version:c.version,start:c.part,limit,folder});}
  async validate(id:string,refs:Pick<Citation,"id"|"version">[],folder?:string) {
    if(!refs.length&&!this.catalog.get(id).formats.length)return;
    return this.request(id,"validate",{refs,folder});
  }
  authorize(a:Authorization) {if(!this.catalog.valid(a)) throw unavailable();}
  stop() {
    this.closed=true;
    this.watching.clear();
    this.starting.clear();
    this.cancel();
    this.selections.clear();
    this.catalog.revoke();
    if(this.worker)this.terminate(this.worker);
  }
}
