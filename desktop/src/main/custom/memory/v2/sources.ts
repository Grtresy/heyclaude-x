import type { SavedSession, SessionMeta } from "../../../../shared/types";
import type { Citation, Passage, Source } from "../../../../shared/projects";
import type { Projects } from "../service";
import { checkFile, sha } from "../paths";
import { exactKeys } from "../lexical";
import { type Access, type Atom, type SourceRef, sourceId, partition, originKey, fileMarks } from "./contracts";
import { conversationTurns, eligibleConversation, readConversation, readEvidenceTurns, safeMemoryText, type ConversationTurn } from "./conversations";
import { Graph, type PendingRevisions } from "./graph";
import { obsolete } from "./sqlite";

export type Readers = {
  files:Pick<Projects,"catalog"|"list"|"read"|"validate">;
  history:(owner:string)=>{dir:string;disabled:(key:string)=>boolean};
};

export function messages(session:string,key:string,turns:ConversationTurn[],requested?:ReadonlySet<string>):Atom[] {
  const atoms:Atom[]=[];
  for(const turn of turns)for(const {message,text,...row} of turn.rows){
    const origin={kind:"session" as const,session,key,turn:turn.id,message};
    const id=sourceId(origin,row.digest);
    // Resolve only after the complete conversation has passed turn and privacy checks.
    if(requested&&!requested.has(id))continue;
    atoms.push({...row,id,origin,text,bytes:Buffer.byteLength(JSON.stringify(text)),
      keys:exactKeys(text).slice(0,64).map(sha)});
  }
  return atoms;
}
const paragraph=(p:Passage)=>(p.heading?p.heading+"\n":"")+p.text;
const matches=(ref:SourceRef,text:string)=>sha(text)===ref.digest&&safeMemoryText(text,4000);
export class Sources {
  constructor(readonly graph:Graph,readonly readers:Readers){}
  get queue(){return this.graph.queue;}
  get db(){return this.graph.db;}
  private allowed(a:Access,key:string){
    return !a.auth.folder&&this.queue.valid(a)&&!this.readers.history(a.auth.owner).disabled(key);
  }
  private transcript(a:Access,session:string,key:string,signal?:AbortSignal) {
    if(!this.allowed(a,key))throw obsolete();
    return {...partition(a.auth),id:session,key,signal,
      directory:this.readers.history(a.auth.owner).dir,allowed:()=>this.allowed(a,key)};
  }
  snapshot(a:Access,session:string,key:string,since:number|"history",signal?:AbortSignal) {
    return readConversation({...this.transcript(a,session,key,signal),since});
  }
  eligible(a:Access,meta:SessionMeta) {
    return eligibleConversation(meta,partition(a.auth))&&this.allowed(a,meta.conversationKey!);
  }
  /** Called only on a successful local save, never on open, fork, reference or archive. */
  saved(a:Access,saved:SavedSession) {
    this.queue.require(a,"contribute");
    if(!this.eligible(a,saved.meta)||saved.connectionId&&saved.connectionId!==a.auth.owner)return;
    const since=this.queue.scope(a.key)!.since;
    const {turns}=conversationTurns(saved.items,since);
    const existing=this.db.all<{id:string}>("SELECT id FROM sources WHERE k=? AND origin=?",a.key,"s:"+saved.meta.conversationKey);
    if(existing.length){
      // Compare only previously approved IDs. The complete transcript may include separately imported older turns.
      const all=messages(saved.meta.id,saved.meta.conversationKey!,conversationTurns(saved.items,"history").turns);
      const active=new Set(all.map(r=>r.id));
      this.graph.invalidate(a,existing.filter(row=>!active.has(row.id)).map(r=>r.id));
    }
    if(!turns.length)return;
    return this.graph.ingest(a,messages(saved.meta.id,saved.meta.conversationKey!,turns));
  }
  private async file(a:Access,source:Source,valid:()=>boolean) {
    const project=a.auth.projectId,folder=a.auth.folder?.rel,files=this.readers.files;
    const atoms:Atom[]=[],order=new Map<string,number>();
    let part=0;
    const citation={id:source.id,version:source.version,part:0};
    while(part<source.count){
      if(!valid())throw obsolete();
      const page=await files.read(project,{...citation,part},64,folder);
      if(!page.passages.length||page.source.version!==source.version||page.source.id!==source.id)throw obsolete();
      for(const p of page.passages) {
        if(p.part!==part++)throw obsolete();
        const text=paragraph(p);
        if(p.limited||!safeMemoryText(text,4000))continue;
        const digest=sha(text),ordinal=order.get(digest)??0;
        order.set(digest,ordinal+1);
        const origin={kind:"file" as const,citation:{...citation,part:p.part},locator:p.locator,marks:fileMarks(p.text)};
        atoms.push({id:sourceId(origin,digest,ordinal),origin,role:"file",text,at:source.observedAt,digest,
          bytes:Buffer.byteLength(JSON.stringify(text))});
      }
    }
    await files.validate(project,[citation],folder);
    if(!valid())throw obsolete();
    return atoms;
  }
  /** Compare finished manifests only. A partial or interrupted scan is never a deletion. */
  async reconcile(a:Access,signal?:AbortSignal) {
    const files=this.readers.files,folder=a.auth.folder?.rel,project=a.auth.projectId;
    const valid=()=>!signal?.aborted&&this.queue.valid(a,"contribute");
    if(!valid())throw obsolete();
    const result={added:0,lost:0,reused:0};
    const list=async(at:number)=>files.list(project,at,100,folder,"*");
    const first=await list(0),{stamp,coverage}=first;
    if(!valid())throw obsolete();
    if(!stamp||coverage.pending||coverage.scanning||coverage.error||coverage.clipped||!coverage.lastScan)return;
    if(this.queue.scope(a.key)?.scan===stamp)return result;
    const sources=[...first.sources];
    while(sources.length<first.total) {
      const page=await list(sources.length);
      if(!valid()||!page.sources.length||page.stamp!==stamp)throw obsolete();
      sources.push(...page.sources);
    }
    const known=new Map(this.db.all<{origin:string;version:string}>(`SELECT origin,json_extract(data,'$.origin.citation.version') version
      FROM sources WHERE k=? AND origin LIKE 'f:%' GROUP BY origin`,a.key).map(r=>[r.origin.slice(2),r.version]));
    const excluded=this.graph.exclusions(partition(a.auth));
    for(const source of sources) {
      if(source.state!=="ready"||excluded.file(source.id))continue;
      const previous=known.get(source.id);
      known.delete(source.id);
      if(previous===source.version)continue;
      const rows=await this.file(a,source,valid);
      if(!valid())throw obsolete();
      const changes=this.graph.ingest(a,rows,source.id);
      result.added+=changes.added;result.lost+=changes.lost;result.reused+=changes.reused;
    }
    const last=await list(0);
    if(!valid()||last.stamp!==stamp||last.coverage.scanning||last.coverage.pending)throw obsolete();
    for(const id of known.keys())result.lost+=this.graph.ingest(a,[],id).lost;
    this.db.run("UPDATE scopes SET scan=? WHERE k=?",stamp,a.key);
    return result;
  }
  /** Only a draft with live originals may annotate a visible page. Check missing
   * sources separately so a stale draft cannot hide a valid active page. */
  async checkRevisions(a:Access,drafts:PendingRevisions,visible:string[],known:ReadonlyMap<string,unknown>,signal?:AbortSignal) {
    const verified=new Map<string,string[]>(),checks:(()=>boolean)[]=[],dependencies:Citation[]=[];
    const seen=new Set<string>(known.keys()),failed=new Set<string>();
    // A merge or several drafts can cite the same originals in different
    // orders. Charge a failed set once across all targets and alternatives.
    const unavailable=new Set<string>();
    const denied=drafts.targets.size?this.graph.exclusions(partition(a.auth)):undefined;
    let left=24,partial=false;
    for(const id of visible)for(const {refs,increments} of drafts.alternatives?.get(id)??drafts.targets.get(id)??[]){
      if(verified.has(id))break;
      const key=JSON.stringify(refs.toSorted());
      if(unavailable.has(key))continue;
      const missing=refs.filter(r=>!seen.has(r));
      if(!refs.length||missing.some(r=>failed.has(r))||missing.length>left){partial=true;continue;}
      if(missing.length){
        left-=missing.length;
        try{
          const evidence=this.graph.sources(a.key,missing);
          if(evidence.some(ref=>denied!.corrected(ref)))throw obsolete();
          const snapshot=await this.read(a,evidence,signal);
          checks.push(snapshot.current);dependencies.push(...snapshot.dependencies);
          for(const ref of missing)seen.add(ref);
        }catch{
          signal?.throwIfAborted();
          partial=true;
          unavailable.add(key);
          if(missing.length===1)failed.add(missing[0]);
          continue;
        }
      }
      verified.set(id,increments);
    }
    return {verified,checks,dependencies,partial};
  }
  /** Resolve a bounded set of locally issued IDs at the current authorization. Never resolve a model-supplied path. */
  read(a:Access,refs:SourceRef[],signal?:AbortSignal) {
    return this.resolve(a,refs,signal,false);
  }
  /** Only recall may omit a missing turn from a successfully authorized snapshot.
   * The caller still requires every reference of each individual entry. */
  recallGroup(a:Access,refs:SourceRef[],signal:AbortSignal) {
    return this.resolve(a,refs,signal,true);
  }
  private async resolve(a:Access,refs:SourceRef[],signal:AbortSignal|undefined,skipMissingTurns:boolean) {
    const files=this.readers.files,project=a.auth.projectId,folder=a.auth.folder?.rel;
    const atoms=new Map<string,Atom>(),checks:(()=>boolean)[]=[],deps:Citation[]=[];
    const excluded=this.graph.exclusions(partition(a.auth));
    const groups=new Map<string,SourceRef[]>();
    const valid=()=>!signal?.aborted&&this.queue.valid(a);
    let singleSession:(()=>boolean)|undefined;
    if(!valid())throw obsolete();
    for(const ref of refs) {
      if(excluded.has(ref)||folder&&ref.origin.kind!=="file")throw obsolete();
      const key=originKey(ref);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key)!.push(ref);
    }
    for(const group of groups.values()){
      const o=group[0].origin;
      if(o.kind==="session"){
        // Resolve enrolled turns only, with the same authorization and message checks as the full reader.
        if(signal?.aborted)throw obsolete();
        const selected=new Set<string>();
        for(const {id,origin,digest} of group) {
          if(origin.kind!=="session"||id!==sourceId(origin,digest))throw obsolete();
          selected.add(origin.message);
        }
        const snapshot=await readEvidenceTurns(this.transcript(a,o.session,o.key,signal),selected);
        if(groups.size===1)singleSession=snapshot.current;
        else checks.push(snapshot.current);
        const requested=new Set(group.map(r=>r.id));
        const rows=new Map(messages(o.session,o.key,snapshot.turns,requested).map(r=>[r.id,r]));
        for(const ref of group) {
          const atom=rows.get(ref.id);
          if(!atom&&skipMissingTurns)continue;
          if(!atom||atom.digest!==ref.digest||atom.at!==ref.at||atom.role!==ref.role||atom.outcome!==ref.outcome||
            atom.origin.kind!=="session"||ref.origin.kind!=="session"||atom.origin.turn!==ref.origin.turn||
            ref.origin.message!==atom.origin.message||ref.origin.session!==o.session)throw obsolete();
          atoms.set(ref.id,atom);
        }
      } else if(o.kind==="file"){
        if(!valid())throw obsolete();
        const ordered=group.flatMap(ref=>ref.origin.kind==="file"?[{ref,c:ref.origin.citation}]:[]).sort((x,y)=>x.c.part-y.c.part);
        let cache=new Map<number,Passage>();
        for(const {ref,c} of ordered){
          if(!valid()||c.version!==o.citation.version||c.id!==o.citation.id||ref.role!=="file")throw obsolete();
          if(!cache.has(c.part)){
            const page=await files.read(project,c,Math.min(64,ordered.at(-1)!.c.part-c.part+1),folder);
            if(page.source.id!==c.id||page.source.version!==c.version||page.source.state!=="ready")throw obsolete();
            const scope=files.catalog.get(project),rel=page.source.name, stamp=checkFile(scope,rel).stamp;
            checks.push(()=>checkFile(scope,rel,stamp).stamp===stamp);
            cache=new Map(page.passages.map(p=>[p.part,p]));
          }
          const p=cache.get(c.part);
          if(!p||p.limited||!matches(ref,paragraph(p))||ref.origin.kind!=="file"||ref.origin.locator!==p.locator)throw obsolete();
          atoms.set(ref.id,{...ref,text:paragraph(p)});
        }
        deps.push(o.citation);
      } else {
        const ref=group[0];
        if(!valid()||ref.role!=="declaration"||!matches(ref,o.statement))throw obsolete();
        atoms.set(ref.id,{...ref,text:o.statement});
      }
    }
    // A single session's current() already rechecks signal, grant, exclusion and file identity.
    // Once any check fails the snapshot stays invalid, even if the destination comes back.
    let live=true;
    const current=singleSession??(()=>{
      try { live=live&&valid()&&checks.every(check=>check()); } catch { live=false; }
      return live;
    });
    if(deps.length)await files.validate(project,deps,folder);
    if(!current()||refs.some(r=>!atoms.has(r.id)&&(!skipMissingTurns||r.origin.kind!=="session")))throw obsolete();
    return {atoms,current,dependencies:deps};
  }
}
