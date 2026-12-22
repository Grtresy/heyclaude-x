import { randomUUID } from "node:crypto";
import { memoryCode, type MemoryModelResult, type MemoryModelCode } from "../../../../../../src/memory-model";
import { type CacheMeter, disabledPolicy, type MemoryPolicy, type MemoryView } from "../../../../shared/memory-v2";
import type { Authorization } from "../catalog";
import { sha } from "../paths";
import { type Access, type JobKind, type Lease, partition, spaceKey, validPolicy } from "./contracts";
import { MemoryDatabase, obsolete } from "./sqlite";

type ScopeRow = {
  k:string; policy:string; revision:number; generation:number; grantHash:string; epoch:string;
  since:number; lastSuccess:number|null; issue:string|null; holdUntil:number|null;
  corrections:number; dirty:number; scan:string|null;
};
type Job = {id:string;kind:JobKind;ids:string;attempt:number;queued:number};
const day=(time:number)=>new Date(time).toISOString().slice(0,10);
export const retryLimit=3;
const leaseMs=150_000;
const safePolicy=(text:string)=>{
  const policy=JSON.parse(text) as MemoryPolicy;
  if(!validPolicy(policy))throw obsolete();
  return policy;
};
const permits=(a:Access)=>a.policy.background&&a.policy.contribute&&!a.policy.paused&&a.auth.level==="full";

export class MemoryQueue {
  constructor(readonly db:MemoryDatabase, readonly now:()=>number=Date.now){}
  scope(k:string) {return this.db.get<ScopeRow>("SELECT * FROM scopes WHERE k=?",k);}
  settings(k:string) {
    this.db.checkHead();
    const scope=this.scope(k);
    return {policy:scope?safePolicy(scope.policy):{...disabledPolicy},revision:scope?.revision??0};
  }
  /** Disable all work, including live leases. Only failed input IDs and their retry state
   * survive with generation zero. They hold no authority and can never be leased as-is. */
  private deactivate(k:string){
    this.db.run("DELETE FROM jobs WHERE k=? AND (attempt=0 OR error IS NULL OR token IS NOT NULL)",k);
    this.db.run("UPDATE jobs SET generation=0,base=NULL,token=NULL,until=NULL WHERE k=?",k);
  }
  /** Only a desktop confirmation can bind persisted settings to a fresh, expiring V1 grant. */
  configure(auth:Authorization,policy:MemoryPolicy,expected:number,current:()=>boolean) {
    if(!validPolicy(policy)||(auth.folder||auth.persistent)&&policy.share||policy.background&&auth.level!=="full")throw obsolete();
    const p=partition(auth),k=spaceKey(p);
    this.db.transaction(()=>{
      const old=this.scope(k), grantHash=sha(auth.id);
      if((old?.revision??0)!==expected||!current()||this.now()>=auth.expires)throw obsolete();
      const preserve=old?.grantHash===grantHash&&old.epoch===auth.epoch&&safePolicy(old.policy).contribute&&policy.contribute;
      this.db.run(`INSERT INTO scopes(k,project,owner,destination,folder,epoch,grantHash,policy,generation,revision,since)
        VALUES(?,?,?,?,?,?,?,?,1,1,?) ON CONFLICT(k) DO UPDATE SET epoch=excluded.epoch,grantHash=excluded.grantHash,
        policy=excluded.policy,generation=generation+1,revision=revision+1,since=excluded.since,scan=NULL`,
        k,p.project,p.owner,p.identity,p.folder??null,auth.epoch,grantHash,JSON.stringify(policy),preserve?old.since:this.now());
      const enabled=policy.background&&!policy.paused;
      if(!preserve||!enabled)this.deactivate(k);
      if(enabled){
        // A fresh grant may resume a retry but never its former lease or stale revision.
        this.db.run("UPDATE jobs SET generation=?,base=NULL,token=NULL,until=NULL WHERE k=?",this.scope(k)!.generation,k);
      }
      if(!current())throw obsolete();
    },true);
    return this.access(auth,current)!;
  }
  /** Revoke immediately even if a network request has already started. Keep completed cursors. */
  revoke(project?:string,owner?:string,remove=false) {
    const rows=this.db.all<{k:string}>("SELECT k FROM scopes WHERE (? IS NULL OR project=?) AND (? IS NULL OR owner=?)",
      project??null,project??null,owner??null,owner??null);
    if(!rows.length)return;
    this.db.transaction(()=>{
      for(const {k} of rows) {
        this.deactivate(k);
        if(remove) {
          const sources=this.db.all<{id:string}>("SELECT id FROM sources WHERE k=?",k).map(r=>sha(k+":"+r.id));
          this.db.run(`DELETE FROM preferences WHERE origin IS NOT NULL AND EXISTS (
            SELECT 1 FROM json_each(preferences.origin) WHERE value IN (SELECT value FROM json_each(?)))`,JSON.stringify(sources));
          // Delete the join edges first because sources have a restrictive FK.
          this.db.run("DELETE FROM pages WHERE k=?",k);
          this.db.run("DELETE FROM events WHERE k=?",k);
          this.db.run("DELETE FROM scopes WHERE k=?",k);
        } else this.db.run("UPDATE scopes SET generation=generation+1,revision=revision+1,grantHash='',scan=NULL WHERE k=?",k);
      }
      if(remove&&project&&!owner)this.db.run("DELETE FROM exclusions WHERE project=?",project);
    },true);
  }
  access(auth:Authorization,current:()=>boolean):Access|undefined {
    const key=spaceKey(partition(auth)), row=this.scope(key);
    if(!row||!current()||auth.expires<=this.now()||row.epoch!==auth.epoch||row.grantHash!==sha(auth.id))return;
    this.db.checkHead();
    return {key,auth,generation:row.generation,policy:Object.freeze(safePolicy(row.policy)),current};
  }
  valid(a:Access,action:"read"|"contribute"|"background"|"manage"="manage",revision?:number) {
    try{
      if(!a.current()||a.auth.expires<=this.now()||spaceKey(partition(a.auth))!==a.key)return false;
      if(action==="background"&&!permits(a)||action==="read"&&!a.policy.read||action==="contribute"&&!a.policy.contribute)return false;
      this.db.checkHead();
      // Read the expected revision and grant from the same fresh row, after checking the external head.
      const row=this.db.get<Pick<ScopeRow,"generation"|"grantHash"|"epoch"|"policy"|"revision">>(
        "SELECT generation,grantHash,epoch,policy,revision FROM scopes WHERE k=?",a.key);
      return !!row&&row.generation===a.generation&&row.grantHash===sha(a.auth.id)&&row.epoch===a.auth.epoch&&
        row.policy===JSON.stringify(a.policy)&&(revision===undefined||row.revision===revision);
    }catch{return false;}
  }
  require(a:Access,action:Parameters<MemoryQueue["valid"]>[1]="manage",revision?:number) {
    if(!this.valid(a,action,revision))throw obsolete();
  }
  touch(k:string,clearJobs=false){
    this.db.run("UPDATE scopes SET revision=revision+1 WHERE k=?",k);
    if(clearJobs)this.clearInvalidated(k);
  }
  /** Discard outstanding work on a change of basis, retaining the retry limit only for
   * failed batches whose entire set of IDs is still pending and permitted. */
  clearInvalidated(k:string){
    this.db.run(`DELETE FROM jobs AS j WHERE k=? AND (attempt=0 OR error IS NULL OR token IS NOT NULL
      OR EXISTS(SELECT 1 FROM json_each(j.ids) i WHERE
        (j.kind='extract' AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.k=j.k AND s.id=i.value AND s.processed=0))
        OR (j.kind='consolidate' AND NOT EXISTS (SELECT 1 FROM events e WHERE e.k=j.k AND e.id=i.value
          AND e.covered=0 AND e.retired=0 AND e.review=0))))`,k);
  }
  /** Only internal IDs are stored. A restart derives new jobs from unprocessed source/event rows. */
  enqueue(a:Access,kind:JobKind,ids:string[],priority=0,due=this.now()) {
    if(!ids.length||ids.length>256||new Set(ids).size!==ids.length||ids.some(i=>!/^[a-f0-9-]{32,64}$/.test(i)))throw obsolete();
    // (k,id) identifies the same input across reauthorization. Lease ownership is checked separately.
    const id=sha(JSON.stringify([kind,ids]));
    return this.db.transaction(()=>{
      this.require(a,"background");
      this.db.run(`INSERT INTO jobs(k,id,kind,generation,ids,queued,due,priority) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(k,id) DO UPDATE SET priority=max(priority,excluded.priority),
        due=CASE WHEN attempt=0 THEN min(due,excluded.due) ELSE due END`,
        a.key,id,kind,a.generation,JSON.stringify(ids),this.now(),due,priority);
      return id;
    });
  }
  private spent(k:string,at:number) {
    return this.db.get<{n:number}>("SELECT COUNT(*) n FROM usage WHERE k=? AND day=?",k,day(at))!.n;
  }
  /** A scheduling hint only. Both lease and reserve check the budget again under the write lock. */
  remaining(a:Access) {
    return Math.max(0,a.policy.dailyCalls-this.spent(a.key,this.now()));
  }
  private routine(k:string,ids:string,lastSuccess:number|null,now:number){
    return lastSuccess!==null&&day(lastSuccess)===day(now)&&
      !this.db.get(`SELECT 1 FROM evidence v JOIN sources s ON s.k=v.k AND s.id=v.source
        WHERE v.k=? AND v.event IN (SELECT value FROM json_each(?)) AND s.origin LIKE 'd:%' LIMIT 1`,k,ids);
  }
  /** Avoid freezing a new batch just before a fresh input takes the last
   * call. If any extraction is a retry, let lease() arbitrate as usual. */
  canGroupLastInput(a:Access,events:string[],lastSuccess:number|null) {
    const now=this.now();
    return this.routine(a.key,JSON.stringify(events),lastSuccess,now)&&
      this.db.get<{attempt:number|null}>(`SELECT max(attempt) attempt FROM jobs WHERE k=? AND generation=?
        AND kind='extract' AND due<=? AND attempt<? AND (until IS NULL OR until<=?)`,
        a.key,a.generation,now,retryLimit,now)?.attempt===0;
  }
  lease(a:Access):Lease|undefined {
    return this.db.transaction(()=>{
      this.require(a,"background");
      const now=this.now(),row=this.scope(a.key)!;
      if((row.holdUntil??0)>now)return;
      const remaining=a.policy.dailyCalls-this.spent(a.key,now);
      if(remaining<1)return;
      // Serialize the whole installation, including across Electron processes. Expired owners can never commit.
      if(this.db.get("SELECT 1 FROM jobs WHERE until>? LIMIT 1",now))return;
      // Prefer new work over bulk history and file indexing. Every third metered extraction
      // goes to the oldest eligible source. Counting reservations keeps the turn across restarts
      // and UTC day changes, including on small budgets. Consolidation keeps its own priority.
      const fifo=this.db.get<{n:number}>("SELECT count(*) n FROM usage WHERE k=? AND kind='extract'",a.key)!.n%3===2;
      const ready=`SELECT * FROM jobs WHERE k=? AND generation=? AND due<=? AND attempt<?`;
      const order=` ORDER BY CASE WHEN ? AND kind='extract' THEN 0 ELSE priority END DESC,queued,rowid LIMIT 1`;
      const args=[a.key,a.generation,now,retryLimit,Number(fifo)] as const;
      let job=this.db.get<Job>(ready+order,...args);
      // Once today's first revision is saved, keep the last call for a
      // ready, unattempted input. Defer routine retries even earlier if
      // fresh inputs need the entire remaining allowance. Corrections
      // and declarations still take precedence over new files.
      const fresh=ready+" AND kind='extract' AND attempt=0";
      if(job?.kind==="consolidate"&&(remaining===1||job.attempt>0)&&
        this.routine(a.key,job.ids,row.lastSuccess,now)&&
        this.db.get(fresh+" LIMIT 1 OFFSET ?",a.key,a.generation,now,retryLimit,remaining-1))
        job=this.db.get<Job>(fresh+order,...args)??job;
      if(!job)return;
      const token=randomUUID(),until=now+leaseMs,attempt=job.attempt+1;
      this.db.run("UPDATE jobs SET token=?,until=?,attempt=?,base=?,error=NULL WHERE k=? AND id=?",
        token,until,attempt,row.revision,a.key,job.id);
      return {id:job.id,key:a.key,kind:job.kind,ids:JSON.parse(job.ids) as string[],generation:a.generation,
        token,base:row.revision,until,attempt,queued:job.queued};
    });
  }
  private sameLease(l:Lease) {
    return !!this.db.get(`SELECT 1 FROM jobs WHERE k=? AND id=? AND token=?
      AND base=? AND until=? AND generation=? AND ids=? AND kind=? AND attempt=?`,
      l.key,l.id,l.token,l.base,l.until,l.generation,JSON.stringify(l.ids),l.kind,l.attempt);
  }
  private currentInput(a:Access,l:Lease) {
    return a.key===l.key&&a.generation===l.generation&&typeof l.base==="number"&&this.valid(a,"background",l.base);
  }
  owns(a:Access,l:Lease) {
    return l.until>this.now()&&this.currentInput(a,l)&&this.sameLease(l);
  }
  reserve(a:Access,l:Lease) {
    this.db.transaction(()=>{
      const now=this.now();
      if(!this.owns(a,l)||this.spent(a.key,now)>=a.policy.dailyCalls)throw obsolete();
      this.db.run("INSERT INTO usage(token,k,day,kind,sent,waitMs,attempt) VALUES(?,?,?,?,?,?,?)",
        l.token,l.key,day(now),l.kind,now,Math.max(0,now-l.queued),l.attempt);
    });
  }
  /** Stale completions may update the meter only, never the event store or cursors. */
  meter(l:Lease,usage:MemoryModelResult["usage"]) {
    this.db.transaction(()=>{
      const updated=this.db.run(`UPDATE usage SET input=?,output=?,cost=?,durationMs=max(0,?-sent)
        WHERE k=? AND token=? AND input IS NULL`,usage.input,usage.output,usage.costUSD??null,this.now(),l.key,l.token);
      if(updated && usage.cache)this.db.run("INSERT INTO usage_cache(token,reads,writes) VALUES(?,?,?)",
        l.token,usage.cache.read,usage.cache.write);
    });
  }
  finish(a:Access,l:Lease,apply:()=>void) {
    this.db.transaction(()=>{
      if(!this.owns(a,l)||!this.db.get("SELECT 1 FROM usage WHERE k=? AND token=? AND input IS NOT NULL",l.key,l.token))throw obsolete();
      apply();
      if(!this.valid(a,"background")||this.now()>=l.until)throw obsolete();
      this.db.run("DELETE FROM jobs WHERE k=? AND id=? AND token=?",l.key,l.id,l.token);
      this.db.run("UPDATE scopes SET issue=NULL,holdUntil=NULL WHERE k=?",l.key);
      this.touch(l.key);
    });
  }
  fail(a:Access,l:Lease,reason:MemoryModelCode) {
    this.db.transaction(()=>{
      const same=this.sameLease(l),current=same&&this.currentInput(a,l);
      const now=this.now(),expired=now>=l.until;
      // Pipeline reports lost ownership as cancellation. Only a reserved call
      // on the unchanged, expired lease may retain its attempt as a timeout.
      const code=current&&expired?"timeout":memoryCode(reason)?reason:"failed";
      const charged=this.db.run(`UPDATE usage SET error=?,durationMs=coalesce(durationMs,max(0,?-sent))
        WHERE token=? AND k=? AND error IS NULL`,code,now,l.token,l.key);
      if(!current||expired&&!charged) {
        if(same)this.db.run("DELETE FROM jobs WHERE k=? AND id=? AND token=?",l.key,l.id,l.token);
        return;
      }
      const retry=["timeout","busy","offline","failed"].includes(code);
      const quota=code==="quota";
      const due=quota?Date.parse(day(now)+"T00:00:00Z")+86_400_000:now+30_000*2**(l.attempt-1);
      this.db.run("UPDATE jobs SET error=?,token=NULL,until=NULL,due=?,attempt=? WHERE k=? AND id=?",
        code,due,quota||code==="cancelled"?0:retry?l.attempt:retryLimit,l.key,l.id);
      this.db.run("UPDATE scopes SET issue=?,holdUntil=? WHERE k=?",code,quota?due:null,l.key);
    });
  }
  retry(a:Access){
    this.db.transaction(()=>{
      this.require(a,"background");
      this.db.run(`UPDATE jobs SET attempt=0,due=?,error=NULL,token=NULL,until=NULL,base=NULL
        WHERE k=? AND (until IS NULL OR until<=?)`,this.now(),a.key,this.now());
    });
  }
  private cacheTotals(k:string,date:string) {
    const empty=():CacheMeter=>({calls:0,reports:0,input:0,read:0,write:0});
    const totals={total:empty(),extract:empty(),consolidate:empty()};
    const rows=this.db.all<CacheMeter & {kind:JobKind}>(`SELECT u.kind,count(*) calls,count(c.token) reports,
      coalesce(sum(u.input) FILTER (WHERE c.token IS NOT NULL),0) input,
      coalesce(sum(c.reads),0) read,coalesce(sum(c.writes),0) write
      FROM usage u LEFT JOIN usage_cache c ON c.token=u.token WHERE u.k=? AND u.day=? GROUP BY u.kind`,k,date);
    for(const row of rows){
      if(row.kind!=="extract"&&row.kind!=="consolidate")continue;
      for(const key of ["calls","reports","input","read","write"] as const){
        totals[row.kind][key]=row[key];
        totals.total[key]+=row[key];
      }
    }
    return totals;
  }
  status(k:string):MemoryView["status"] {
    const scope=this.scope(k), now=this.now();
    const usage=this.db.get<{calls:number;input:number;output:number;cost:number|null;retries:number;missingCosts:number}>(`SELECT count(*) calls,count(*)-count(cost) missingCosts,
      coalesce(sum(input),0) input,coalesce(sum(output),0) output,sum(cost) cost,coalesce(sum(attempt>1),0) retries FROM usage WHERE k=? AND day=?`,k,day(now))!;
    // Pausing retires jobs without advancing either cursor. Report the actual backlog alongside job counts.
    const backlog=this.db.get<{pendingSources:number;pendingEvents:number}>(`SELECT
      (SELECT count(*) FROM sources WHERE k=? AND processed=0) pendingSources,
      (SELECT count(*) FROM events WHERE k=? AND covered=0 AND retired=0 AND review=0) pendingEvents`,k,k)!;
    const last=this.db.get<{durationMs:number|null;waitMs:number}>("SELECT durationMs,waitMs FROM usage WHERE k=? ORDER BY sent DESC,rowid DESC LIMIT 1",k);
    const jobs=this.db.get<{pending:number;running:number;failed:number}>(`SELECT count(*) pending,
      coalesce(sum(until>?),0) running,coalesce(sum(attempt>=? AND coalesce(until,0)<=?),0) failed FROM jobs WHERE k=? AND generation>0`,now,retryLimit,now,k)!;
    const issue=scope&&usage.calls>=safePolicy(scope.policy).dailyCalls?"budget":
      scope?.issue==="quota"&&(scope.holdUntil??0)<=now?undefined:scope?.issue??undefined;
    const reason=issue??(jobs.failed?(this.db.get<{error:string|null}>(`SELECT error FROM jobs
      WHERE k=? AND attempt>=? AND coalesce(until,0)<=? ORDER BY queued DESC,rowid DESC LIMIT 1`,
      k,retryLimit,now)?.error??"failed"):undefined);
    return {...jobs,...backlog,cache:this.cacheTotals(k,day(now)),reason,calls:usage.calls,retries:usage.retries,input:usage.input,output:usage.output,
      costUSD:usage.cost??undefined,missingCosts:usage.missingCosts,
      lastDurationMs:last?.durationMs??undefined,lastWaitMs:last?.waitMs,lastSuccess:scope?.lastSuccess??undefined,corrections:scope?.corrections??0};
  }
}
