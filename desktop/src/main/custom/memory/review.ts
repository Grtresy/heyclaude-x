import {randomUUID} from "node:crypto";
import {setImmediate as yieldToInput} from "node:timers/promises";
import type {Candidate,ReviewAction,ReviewState,ReviewView} from "../../../shared/knowledge";
import type {HistoryScope,PrivateHistory} from "./history";
import {plain,type Knowledge} from "./knowledge";
import {normalize} from "./lexical";
import {sha} from "./paths";
import {suggestionSteps} from "./suggestions";

type Context={
  book:Knowledge;
  bank:PrivateHistory;
  scope:HistoryScope&{project:string};
  epoch:string;
  grant?:string;
  busy:(key:string)=>boolean;
};
type Services={
  context:(project:string)=>Context;
  idle:()=>boolean;
  changed?:(project:string)=>void;
  now?:()=>number;
  pause?:()=>Promise<void>;
};
type Pending={item:Candidate;tag:string};
type Batch={
  scope:string;state:ReviewState;idle:boolean;
  rows:Pending[];processed:number;skipped:number;
  stop:AbortController;
  current?:()=>boolean;
};
const inactive=()=>new Error("整理范围已发生变化，请重新核对项目和历史。");
const budget=()=>new Error("本次整理超过预算");
const empty=(scope:string,state:ReviewState,idle=false):Batch=>({
  scope,state,idle,rows:[],processed:0,skipped:0,stop:new AbortController(),
});
const MAX_USERS=1200,MAX_MS=3000;
const normalizeKey=(text:string)=>normalize(text.trim()).replace(/\s+/g," ");
const fingerprint=(c:Context)=>sha(JSON.stringify([c.scope.owner,c.scope.identity,c.scope.project,
  c.epoch,c.grant,c.bank.readRevision(c.scope.project)]));
const reviewKey=(c:Context,text:string)=>sha(JSON.stringify(["review",c.scope.owner,c.scope.identity,c.scope.project,normalizeKey(text)]));

/** The results are private and ephemeral. Only explicit, individual actions can change the project ledger. */
export class ReviewDesk {
  private batches=new Map<string,Batch>();
  private active?:Batch;
  constructor(private services:Services){}
  private context(project:string) {
    const c=this.services.context(project);
    if(!project||c.scope.project!==project||c.scope.owner!==c.bank.owner)throw inactive();
    const opt=c.book.settings(project);
    return {...c,allowed:opt.enabled&&opt.history&&opt.extract,background:opt.background};
  }
  private replace(project:string,next?:Batch){
    const old=this.batches.get(project);
    old?.stop.abort();
    if(old&&this.active===old)this.active=undefined;
    if(next)this.batches.set(project,next);
    else this.batches.delete(project);
    this.services.changed?.(project);
  }
  clear(project?:string) {
    if(project!==undefined)this.replace(project);
    else for(const id of [...this.batches.keys()])this.replace(id);
  }
  stop(project:string) {
    const b=this.batches.get(project);
    if(b)this.replace(project,empty(b.scope,"stopped"));
  }
  interruptIdle(){
    for(const [p,b] of this.batches)if(b.idle&&b.state==="running")this.replace(p,empty(b.scope,"waiting",true));
  }
  /** Only an explicit, successful history inclusion can enqueue background analysis. */
  schedule(project:string){
    this.clear(project);
    const c=this.context(project);
    if(c.allowed&&c.background)this.replace(project,empty(fingerprint(c),"waiting",true));
  }
  get waiting(){return [...this.batches.values()].some(b=>b.state==="waiting");}
  async idle() {
    if(this.active||!this.services.idle())return;
    for(const [p,b] of this.batches)if(b.state==="waiting"){
      try{await this.run(p,true);}catch{this.clear(p);}
      return;
    }
  }
  private valid(c:ReturnType<ReviewDesk["context"]>,b:Batch){
    return !b.stop.signal.aborted&&c.allowed&&(b.state!=="waiting"&&b.state!=="running"||!b.idle||c.background)&&
      b.scope===fingerprint(c)&&(!b.current||b.current());
  }
  view(project:string):ReviewView {
    const c=this.context(project);
    let b=this.batches.get(project);
    if(b&&!this.valid(c,b)){
      this.replace(project,c.allowed?empty(fingerprint(c),"expired"):undefined);
      b=this.batches.get(project);
    }
    const rows=b?.rows.filter(r=>!c.book.reviewed(project,r.tag,r.item.text))??[];
    return {available:c.allowed,background:c.allowed&&c.background,state:b?.state??"empty",
      processed:b?.processed??0,skipped:b?.skipped??0,total:rows.length,
      items:rows.slice(0,12).map(r=>({...r.item}))};
  }
  async run(project:string,idle=false) {
    if(!idle)this.interruptIdle();
    if(this.active)throw new Error("已有整理任务，请先等待或停止。");
    const c=this.context(project);
    if(!c.allowed)throw inactive();
    if(idle){
      const b=this.batches.get(project);
      if(!b||b.state!=="waiting"||!this.valid(c,b))throw inactive();
      if(!this.services.idle())return;
    }
    const batch=empty(fingerprint(c),"running",idle);
    this.active=batch;
    this.replace(project,batch);
    const now=this.services.now??performance.now.bind(performance),start=now();
    const limit=budget();
    const check=()=>{
      if(batch.stop.signal.aborted||!this.valid(this.context(project),batch))throw inactive();
      if(idle&&!this.services.idle()){this.interruptIdle();throw inactive();}
      if(now()-start>=MAX_MS)throw limit;
    };
    let slice=start;
    const pause=async()=>{
      await (this.services.pause?.()??yieldToInput());
      check();
      slice=now();
    };
    try{
      check();
      const snapshot=await c.bank.approvedUsers(c.scope,batch.stop.signal,c.busy);
      batch.current=snapshot.current;
      batch.skipped=snapshot.skipped;
      await pause();
      const pending=new Map<string,Pending>();
      for(const group of snapshot.conversations){
        const {rows}=group;
        if(rows.length+batch.processed>MAX_USERS)throw limit;
        const steps=suggestionSteps(rows.map(r=>r.text));
        let found;
        for(;;){
          if(now()-slice>=5)await pause();
          const next=steps.next();
          if(next.done){found=next.value;break;}
          batch.processed++;
        }
        for(const match of found){
          if(now()-slice>=5)await pause();
          const {text,at}=rows[match.index],tag=reviewKey(c,text);
          if(c.book.reviewed(project,tag,text))continue;
          if((pending.get(tag)?.item.at??-1)>at)continue;
          pending.set(tag,{tag,item:{id:randomUUID(),key:group.key,text,at,reason:match.reason,check:match.check}});
        }
        await pause();
      }
      check();
      batch.rows=[...pending.values()].sort((a,b)=>b.item.at-a.item.at);
      batch.state="ready";
    } catch(e) {
      if(!batch.stop.signal.aborted){
        batch.state=e===limit?"limit":"error";
        batch.current=undefined;
      }
    } finally{
      if(this.active===batch){
        this.active=undefined;
        this.services.changed?.(project);
      }
    }
  }
  async review(project:string,action:ReviewAction,approve:(text:string,topic?:string)=>Promise<boolean>) {
    const b=this.batches.get(project),c=this.context(project);
    const row=b?.rows.find(r=>r.item.id===action?.id);
    if(!row||!b||b.state!=="ready"||!this.valid(c,b)||c.book.reviewed(project,row.tag,row.item.text))throw inactive();
    const rev=c.book.readRevision(project);
    let edit:{statement:string;topic?:string}|undefined;
    if(action.op==="save"){
      if(!plain(action.statement,500)||action.topic!==undefined&&!plain(action.topic,64))throw inactive();
      edit={statement:action.statement.trim(),topic:action.topic?.trim()};
      if(!await approve(edit.statement,edit.topic))return;
    }else if(action.op!=="ignore")throw inactive();
    if(rev!==c.book.readRevision(project)||!this.valid(this.context(project),b))throw inactive();
    c.book.review(project,row.tag,edit);
    b.rows=b.rows.filter(r=>r!==row);
    this.services.changed?.(project);
  }
}
