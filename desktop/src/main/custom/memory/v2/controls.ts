import { randomUUID } from "node:crypto";
import type { Original } from "../../../../shared/memory-v2";
import { sha } from "../paths";
import { type Access, type Page, type Partition, type SourceRef, partition, sourceId } from "./contracts";
import { safeMemoryText } from "./conversations";
import { publish } from "./organize";
import { indexEvent } from "./lookup";
import type { Sources } from "./sources";
import { obsolete } from "./sqlite";

const unique=(ids:string[])=>[...new Set(ids)];

/** Mutations invoked by the local desktop only. The remote agents have no API to call this class. */
export class Controls {
  constructor(readonly sources:Sources){}
  get graph(){return this.sources.graph;}
  get db(){return this.graph.db;}
  get queue(){return this.graph.queue;}
  private target(k:string,id:string,version?:number) {
    const page=this.graph.page(k,id,version);
    if(version!==undefined&&!page)throw obsolete();
    const source=this.graph.stored(k,id);
    const events=page?this.graph.events(k,page.events):source?
      this.graph.events(k,this.db.all<{event:string}>("SELECT event FROM evidence WHERE k=? AND source=?",k,id).map(r=>r.event)):
      this.graph.events(k,[id]);
    const refs=this.graph.sources(k,unique([...events.flatMap(e=>e.sources),...source?[source.id]:[]]));
    if(!refs.length)throw obsolete();
    return {page,events,refs};
  }
  async originals(a:Access,id:string,version?:number,verify?:()=>Promise<void>):Promise<Original[]> {
    this.queue.require(a);
    const revision=this.queue.scope(a.key)!.revision;
    const direct=version===undefined?this.graph.stored(a.key,id):undefined;
    const refs=direct?[direct]:this.target(a.key,id,version).refs;
    if(a.auth.conversationOnly&&refs.some(r=>r.origin.kind==="file"))throw new Error("来源不可用：此项目已停用文件索引。");
    const snap=await this.sources.read(a,refs);
    if(verify)await verify();
    this.queue.require(a,"manage",revision);
    if(!snap.current())throw obsolete();
    return [...snap.atoms.values()].map(({origin,role,text,at})=>{
      const meta=origin.kind==="file"?{citation:origin.citation,locator:origin.locator}:
        origin.kind==="session"?{session:origin.session,message:origin.message,locator:"消息 "+origin.message}:
        {locator:"本机用户声明"};
      return {role,text,at,...meta};
    });
  }
  private matchingSources(p:Partition,match:(ref:SourceRef)=>boolean) {
    const scopes=this.db.all<{k:string}>("SELECT k FROM scopes WHERE project=? AND owner=? AND destination=?",p.project,p.owner,p.identity);
    return scopes.map(({k})=>({k,ids:this.db.all<{data:string}>("SELECT data FROM sources WHERE k=?",k)
      .map(r=>JSON.parse(r.data) as SourceRef).filter(match).map(r=>r.id)}));
  }
  private retire(k:string,ids:string[],replacement:string){
    const values=JSON.stringify(ids);
    this.graph.dropPreferencesInTransaction(k,ids);
    this.db.run("UPDATE sources SET processed=1 WHERE k=? AND id IN (SELECT value FROM json_each(?))",k,values);
    const retired=this.db.all<{id:string}>(`UPDATE events SET retired=1,replacement=? WHERE k=? AND retired=0 AND id IN
      (SELECT event FROM evidence WHERE k=? AND source IN (SELECT value FROM json_each(?))) RETURNING id`,replacement,k,k,values);
    this.graph.reopenSurvivorsInTransaction(k,retired.map(e=>e.id));
    this.db.run(`INSERT OR IGNORE INTO invalidated SELECT s.k,s.page FROM support s JOIN events e
      ON e.k=s.k AND e.id=s.event WHERE s.k=? AND e.replacement=?`,k,replacement);
    this.db.run(`UPDATE pages SET active=0,review=0 WHERE k=? AND (id,version) IN
      (SELECT s.page,s.version FROM support s JOIN events e ON e.k=s.k AND e.id=s.event
        WHERE s.k=? AND e.replacement=?)`,k,k,replacement);
  }
  declare(a:Access,expected:number,value:string,replace?:string) {
    if(a.auth.folder||!safeMemoryText(value,360))throw obsolete();
    const k=a.key,statement=value.trim(),digest=sha(statement);
    // A correction may replace a recent source that has no event yet. The flag stays
    // local and does not enter the model payload or the statement's deduplication ID.
    const origin={kind:"declaration" as const,statement,...(replace?{correction:true as const}:{})};
    const source=sourceId(origin,digest),id=randomUUID();
    return this.db.transaction(()=>{
      this.queue.require(a,"contribute",expected);
      const ref:SourceRef={id:source,origin,digest,role:"declaration",at:this.queue.now(),bytes:Buffer.byteLength(statement)};
      const p=partition(a.auth),denied=this.graph.exclusions(p);
      if(denied.has(ref)||denied.corrected(ref))throw new Error("这段内容已被更正或要求忘记，请换用新的独立表述。");
      if(replace) {
        const {events,refs}=this.target(k,replace);
        if(events.some(e=>e.replaced)||refs.some(r=>r.digest===digest))throw obsolete();
        for(const r of refs){
          this.graph.correctInTransaction(p,r);
          const o=r.origin;
          const tag=o.kind==="file"?"v1-file:"+o.citation.id:o.kind==="session"?"history:"+o.key:undefined;
          if(tag)this.db.run("INSERT OR IGNORE INTO exclusions VALUES(?,?,?,?)",
            a.auth.projectId,a.auth.owner,a.auth.destination,sha(tag));
        }
        // Retain history in the current scope. Other grants must neither see this full-project
        // declaration nor feed the old evidence into their own queued extractions or summaries.
        const corrected=this.graph.exclusions(p).corrected;
        for(const row of this.matchingSources(p,corrected)){
          if(row.k===k)this.retire(k,row.ids,id);
          else if(row.ids.length){
            this.graph.purgeInTransaction(row.k,row.ids);
            this.queue.touch(row.k,true);
          }
        }
        this.db.run("UPDATE scopes SET corrections=corrections+1 WHERE k=?",k);
      }
      if(!this.graph.addInTransaction(k,ref,undefined,true))throw new Error("这条声明已经记录过了。");
      this.db.run("INSERT INTO events(k,id,at,body,state,review) VALUES(?,?,?,?,'requirement',0)",k,id,ref.at,statement);
      indexEvent(this.db,k,id,statement);
      this.db.run("INSERT INTO evidence VALUES(?,?,?,?)",k,id,source,digest);
      // A correction must precede even a manual extraction backlog. Plain declarations may coalesce.
      this.db.run("UPDATE scopes SET dirty=max(dirty,?) WHERE k=?",replace?2:1,k);
      this.queue.touch(k,true);
      return id;
    },true);
  }
  /** Forget all versions of this statement and its replaced evidence. The user's original files/chats stay untouched. */
  forget(a:Access,expected:number,id:string) {
    const k=a.key,p=partition(a.auth);
    this.db.transaction(()=>{
      this.queue.require(a,"manage",expected);
      const target=this.target(k,id);
      const ids=target.events.map(e=>e.id);
      if(target.page)ids.push(...this.db.all<{event:string}>(`WITH RECURSIVE chain(id) AS (VALUES(?)
        UNION SELECT old.value FROM pages p JOIN chain c ON p.id=c.id JOIN json_each(p.data,'$.replaces') old
        WHERE p.k=?) SELECT DISTINCT event FROM support WHERE k=? AND page IN (SELECT id FROM chain)`,id,k,k).map(r=>r.event));
      const earlier=this.db.all<{id:string}>(`WITH RECURSIVE chain(id) AS (SELECT value FROM json_each(?)
        UNION SELECT e.id FROM events e JOIN chain c ON e.replacement=c.id WHERE e.k=?) SELECT id FROM chain`,JSON.stringify(ids),k);
      const refs=this.graph.sources(k,unique([...target.refs.map(r=>r.id),...this.graph.events(k,earlier.map(r=>r.id)).flatMap(e=>e.sources)]));
      for(const r of refs)this.graph.excludeInTransaction(p,r);
      // Subdirectory grants are independent stores. A narrowing or later broadening cannot rebuild excluded prose.
      const denied=this.graph.exclusions(p);
      for(const row of this.matchingSources(p,denied.has)){
        this.graph.purgeInTransaction(row.k,row.ids);
        this.queue.touch(row.k,true);
      }
    },true);
  }
  async restore(a:Access,expected:number,id:string,version:number){
    this.queue.require(a,"manage",expected);
    const {page,events,refs}=this.target(a.key,id,version);
    if(!page||page.review||events.some(e=>e.replaced||e.review)||page.kind==="preference")throw obsolete();
    const snapshot=await this.sources.read(a,refs);
    this.db.transaction(()=>{
      this.queue.require(a,"manage",expected);
      if(!snapshot.current())throw obsolete();
      const current=this.graph.page(a.key,id);
      if(!current||current.version===version||current.review)throw obsolete();
      publish(this.graph,a.key,{...page,op:"write",replaces:[]});
      this.queue.touch(a.key,true);
    },true);
  }
  async accept(a:Access,expected:number,id:string) {
    this.queue.require(a,"manage",expected);
    const {page,events,refs}=this.target(a.key,id);
    if(page?.kind==="preference"||events.some(e=>e.replaced))throw obsolete();
    const snapshot=await this.sources.read(a,refs);
    this.db.transaction(()=>{
      this.queue.require(a,"manage",expected);
      if(!snapshot.current())throw obsolete();
      if(page?.review){
        if(!this.graph.targetsCurrent(a.key,page))throw obsolete();
        this.db.run("DELETE FROM pages WHERE k=? AND id=? AND version=?",a.key,id,page.version);
        publish(this.graph,a.key,{...page,id:page.update??page.id,op:"write",review:false});
      }else if(!this.db.run("UPDATE events SET review=0 WHERE k=? AND id=? AND review=1",a.key,id))throw obsolete();
      this.queue.touch(a.key,true);
    },true);
  }
  versions(k:string,focus?:string) {
    return this.db.all<{data:string}>(`SELECT json_remove(p.data,'$._released') data FROM pages p WHERE k=? AND active=0 AND review=0 AND EXISTS(
      SELECT 1 FROM pages cur WHERE cur.k=p.k AND cur.id=p.id AND cur.active=1) AND NOT EXISTS(
      SELECT 1 FROM support s JOIN events e ON e.k=s.k AND e.id=s.event WHERE s.k=p.k AND s.page=p.id
      AND s.version=p.version AND e.retired=1) ORDER BY p.id=? DESC,at DESC LIMIT 40`,k,focus??null).map(row=>JSON.parse(row.data) as Page);
  }
}
