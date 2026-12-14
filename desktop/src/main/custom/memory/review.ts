import {randomUUID} from "node:crypto";
import {setImmediate as yieldToInput} from "node:timers/promises";
import type {Candidate,ReviewAction,ReviewState,ReviewView} from "../../../shared/knowledge";
import type {HistoryScope,PrivateHistory} from "./history";
import {plain,type Knowledge} from "./knowledge";
import {exactKeys,normalize} from "./lexical";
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
  queue?:{keys:ReadonlySet<string>;scope:string};
};
const inactive=()=>new Error("整理范围已发生变化，请重新核对项目和历史。");
const budget=()=>new Error("本次整理超过预算");
const empty=(scope:string,state:ReviewState,idle=false):Batch=>({
  scope,state,idle,rows:[],processed:0,skipped:0,stop:new AbortController(),
});
const MAX_USERS=1200,MAX_MS=3000;
const normalizeKey=(text:string)=>normalize(text.trim()).replace(/\s+/g," ");
const permission=(c:Context)=>sha(JSON.stringify([c.scope.owner,c.scope.identity,c.scope.project,c.epoch,c.grant]));
const fingerprint=(c:Context)=>sha(JSON.stringify([permission(c),c.bank.readRevision(c.scope.project)]));
const reviewKey=(c:Context,text:string)=>sha(JSON.stringify(["review",c.scope.owner,c.scope.identity,c.scope.project,normalizeKey(text)]));

/** Warn about common wording across separate conversations without deciding which account wins. */
function flagOverlap(index:Map<string,Candidate>,item:Candidate) {
  const text=normalizeKey(item.text);
  const anchors=exactKeys(text).map(k=>"id:"+k);
  for(const seq of text.match(/[\p{Script=Han}]{6,}|(?:[a-z]{2,}\s+){2,}[a-z]{2,}/gu)??[]){
    const parts=seq.includes(" ")?seq.split(" "):Array.from(seq),width=seq.includes(" ")?3:6;
    for(let i=0;i<=parts.length-width&&anchors.length<48;i++)anchors.push(parts.slice(i,i+width).join(" "));
    if(anchors.length>=48)break;
  }
  for(const anchor of anchors.slice(0,48)){
    const other=index.get(anchor);
    if(other&&item.key!==other.key){item.check=true;other.check=true;}
    else if(!other)index.set(anchor,item);
  }
}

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
    for(const [p,b] of this.batches)if(b.idle&&b.state==="running")this.replace(p,{...empty(b.scope,"waiting",true),queue:b.queue});
  }
  /** Only an explicit, successful history inclusion can enqueue background analysis. */
  schedule(project:string,key:string){
    const c=this.context(project);
    if(!key||!c.allowed||!c.background){this.clear(project);return;}
    const old=this.batches.get(project)?.queue,scope=permission(c);
    const keys=new Set(old?.scope===scope?old.keys:[]);
    keys.add(key);
    this.replace(project,{...empty(fingerprint(c),"waiting",true),queue:{scope,keys}});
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
  view(project:string,page=0):ReviewView {
    const c=this.context(project);
    let b=this.batches.get(project);
    if(b&&!this.valid(c,b)){
      this.replace(project,c.allowed?empty(fingerprint(c),"expired"):undefined);
      b=this.batches.get(project);
    }
    const rows=b?.rows.filter(r=>!c.book.reviewed(project,r.tag,r.item.text))??[];
    const pages=Math.max(1,Math.ceil(rows.length/12));
    page=Number.isSafeInteger(page)?Math.max(0,Math.min(pages-1,page)):0;
    return {available:c.allowed,background:c.allowed&&c.background,state:b?.state??"empty",page,pages,
      processed:b?.processed??0,skipped:b?.skipped??0,total:rows.length,
      items:rows.slice(page*12,page*12+12).map(r=>({...r.item}))};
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
    if(idle){
      batch.queue=this.batches.get(project)?.queue;
      if(!batch.queue||batch.queue.scope!==permission(c))throw inactive();
    }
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
      const snapshot=await c.bank.approvedUsers(c.scope,batch.stop.signal,c.busy,batch.queue?.keys);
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
      const index=new Map<string,Candidate>();
      for(const {item} of pending.values()){
        if(now()-slice>=5)await pause();
        flagOverlap(index,item);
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
      if(!await approve(edit.statement,edit.topic))return "cancelled" as const;
    }else if(action.op!=="ignore")throw inactive();
    if(rev!==c.book.readRevision(project)||!this.valid(this.context(project),b))throw inactive();
    c.book.review(project,row.tag,edit);
    b.rows=b.rows.filter(r=>r!==row);
    this.services.changed?.(project);
    return edit?"saved" as const:"ignored" as const;
  }
}
