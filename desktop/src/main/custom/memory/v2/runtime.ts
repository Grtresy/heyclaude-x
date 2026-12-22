import { projectSurface } from "../../../../shared/memory-v2";
import type { SavedSession } from "../../../../shared/types";
import type { MemoryPolicy, MemoryView } from "../../../../shared/memory-v2";
import type { Authorization } from "../catalog";
import type { Access, MemoryModel } from "./contracts";
import { sha } from "../paths";
import { spaceKey,partition } from "./contracts";
import { Controls } from "./controls";
import { queueExtraction } from "./extract";
import { queueOrganization, organizer } from "./organize";
import { Pipeline } from "./pipeline";
import { retryLimit } from "./queue";
import { Recall } from "./recall";
import type { Sources } from "./sources";
import { obsolete } from "./sqlite";

export interface RuntimeHost {
  eligible:(auth:Authorization)=>boolean;
  /** Manual work may run on battery, but never while the foreground is busy. */
  available:(manual:boolean)=>boolean;
  model:(a:Access)=>MemoryModel|undefined;
  changed:(project:string)=>void;
  progress?:(a:Access,revision:number,status:MemoryView["status"])=>void;
}

type Schedule={
  a:Access; manual:boolean; scanAt:number; reason?:string;
  scanPending?:boolean; scanFailed?:boolean; manualWaitUntil?:number; finishBatch?:boolean;
};

/** The only scheduler for V2. No authentication, tunnel creation or model discovery happens here.
 * In particular opening a project, history record or empty Chat cannot enroll an old conversation. */
export class MemoryRuntime {
  readonly controls:Controls;
  private schedules=new Map<string,Schedule>();
  private running?:{entry:Schedule;stop:AbortController};
  private timer?:NodeJS.Timeout;
  private wakeup?:NodeJS.Timeout;
  private closed=false;
  constructor(readonly sources:Sources,private host:RuntimeHost) {
    this.controls=new Controls(sources);
  }
  get working(){return !!this.running;}
  get graph(){return this.sources.graph;}
  get queue(){return this.sources.queue;}
  get db(){return this.sources.db;}
  current=(auth:Authorization)=>!this.closed&&this.host.eligible(auth)&&this.sources.readers.files.catalog.valid(auth);
  access(auth:Authorization){return this.queue.access(auth,()=>this.current(auth));}
  restore(owner:string){
    for(const {auth,policy} of this.sources.readers.files.catalog.restore(owner)){
      const saved=this.queue.settings(spaceKey(partition(auth)));
      if(policy&&policy===sha(JSON.stringify(saved.policy))&&!saved.policy.share&&this.current(auth))
        this.bind(auth,saved.policy,saved.revision,true);
    }
  }
  bind(auth:Authorization,policy:MemoryPolicy,expected:number,restoring=false){
    if(!this.current(auth))throw obsolete();
    const a=this.queue.configure(auth,policy,expected,()=>this.current(auth));
    if(auth.persistent&&!restoring)this.sources.readers.files.catalog.rememberPolicy(auth,sha(JSON.stringify(a.policy)));
    // A rejected edit never took effect. It must not spend a call by stopping valid work.
    this.interrupt(auth.projectId,auth.owner);
    this.schedules.set(a.key,{a,manual:false,scanAt:this.queue.now()+5_000});
    this.host.changed(auth.projectId);
    return a;
  }
  recall(auth:Authorization,personal:boolean){
    const a=this.access(auth);
    const read=()=>this.db.all<{body:string}>("SELECT body FROM preferences ORDER BY at DESC,id LIMIT 6").map(p=>p.body);
    const preferences=personal&&!auth.folder&&a?.policy.read&&a.policy.share?read():undefined;
    return new Recall(this.sources,auth,()=>this.current(auth)&&
      (!preferences||JSON.stringify(read())===JSON.stringify(preferences)),preferences);
  }
  reason(a:Access){
    const entry=this.schedules.get(a.key);
    return entry?.reason??(entry?.scanFailed?"source":undefined);
  }
  saved(saved:SavedSession){
    const {meta:m}=saved;
    if(!m.projectId||!m.connectionId||!projectSurface(m.surface)||m.memoryOff||m.taskId||m.forkedFrom||m.startedBy)return;
    const auth=this.sources.readers.files.catalog.access(m.projectId,m.connectionId);
    if(!auth||auth.folder)return;
    const a=this.access(auth);
    if(!a?.policy.contribute||!this.queue.valid(a,"contribute"))return;
    const revision=this.queue.scope(a.key)!.revision;
    this.sources.saved(a,saved);
    if(this.queue.scope(a.key)!.revision!==revision){
      this.interrupt(auth.projectId,auth.owner);
      this.host.changed(auth.projectId);
      this.wake();
    }
  }
  removeConversation(owner:string,key:string){
    this.interrupt(undefined,owner);
    this.graph.removeConversation(owner,key);
  }
  filesChanged(project:string){
    for(const entry of this.schedules.values())if(entry.a.auth.projectId===project)
      entry.scanAt=this.queue.now()+5_000;
  }
  interrupt(project?:string,owner?:string){
    const active=this.running;
    if(active&&(!project||project===active.entry.a.auth.projectId)&&(!owner||owner===active.entry.a.auth.owner))
      active.stop.abort();
  }
  revoke(project?:string,owner?:string,remove=false) {
    this.interrupt(project,owner);
    for(const [k,{a}] of this.schedules)if((!project||project===a.auth.projectId)&&(!owner||owner===a.auth.owner))
      this.schedules.delete(k);
    this.queue.revoke(project,owner,remove);
  }
  start(period=15_000){
    if(!this.closed&&!this.timer){
      this.timer=setInterval(()=>this.wake(),period);
      this.timer.unref();
    }
  }
  wake(){
    if(this.closed||!this.timer||this.wakeup)return;
    this.wakeup=setTimeout(()=>{
      this.wakeup=undefined;
      void this.cycle().catch(()=>{ /* the next check revalidates the installation */ });
    },300);
    this.wakeup.unref();
  }
  request(a:Access,expected:number){
    this.queue.require(a,"background",expected);
    const entry=this.schedules.get(a.key);
    if(!entry||entry.a.generation!==a.generation)throw obsolete();
    this.queue.retry(a); // skips any current lease
    entry.manual=true;entry.finishBatch=false;entry.reason=undefined;entry.scanAt=this.queue.now();
    entry.manualWaitUntil=entry.scanAt+120_000;
    this.wake();
  }
  private async step(entry:Schedule,stop:AbortController){
    const {a}=entry;
    const ok=()=>!stop.signal.aborted&&this.host.available(entry.manual)&&this.queue.valid(a,"background");
    if(!ok())return "idle";
    const now=this.queue.now();
    if(!a.auth.conversationOnly&&!a.auth.persistent&&entry.scanAt<=now){
      const scheduled=entry.scanAt;
      try{
        const result=await this.sources.reconcile(a,stop.signal);
        if(!ok())return "cancelled";
        entry.scanPending=!result;
        if(result)entry.scanFailed=false;
        // Preserve another file-change notification that arrived during the scan.
        if(entry.scanAt===scheduled)entry.scanAt=this.queue.now()+(result?300_000:5000);
        if(result&&(result.added||result.lost))this.host.changed(a.auth.projectId);
      }catch{
        if(!ok())return "cancelled";
        // File discovery can fail independently of a conversation. Each queued source
        // is still reopened and checked before it can be sent or used in a revision.
        entry.scanAt=this.queue.now()+30_000;
        entry.scanFailed=true;entry.scanPending=true;
      }
    }
    // A manual request can arrive while reconcile is awaiting the file worker.
    const manual=entry.manual;
    const waiting=manual&&!!entry.scanPending&&this.queue.now()<(entry.manualWaitUntil??0);
    queueExtraction(this.graph,a,manual);
    // A manifest or queue write can cross a clock tick. Evaluate eligibility after enqueue.
    const ready=(kind?:string)=>{
      const time=this.queue.now();
      // Distinguish the last ready extraction from a burst, without counting the entire backlog.
      return this.db.all(`SELECT 1 FROM jobs WHERE k=? AND generation=? AND attempt<? AND due<=?
        AND (until IS NULL OR until<=?) AND (? IS NULL OR kind=?) LIMIT 2`,
        a.key,a.generation,retryLimit,time,time,kind??null,kind??null).length;
    };
    const extractions=ready("extract");
    // A failed manual extraction clears the battery override. Publish a ready
    // revision before taking that risk if normal background work cannot resume.
    const canWait=!manual||!extractions||this.host.available(false);
    const runnable=canWait?extractions:1;
    // An invalid model response ends the manual power override. Once the
    // remaining ready extractions drain on normal power, flush their short
    // tail once. Do not revive the rejected job or expedite new inputs.
    const finish=!runnable&&entry.finishBatch===true;
    queueOrganization(this.graph,a,manual||finish,runnable,canWait);
    if(finish)entry.finishBatch=false;
    const status=this.queue.status(a.key);
    if(!status.pending){
      entry.manual=waiting;entry.reason=undefined;
      return "idle";
    }
    if(status.reason==="budget"||status.reason==="quota"){entry.manual=false;return "idle";}
    if(!ready()){
      entry.manual=waiting;
      return "idle";
    }
    const model=this.host.model(a);
    if(!model){
      entry.reason="offline";
      if(this.queue.now()>=(entry.manualWaitUntil??0))entry.manual=false;
      return "idle";
    }
    if(!ok())return "cancelled";
    entry.reason=undefined;
    const progress=()=>{
      // A detached window cannot interfere with the lease or the budget reservation.
      try {
        if(this.host.progress&&ok())this.host.progress(a,this.queue.scope(a.key)!.revision,this.queue.status(a.key));
      }catch{ /* the final revision is also announced after completion */ }
    };
    const work=new Pipeline(this.sources,(input,options)=>{
      progress();
      return model(input,{...options,valid:()=>ok()&&options.valid(),
        onSend:()=>{if(!ok())throw obsolete();options.onSend();progress();}});
    },organizer(this.graph));
    const outcome=await work.one(a,stop.signal);
    if(manual&&outcome==="invalid")entry.finishBatch=true;
    if(outcome!=="completed"&&outcome!=="obsolete"&&outcome!=="cancelled")entry.manual=false;
    return outcome;
  }
  async cycle(){
    if(this.closed||this.running)return "idle";
    const entries=[...this.schedules.values()].sort((a,b)=>Number(b.manual)-Number(a.manual));
    for(const entry of entries){
      const {a}=entry;
      // An earlier project's async scan may already have replaced this grant.
      if(this.schedules.get(a.key)!==entry)continue;
      if(!this.queue.valid(a)){
        this.schedules.delete(a.key);continue;
      }
      if(!this.queue.valid(a,"background")||!this.host.available(entry.manual))continue;
      const stop=new AbortController();
      this.running={entry,stop};
      const reason=this.reason(a);
      try {
        const outcome=await this.step(entry,stop);
        if(this.closed)return "cancelled";
        if(outcome!=="idle"||this.reason(a)!==reason)this.host.changed(a.auth.projectId);
        if(outcome!=="idle"){
          if(this.schedules.get(a.key)===entry){
            this.schedules.delete(a.key);this.schedules.set(a.key,entry);
          }
          if(outcome==="completed"||outcome==="obsolete")this.wake();
          return outcome;
        }
      }catch{
        if(stop.signal.aborted||this.closed)return "cancelled";
        entry.reason="source";
        if(reason!==entry.reason)this.host.changed(a.auth.projectId);
      }finally{this.running=undefined;}
      if(this.closed)return "cancelled";
    }
    return "idle";
  }
  close(){
    this.closed=true;
    this.interrupt();
    this.schedules.clear();
    clearInterval(this.timer);clearTimeout(this.wakeup);
    this.db.close();
  }
}
