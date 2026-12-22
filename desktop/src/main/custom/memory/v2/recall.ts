import {
  MAX_EVIDENCE, MAX_MEMORY, MAX_MEMORY_BASIS, validContext, validProjectReply,
  type MemoryRow, type MemoryView, type ProjectMemory,
} from "../../../../../../src/project-context";
import type { Citation, LocalEvidence } from "../../../../shared/projects";
import { datePriority, handoffPriority, matchBonus, overviewPriority, recallQuery, type RecallQuery } from "./recall-query";
import { bigrams, exactKeys } from "../lexical";
import { sha } from "../paths";
import type { Authorization } from "../catalog";
import { type Access, type Atom, type Event, type SourceRef, originKey, partition, spaceKey } from "./contracts";
import { safeMemoryText } from "./conversations";
import { scopedReply } from "./communication";
import { checkClaim } from "./extract";
import type { Sources } from "./sources";
import { obsolete } from "./sqlite";

type Link=NonNullable<LocalEvidence["memoryV2"]>;
type Entry={
  link:Link; title:string; at:number; text?:string; state:MemoryRow["state"]; conflict?:boolean;
  calendar?:boolean; quotedEvent?:string;
  refs:SourceRef[]; priority:number; role?:MemoryRow["role"]; handoff?:"pending"|"timeline"; score?:number; pageEvents?:string[];
};
type RecordRow={
  item:Omit<MemoryRow,"ref">;link:Link;at:number;paragraph?:string;handoff?:Entry["handoff"];declaredBy?:string;
  /** Local provenance to compare a verified original with a file already packed for this turn. */
  originalFile?:Citation;
  revisionLink?:Link|null;
  /** Same local source can supply this entire sentence. Never infer this from wording alone. */
  alsoIn?:{id:string;defer:boolean};
};
const pendingTitle="有修订待复核，现状需核实 · ";
const evidenceTitle="引用此记录的页面有修订待复核 · ";
// A related heading or identical wording alone cannot propagate a warning.
const pageClaim=(r:Entry)=>r.pageEvents?.length?
  JSON.stringify([r.state,r.text,[...r.pageEvents].sort()]):undefined;
// Equal wording cannot identify a message, its speaker or a group of
// passages. A merged page can also cover its explicitly cited event, but
// only for the same statement and state, never an independent repetition.
function repeatedClaim(seen:Set<string>,r:Entry){
  if(!r.text)return false;
  const key=JSON.stringify([r.state,r.text,r.refs.map(ref=>ref.role+":"+ref.id).sort()]);
  const cited=(id:string)=>JSON.stringify([r.state,r.text,id]);
  if(seen.has(key)||r.link.kind==="event"&&seen.has(cited(r.link.id)))return true;
  seen.add(key);
  if(r.pageEvents&&r.refs.length>1)for(const id of r.pageEvents)seen.add(cited(id));
  return false;
}
// Use the actual supporting roles locally. A merged entry may have several
// user messages and no displayable speaker or date.
const wording=(r:Entry)=>r.text&&JSON.stringify([
  r.state,r.text,[...new Set(r.refs.map(ref=>ref.role))].sort(),
]);
// Repetitions from independent messages are still evidence. At either
// cutoff, spend space on each speaker and state before extra copies.
// A reserved row counts toward representation but never loses its place.
function distinctFirst<T>(rows:T[],key:(row:T)=>string|undefined,reserved:(row:T)=>boolean,later?:Set<T>){
  const seen=new Set<string>(),first:T[]=[],more:T[]=[];
  for(const row of rows){
    const text=key(row);
    if((later?.has(row)||text&&seen.has(text))&&!reserved(row))more.push(row);
    else {
      first.push(row);
      if(text)seen.add(text);
    }
  }
  return first.concat(more);
}
export type AuditRow={id:string;kind:string;version?:number;score?:number;priority?:number;rank?:number;reason:string;ref?:string;bytes?:number;limit?:number;excerpt?:string};
export type Selection={audit?:AuditRow[];records:RecordRow[];partial:boolean;dependencies:Citation[];preferences?:string[]};
const size=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
// Graph lookups validate every requested ID, and may throw on a missing row.
// Deduplicate only within one synchronous read, then restore evidence order.
function grouped<T extends {id:string}>(groups:string[][],load:(ids:string[])=>T[]) {
  const ids=[...new Set(groups.flat())];
  const table=new Map((ids.length?load(ids):[]).map(row=>[row.id,row]));
  return groups.map(group=>group.map(id=>table.get(id)!));
}
const currentTitle=(r:SourceRef)=>r.role==="user"?"用户原话":r.role==="tool"?"本机执行回执":
  r.role==="file"?"文件原文":r.role==="declaration"?"用户声明":"助手答复";
const raw=(r:SourceRef,kind:"recent"|"source",superseded=false):Entry=>({
  link:{kind,id:r.id},title:currentTitle(r),at:r.at,role:r.role,refs:[r],priority:r.role==="user"?70:r.role==="tool"?55:20,
  state:superseded?"superseded":r.outcome??"unverified",
});

const sentencesOf=(text:string)=>text.split(/(?<=[。！？!?])|(?<=\.)\s+|\n+/u).map(s=>s.trim());
const verbatim=(text:string,original:string)=>text===original||
  sentencesOf(original).includes(text);

/** Order only verified, admitted statements. A current instruction can give
 * us a subject that the question omits. Use one hop across distinct messages
 * for that subject. No extra source is read or granted as a result. */
function bySubject(records:RecordRow[],intent:RecallQuery,support:Map<RecordRow,string[]>,atoms:Map<string,Atom>){
  if(intent.exact)return records;
  const scores=new Map<RecordRow,number>();
  const users=records.flatMap(row=>{
    const ids=support.get(row);
    if(ids?.length!==1||row.item.state==="superseded")return [];
    // A topic can be a single verbatim sentence from a longer message.
    // Check its origin locally. Ranking it does not assign the author of the
    // message to a generated title or the rest of the page.
    const atom=atoms.get(ids[0]);
    if(atom?.role!=="user")return [];
    const text=row.item.excerpt;
    if(!verbatim(text,atom.text))return [];
    return [{row,id:ids[0],match:intent.topic(text),terms:new Set(bigrams(text))}];
  });
  const hits=users.filter(u=>u.match).sort((a,b)=>b.match-a.match).slice(0,3);
  if(!hits.length)return records;
  for(const u of users){
    if(u.match){scores.set(u.row,10+u.match);continue;}
    let shared=0;
    for(const h of hits)if(h.id!==u.id){
      let n=0;
      for(const term of h.terms)if(u.terms.has(term))n++;
      shared=Math.max(shared,n);
    }
    scores.set(u.row,Math.min(shared,9));
  }
  return [...records].sort((a,b)=>(scores.get(b)??0)-(scores.get(a)??0));
}

/** A summary can lose a condition or change who said what. Only consider intact
 * short originals already reopened for an eligible entry. Do not fetch adjacent
 * messages, restore a held sibling, or inherit the summary's state or date. */
function shortOriginal(ref:SourceRef,body:string):RecordRow|undefined {
  if(ref.role!=="file"&&ref.role!=="user"&&ref.role!=="assistant")return;
  if(ref.role==="user"&&scopedReply(body))return;
  if(Buffer.byteLength(body)>780||!safeMemoryText(body,360)||/\[R\d+\]/i.test(body))return;
  try{if(checkClaim(body,"observation",body))return;}catch{return;}
  return {at:ref.at,link:{kind:"source",id:ref.id},
    ...(ref.origin.kind==="file"?{originalFile:ref.origin.citation}:{}),item:{
    kind:"source",title:currentTitle(ref),role:ref.role,excerpt:body,state:"unverified",
    ...(ref.origin.kind==="session"?{asOf:new Date(ref.at).toISOString()}:{}),
  }};
}

/** Bound to one desktop turn. No persisted summaries are trusted without all their live originals. */
export class Recall {
  readonly excluded;
  readonly stamp:string;
  private a?:Access;
  private revision:number;
  private checks:(()=>boolean)[]=[];
  private preferences:string[];
  private engaged=false;
  private expired=false;
  constructor(readonly sources:Sources,readonly auth:Authorization,current:()=>boolean,preferences:string[]=[]) {
    this.excluded=sources.graph.exclusions(partition(auth));
    const a=this.a=sources.queue.access(auth,current);
    this.revision=a?sources.queue.scope(a.key)!.revision:0;
    this.preferences=a?.policy.read&&a.policy.share&&!auth.folder?preferences:[];
    // Appending a normal turn must not force a new handoff. Corrections and revocations must.
    this.stamp=sha(JSON.stringify([a?.generation,this.excluded.stamp,this.preferences]));
  }
  get enabled(){return !!this.a?.policy.read;}
  valid(){
    // A failed check ends this turn's authorization. Reconnecting requires a fresh selection.
    if(!this.expired)this.expired=!this.current();
    return !this.expired;
  }
  private current(){
    try {
      const {queue,graph}=this.sources;
      if(this.a) {
        if(!queue.valid(this.a,"manage",this.engaged?this.revision:undefined))return false;
      }else if(queue.scope(spaceKey(partition(this.auth)))?.grantHash===sha(this.auth.id))return false;
      return graph.exclusions(partition(this.auth)).stamp===this.excluded.stamp&&this.checks.every(f=>f());
    }catch{return false;}
  }
  private event(k:string,e:Event,refs=this.sources.graph.sources(k,e.sources)):Entry {
    const declaration=refs.length===1&&refs[0].role==="declaration";
    return {link:{kind:declaration?"declaration":"event",id:e.id},title:declaration?"用户声明":"工作事件",
      at:e.at,text:e.text,state:e.replaced||e.archived?"superseded":e.state,refs,role:refs.length===1?refs[0].role:undefined,
      priority:e.replaced||e.archived?0:declaration?95:e.state==="failure"?48:e.state==="requirement"?46:30};
  }
  private basis(k:string,link:Link) {
    const g=this.sources.graph;
    if(link.kind==="source")throw obsolete();
    if(link.kind==="recent")return [raw(g.sources(k,[link.id])[0],"source")];
    const page=link.version?g.page(k,link.id,link.version):undefined;
    if(link.version&&(!page||page.review||page.kind!==link.kind))throw obsolete();
    const events=g.events(k,page?.events??[link.id]);
    if(events.some(e=>e.review))throw obsolete();
    const refs=g.sources(k,[...new Set(events.flatMap(e=>e.sources))]);
    return refs.map(r=>raw(r,"source",events.some(e=>(e.replaced||e.archived)&&e.sources.includes(r.id))));
  }
  private choices(k:string,intent:RecallQuery,exclude:string,view?:MemoryView,link?:Link,expand=false,audit?:AuditRow[]) {
    const {graph:g,db}=this.sources,rows:Entry[]=[];
    if(view==="basis"){
      if(!link)throw obsolete();
      // A full-read basis request asks for the intact original, including caveats.
      // Indicate that the rest of a shared passage has not all been adopted.
      const basis=this.basis(k,link);
      const withheld=g.withheldSources(k,basis.map(r=>r.link.id));
      for(const r of basis)if(withheld.has(r.link.id)&&r.state!=="superseded")
        r.title="含待复核或历史内容 · "+r.title;
      return {rows:basis,partial:basis.some(r=>withheld.has(r.link.id)&&r.state!=="superseded"),
        drafts:{targets:new Map(),partial:false}};
    }
    const {query,hashes,exact}=intent;
    const unfinished=g.hasPendingWork(k,exclude);
    let partial=unfinished;
    if(view!=="events") {
      const pages=g.pages(k,false,201,{query});
      if(pages.length>200)partial=true;
      const candidates=pages.slice(0,200).filter(
        (p):p is typeof p & {kind:Exclude<typeof p.kind,"preference">}=>p.kind!=="preference",
      );
      const events=grouped(candidates.map(p=>p.events),ids=>g.events(k,ids));
      const eligible=candidates.flatMap((p,i)=>{
        if(events[i].some(e=>e.review||e.replaced)){partial=true;return [];}
        const event=events[i].length===1?events[i][0]:undefined;
        const quotedEvent=event&&!event.archived&&!p.conflict&&event.state===p.state&&event.text===p.text?
          event.id:undefined;
        return [{p,ids:[...new Set(events[i].flatMap(e=>e.sources))],quotedEvent}];
      });
      const sources=grouped(eligible.map(row=>row.ids),ids=>g.sources(k,ids));
      for(const [i,{p,quotedEvent}] of eligible.entries()){
        rows.push({link:{kind:p.kind,id:p.id,version:p.version},title:p.title,at:p.evidenceAt,
          pageEvents:p.events,quotedEvent,
          text:p.text,state:p.state,conflict:p.conflict,priority:p.kind==="overview"?overviewPriority:p.conflict?80:50,refs:sources[i]});
      }
    }
    const eligible=(r:Entry)=>!r.refs.some(s=>this.excluded.has(s)||r.state!=="superseded"&&this.excluded.corrected(s));
    if(view!=="topics"){
      // Imported history stays private until extraction. Only recent, directly contributed turns may bridge the gap.
      const pending=db.all<{data:string}>(`SELECT data FROM sources WHERE k=? AND processed=0 AND origin LIKE 's:%'
        AND batch IS NULL AND origin!=? ORDER BY EXISTS(SELECT 1 FROM json_each(sources.data,'$.keys')
        WHERE value IN (SELECT value FROM json_each(?))) DESC,at DESC,rowid DESC LIMIT 25`,k,"s:"+exclude,JSON.stringify(hashes));
      for(const r of pending.slice(0,24))rows.push(raw(JSON.parse(r.data),"recent"));
      if(pending.length>24)partial=true;
      // Keep one eligible increment in contention even with hundreds of older summaries.
      // The ordinary grant, freshness, source, relevance and byte checks below still apply.
      const increments=new Set<string>();
      if(!view&&unfinished)for(const e of g.recentEvents(k,24,{pending:true,query,exclude})){
        const r=this.event(k,e);
        if(r.link.kind==="declaration"||!eligible(r))continue;
        rows.push({...r,handoff:"pending"});
        increments.add(e.id);
        if(increments.size===2)break; // One fallback if the first original is missing.
      }
      const events=g.recentEvents(k,201,{archive:view==="events",query,exclude});
      if(events.length>200)partial=true;
      const selected=events.slice(0,200).filter(e=>!increments.has(e.id));
      const sources=grouped(selected.map(e=>e.sources),ids=>g.sources(k,ids));
      // Consolidation consumes the whole batch, including events left only on
      // the timeline. Use the same two verification slots, pending work first.
      // A draft cannot reserve its target a place in the selected set. Even
      // if the page misses the cutoff, its independently valid event counts.
      let slots=view?0:2-increments.size;
      const oldestPage=rows.reduce((at,r)=>r.link.version!==undefined?Math.min(at,r.at):at,Infinity);
      for(const [i,e] of selected.entries()){
        const r=this.event(k,e,sources[i]);
        if(slots>0&&e.timelineOnly&&r.at>oldestPage&&r.state==="requirement"&&r.link.kind==="event"&&
          r.refs.some(s=>s.role==="user")&&eligible(r)){
          r.handoff="timeline";
          slots--;
        }
        rows.push(r);
      }
    }
    const hits=new Map<string,{event:Entry;score:number;page?:Entry}>();
    for(const r of rows){
      const score=intent.match(r.title+" "+(r.text??""));
      // A source can support many summaries. An ID visible in the actual
      // entry beats one that might be hidden elsewhere in the same message.
      const bonus=!exact?0:score?1000:r.refs.some(ref=>ref.keys?.some(k=>hashes.includes(k)))?500:0;
      r.score=bonus+matchBonus(score)+(view?(r.state==="superseded"?-1:0):r.priority);
      // Do this before the bounded verification pass. Many overviews may be
      // derived from a single turn. A literal hit in another turn is useful
      // even if its full original is ineligible for automatic expansion.
      if(!view&&!exact&&!r.handoff&&r.link.kind==="event"&&r.state!=="superseded"&&r.text){
        const matches=score?intent.topic(r.text):0;
        const suggested=intent.proposal&&r.role==="assistant"&&r.state==="proposal";
        if(matches||suggested)hits.set(r.link.id,{event:r,score:handoffPriority+matchBonus(matches)});
      }
    }
    // Publishing a verbatim topic must not make the underlying hit disappear
    // before verification. Prefer its strongest versioned route, never a
    // paraphrase, a mixed page or the same sentence from a different event.
    if(hits.size)for(const page of rows){
      if(page.pageEvents?.length!==1)continue;
      const hit=hits.get(page.pageEvents[0]);
      if(hit&&page.text===hit.event.text&&page.state===hit.event.state&&eligible(page)&&
        (!hit.page||page.score!>hit.page.score!))hit.page=page;
    }
    for(const {event,page,score} of hits.values()){
      const target=page??event;
      target.score=Math.max(target.score!,score);
    }
    const ordered=rows.map(r=>({r,score:r.score!+(r.handoff?handoffPriority-r.priority:0)}));
    const current=(r:Entry)=>r.refs.some(s=>s.origin.kind==="session"&&s.origin.key===exclude);
    const byScore=(a:typeof ordered[number],b:typeof ordered[number])=>b.score-a.score||b.r.at-a.r.at;
    const candidates=ordered.filter(({r})=>r.link.version&&eligible(r)&&!current(r)).sort(byScore);
    const drafts=g.pendingRevisions(k,exclude,candidates.map(({r})=>r.link.id));
    if(drafts.partial)partial=true;
    if(!view&&drafts.targets.size){
      // Before the 24-row cut, let an actual target accompany its otherwise
      // identical overview. The revision must still be verified below.
      const scores=new Map<string,number>();
      for(const {r,score} of ordered){
        const key=pageClaim(r);
        if(key)scores.set(key,Math.max(score,scores.get(key)??0));
      }
      for(const entry of ordered)if(drafts.targets.has(entry.r.link.id)){
        const key=pageClaim(entry.r);
        if(key)entry.score=scores.get(key)!+1;
      }
    }
    ordered.sort(byScore);
    const seen=new Set<string>();
    const reserved=(r:Entry)=>!!(r.conflict||r.handoff||drafts.targets.has(r.link.id));
    const admitted=ordered.flatMap(({r})=>{
      if(current(r))return [];
      if(!eligible(r)){partial=true;return [];}
      if(!view&&!reserved(r)&&repeatedClaim(seen,r))return [];
      return [r];
    });
    if(admitted.length>24)partial=true;
    const selected=(view?admitted:distinctFirst(admitted,wording,reserved)).slice(0,24);
    // A reviewed page can cover a newer, public event without publishing
    // the proposed replacement. Reserve at most one slot for such an event
    // from the ordinary ranked results. Never look up an event via a draft.
    if(!view&&selected.length===24&&drafts.targets.size){
      const drop=selected.findLastIndex(r=>r.score===r.priority&&!r.handoff&&!r.conflict&&
        r.link.kind!=="recent"&&r.link.kind!=="declaration"&&!drafts.targets.has(r.link.id));
      if(drop>=0)for(const old of selected){
        const basis=drafts.targets.get(old.link.id);
        if(!basis)continue;
        const ids=new Set(basis.flatMap(b=>b.increments));
        const next=ordered.find(({r})=>r.link.kind==="event"&&ids.has(r.link.id)&&
          r.at>=old.at&&!old.pageEvents?.includes(r.link.id)&&eligible(r));
        if(!next||selected.includes(next.r))continue;
        selected.splice(drop,1,next.r);
        partial=true;
        break;
      }
    }
    const day=expand&&intent.day;
    if(day){
      // Reuse up to two of the 24 verification slots. Only a plain, unmatched
      // overview can give way; preserve handoffs, conflicts and revision pairs.
      const candidates=rows.filter(r=>r.link.kind==="event"&&!r.handoff&&r.state!=="superseded"&&
        (r.score===r.priority||hits.has(r.link.id))&&r.refs.length===1&&day(r.refs[0])&&!current(r)&&eligible(r));
      const match=(r:Entry)=>hits.get(r.link.id)?.score??0;
      candidates.sort((a,b)=>match(b)-match(a)||Number(b.state==="observation")-Number(a.state==="observation"));
      for(const r of candidates.slice(0,2)){
        if(!selected.includes(r)){
          // The page may have taken this very event's place. A different
          // quote, a rewrite or a multi-event page cannot borrow its date.
          const page=selected.find(p=>p.pageEvents?.length===1&&p.pageEvents[0]===r.link.id&&
            p.state===r.state&&p.text===r.text);
          if(page){page.calendar=true;continue;}
          if(selected.length<24)continue;
          const drop=selected.findLastIndex(s=>s.link.kind==="overview"&&!s.conflict&&
            s.score===s.priority&&!drafts.targets.has(s.link.id));
          if(drop<0)continue;
          selected.splice(drop,1);
          selected.push(r);
          partial=true;
        }
        r.calendar=true;
      }
    }
    if(audit){
      const keep=new Set(selected),allowed=new Set(admitted);
      ordered.forEach(({r,score},i)=>audit.push({...r.link,priority:r.priority,score,rank:i+1,
        reason:current(r)?"current":!eligible(r)?"excluded":!allowed.has(r)?"duplicate":!keep.has(r)?"rank":"verify"}));
    }
    return {rows:selected,partial,drafts};
  }

  async select(query:string,exclude:string,signal:AbortSignal,view?:MemoryView,link?:Link,
    includeOriginals=false,withoutFiles=false,audit?:AuditRow[]):Promise<Selection> {
    const a=this.a;
    if(!a||!this.enabled||view&&a.auth.level!=="full")throw obsolete();
    this.engaged=true;
    if(!this.valid())throw obsolete();
    const expand=includeOriginals&&!view&&a.auth.level==="full";
    const intent=recallQuery(query);
    const {rows:allRows,partial,drafts}=this.choices(a.key,intent,exclude,view,link,expand,audit);
    // Exclude the whole claim before opening any evidence, including mixed-source pages.
    const rows=withoutFiles?allRows.filter(r=>r.refs.every(ref=>ref.origin.kind!=="file")):allRows;
    if(audit){
      const kept=new Set(rows.map(r=>r.link.id));
      for(const entry of audit)if(entry.reason==="verify")entry.reason=kept.has(entry.id)?"verification_or_relevance":"without_files";
    }
    const selection:Selection={records:[],partial,dependencies:[],...(audit?{audit}:{})};
    if(!view&&this.preferences.length)selection.preferences=this.preferences.slice(0,6);
    const groups=new Map<string,Map<string,SourceRef>>();
    for(const r of rows)for(const ref of r.refs){
      const name=originKey(ref);
      if(!groups.has(name)){
        if(groups.size>=24){selection.partial=true;continue;}
        groups.set(name,new Map());
      }
      groups.get(name)!.set(ref.id,ref);
    }
    // A missing session must not take out a different, independently sourced entry.
    const atoms=new Map<string,Atom>();
    const tasks=[...groups.values()];
    const read=async()=>{
      while(tasks.length){
        const refs=[...tasks.shift()!.values()];
        signal.throwIfAborted();
        try {
          const data=await this.sources.recallGroup(a,refs,signal);
          for(const [id,value] of data.atoms)atoms.set(id,value);
          this.checks.push(data.current);
          selection.dependencies.push(...data.dependencies);
        }catch{
          signal.throwIfAborted();
          selection.partial=true;
        }
      }
    };
    await Promise.all(Array.from({length:Math.min(3,tasks.length)},read));
    if(!this.valid())throw obsolete();
    // Promote one verified event. A failed look-up must not suppress an
    // independently sourced overview with the same text or the fallback.
    const verified=(r:Entry)=>r.refs.length>0&&r.refs.every(ref=>atoms.has(ref.id));
    const next=rows.find(r=>r.handoff==="pending"&&verified(r))??rows.find(r=>r.handoff==="timeline"&&verified(r));
    // Reopen and check the exact message before retaining any date boost.
    // Never reward a paraphrase or a clause taken out of its sentence.
    const dated=rows.filter(r=>r.calendar&&verified(r)&&verbatim(r.text!,atoms.get(r.refs[0].id)!.text));
    const hit=dated.sort((a,b)=>intent.match(b.text!)-intent.match(a.text!)||
      Number(b.state==="observation")-Number(a.state==="observation"))[0];
    if(next)next.score!+=handoffPriority-next.priority;
    if(hit)hit.score=Math.max(hit.score!,datePriority);
    if(next||hit)rows.sort((x,y)=>y.score!-x.score!||y.at-x.at);
    const seen=new Set<string>();
    const originals=new Map<string,{row:RecordRow;score:number;via:RecordRow}>();
    const support=new Map<RecordRow,string[]>();
    const claimsByRow=new Map<RecordRow,string>();
    const incomplete=new Set<RecordRow>();
    const inspecting=view==="events"||view==="topics";
    let anchor:RecordRow|undefined,anchorScore=0;
    for(const r of rows){
      const excerpt=r.text??atoms.get(r.refs[0].id)?.text;
      if(!r.refs.length||r.refs.some(ref=>!atoms.has(ref.id))||!safeMemoryText(r.title,160)||!safeMemoryText(excerpt,4000)){
        selection.partial=true;continue;
      }
      if(!view&&r.link.kind==="recent"&&r.role==="user"&&scopedReply(excerpt)){
        selection.partial=true;continue;
      }
      // A file's index time cannot date its contents. The newest observation
      // cannot anchor "today" in a different message on a merged page, either.
      // Keep the latest time locally for ordering, invalidation and receipts.
      const fromFile=r.refs.some(s=>s.origin.kind==="file");
      const paragraph=fromFile&&r.refs.length===1?r.refs[0].id:undefined;
      if(!view&&!r.conflict&&!drafts.targets.has(r.link.id)&&repeatedClaim(seen,r))continue;
      // If the whole page body is one verified original, retain its speaker.
      // A summary's wording cannot be attributed to the original author.
      const single=r.refs.length===1?r.refs[0]:undefined;
      const role=r.role??(single&&atoms.get(single.id)!.text===excerpt?single.role:undefined);
      const item:Omit<MemoryRow,"ref">={kind:r.link.kind,title:r.title,excerpt,state:r.state,
        ...(!fromFile&&r.refs.length===1?{asOf:new Date(r.refs[0].at).toISOString()}:{}),
        ...(r.conflict?{conflict:true}:{}),...(role?{role}:{})};
      const record={item,link:r.link,at:r.at,handoff:r===next?r.handoff:undefined,paragraph};
      selection.records.push(record);
      if(!view&&r.text)claimsByRow.set(record,wording(r)!);
      if(expand||inspecting)support.set(record,r.refs.map(ref=>ref.id));
      if(expand&&r.text&&r.state!=="superseded"&&!r.conflict){
        // A topic title can identify its supporting messages. Generic role labels cannot.
        const match=intent.topic(r.link.version?r.title+" "+r.text:r.text);
        if(match>anchorScore){anchor=record;anchorScore=match;}
        for(const ref of r.refs){
          if(originals.has(ref.id)||this.excluded.undo(ref))continue;
          const body=atoms.get(ref.id)!.text;
          if(ref.role==="file"&&r.refs.length===1&&body===excerpt)continue;
          const source=shortOriginal(ref,body);
          if(!source)continue;
          const score=ref.role==="file"?intent.match(body):intent.topic(body);
          if(ref.origin.kind==="session"&&!intent.resume&&!match&&!score)continue;
          originals.set(ref.id,{row:source,score,via:record});
        }
      }
    }
    // The first eligible requirement can be only one sentence of a turn.
    // Its source may be withheld even for a query with no lexical match.
    const turn=expand&&next?.role==="user"&&next.refs.length===1&&next.state==="requirement"&&
      next.text&&next.text!==atoms.get(next.refs[0].id)?.text?next.refs[0]:undefined;
    const idsToCheck=new Set(originals.keys());
    if(turn)idsToCheck.add(turn.id);
    if(hit)idsToCheck.add(hit.refs[0].id);
    // Looking the same event up again cannot make it complete. Preserve
    // the signal without including any hidden content or extra read grant.
    if(inspecting)for(const ids of support.values())for(const id of ids)idsToCheck.add(id);
    const withheld=this.sources.graph.withheldOriginals(a.key,[...idsToCheck]);
    if(withheld.size){
      selection.partial=true;
      for(const [record,ids] of support){
        if(ids.some(id=>withheld.has(id)&&atoms.get(id)?.text!==record.item.excerpt))incomplete.add(record);
      }
    }
    if(expand&&(originals.size||withheld.size)){
      const records=selection.records;
      const keep=records.filter(r=>["recent","declaration"].includes(r.item.kind)||r.item.conflict||r.handoff);
      const first=records.find(r=>r.item.kind==="overview"&&!keep.includes(r));
      if(first)keep.push(first);
      // A second independent observation from the same message can qualify
      // the requirement. Only reorder already visible, literal events. A
      // proposed page, held event or adjacent message cannot supply a row.
      if(turn&&withheld.has(turn.id)){
        const sentences=sentencesOf(atoms.get(turn.id)!.text);
        const at=sentences.findIndex(s=>s===next?.text);
        if(at>=0)for(const text of [sentences[at+1],sentences[at-1]]){
          const observation=records.find(row=>row.link.kind==="event"&&row.item.role==="user"&&
            row.item.state==="observation"&&row.item.excerpt===text&&support.get(row)?.[0]===turn.id);
          if(observation){keep.push(observation);break;}
        }
      }
      // Allocate scarce space across distinct sources before adding near-duplicate
      // paraphrases. A query can match an omitted clause in the intact original.
      const ranked=[...originals.values()].sort((x,y)=>y.score-x.score||y.row.at-x.row.at);
      let fileBytes=1100,unmatched=0;
      for(const {row:original,score,via} of ranked){
        if(withheld.has(original.link.id))continue;
        if(score>anchorScore){anchor=via;anchorScore=score;}
        // A generic handoff should never expand the entire candidate list.
        if(intent.resume&&original.item.role!=="file"&&!score){
          if(++unmatched>4){selection.partial=true;continue;}
          anchor??=via;
        }
        const literal=records.find(r=>{
          const ids=support.get(r);
          return ids?.length===1&&ids[0]===original.link.id&&r.item.excerpt===original.item.excerpt&&
            r.item.role===original.item.role&&r.item.asOf===original.item.asOf;
        });
        if(literal){
          // A verbatim answer from another role might otherwise be sorted
          // behind many versions of the same user's summary.
          if(original.item.role!=="file"&&!keep.includes(literal))keep.push(literal);
          continue;
        }
        if(original.item.role==="file"){
          const cost=size(original.item)+22;
          if(cost>fileBytes)continue;
          fileBytes-=cost;
        }
        keep.push(original);
      }
      // A stack of near-identical summaries of the same passage can otherwise
      // crowd out the only trace of an earlier condition in another session.
      // Preserve the leading anchors and all exact-ID matches. Reorder only the
      // remainder, never silently dropping a less common version of a fact.
      const ids=(r:RecordRow)=>support.get(r)??[r.link.id];
      const covered=new Set(keep.flatMap(ids)),repeated:RecordRow[]=[];
      for(const row of bySubject(records,intent,support,atoms)){
        if(keep.includes(row))continue;
        const refs=ids(row);
        if(refs.every(id=>covered.has(id)))repeated.push(row);
        else {
          keep.push(row);
          refs.forEach(id=>covered.add(id));
        }
      }
      if(repeated.length&&!intent.exact){
        const fallback=new Map(keep.flatMap(r=>r.link.kind==="source"?
          [[r.link.id,new Set(sentencesOf(r.item.excerpt))] as const]:[]));
        for(const row of records){
          const refs=support.get(row);
          if(refs?.length===1&&fallback.get(refs[0])?.has(row.item.excerpt)&&
            (row.item.state==="observation"||row.item.state==="requirement"))
            row.alsoIn={id:refs[0],defer:row!==anchor&&repeated.includes(row)};
        }
      }
      selection.records=[...keep,...repeated];
    }
    const later=new Set<RecordRow>();
    if(hit){
      // A dated hit can break a tie between independent repetitions, even
      // after optional originals have reordered them. Do not give it the
      // relevance of another subject or any priority over a handoff.
      const dated=selection.records.find(r=>r.link===hit.link);
      if(dated)for(const [row,key] of claimsByRow){
        if(row===dated||key!==claimsByRow.get(dated))continue;
        if(anchor===row&&anchorScore<=intent.topic(dated.item.excerpt))anchor=dated;
        later.add(row);
      }
    }
    if(view==="basis"&&!selection.records.length)throw obsolete();
    if(view!=="basis"&&query){
      const score=(r:RecordRow)=>intent.match(r.item.title+" "+r.item.excerpt);
      if(view)selection.records=selection.records.filter(r=>score(r)>0);
      if(view||intent.exact)selection.records.sort((x,y)=>score(y)-score(x));
    }
    // Labels are metadata. They must never make an unrelated record match a query.
    for(const row of incomplete)row.item.title="原文有省略 · "+row.item.title;
    const priority=new Set<RecordRow>(),warnings:RecordRow[]=[],updates=new Map<RecordRow,RecordRow>();
    if((originals.size||hit)&&anchor)priority.add(anchor);
    if(drafts.targets.size){
      const check=await this.sources.checkRevisions(a,drafts,selection.records.map(r=>r.link.id),atoms,signal);
      this.checks.push(...check.checks);
      selection.dependencies.push(...check.dependencies);
      if(!this.valid())throw obsolete();
      const warned=new Map<string,RecordRow>(),claims=new Map<string,RecordRow>();
      const evidence=new Set<string>();
      const keys=new Set(intent.keys);
      if(!view&&check.verified.size){
        // A generic resume fallback has no subject match. Let the verified
        // revision lead, retaining the ordinary handoff protections below.
        if(anchor&&!anchorScore)priority.delete(anchor);
        // Never let the extra rows displace a statement, current work,
        // conflicting evidence or an exact identifier in the question.
        for(const r of selection.records)if(r.handoff||r.item.conflict||
          r.item.kind==="declaration"||r.item.kind==="recent"||
          keys.size&&exactKeys(r.item.title+" "+r.item.excerpt).some(key=>keys.has(key)))priority.add(r);
      }
      for(const r of selection.records)if(check.verified.has(r.link.id)){
        r.item.title=pendingTitle+r.item.title;
        const entry=rows.find(entry=>entry.link.id===r.link.id)!;
        const prior=entry.pageEvents,key=pageClaim(entry);
        if(key)claims.set(key,r);
        if(prior?.length===1)warned.set(prior[0],r);
        if(!view)warnings.push(r);
        // Put one independently eligible update next to the warning before
        // spending the packet on optional originals. Never fetch a new entry
        // from a draft or promote its wording, title or inferred status.
        if(!view&&prior){
          // A verified revision concerns the page. Its original assertions
          // remain readable with their own speakers, dates and states.
          for(const id of prior)evidence.add(id);
          const increments=check.verified.get(r.link.id)!;
          // A published verbatim page can have displaced the public event.
          // Bind its exact version, never a rewrite or a matching sentence.
          const needed=increments.filter(id=>!prior.includes(id));
          const eligible=(s:RecordRow)=>s.item.state!=="superseded"&&s.at>=r.at;
          const update=selection.records.find(s=>(s.link.kind==="event"||s.link.kind==="declaration")&&
            eligible(s)&&needed.includes(s.link.id))??selection.records.find(s=>s.link.version&&eligible(s)&&
              !check.verified.has(s.link.id)&&rows.some(e=>e.link===s.link&&e.quotedEvent&&needed.includes(e.quotedEvent)));
          if(needed.length)r.revisionLink=update?.link??null;
          if(update){
            updates.set(r,update);
            // If both rows survived, keep an ordinary handoff in reading
            // order. A specific identifier still gets its own priority.
            if(update.handoff==="timeline"&&!keys.size&&priority.delete(update))priority.add(r);
          }
        }
      }
      if(claims.size)selection.records=selection.records.filter(r=>{
        if(!r.link.version||check.verified.has(r.link.id))return true;
        const entry=rows.find(entry=>entry.link.id===r.link.id)!;
        const key=pageClaim(entry),page=key&&claims.get(key);
        if(!page){
          // A verbatim page can occupy an event's slot. A second summary
          // from the same source does not identify the same assertion.
          if(entry.quotedEvent&&evidence.has(entry.quotedEvent))r.item.title=evidenceTitle+r.item.title;
          return true;
        }
        // Keep explicit topic lookups, an independent conflict or a unique
        // identifier in a second title. Never imply the draft targets both.
        const unique=keys.size&&exactKeys(r.item.title).some(k=>keys.has(k)&&
          !exactKeys(page.item.title+" "+page.item.excerpt).includes(k));
        if(view||r.item.conflict||unique){
          r.item.title="同源条目有修订待复核 · "+r.item.title;
          return true;
        }
        if(priority.delete(r))priority.add(page);
        return false;
      });
      // Don't repeat the same old claim without its warning. Never collapse a
      // different source, a newer event or an explicit timeline lookup.
      if(!view&&evidence.size)selection.records=selection.records.filter(r=>{
        if((r.link.kind!=="event"&&r.link.kind!=="declaration")||!evidence.has(r.link.id))return true;
        const page=!r.handoff&&warned.get(r.link.id);
        if(!page||page.item.excerpt!==r.item.excerpt||page.item.state!==r.item.state){
          r.item.title=evidenceTitle+r.item.title;
          return true;
        }
        if(r.link.kind==="declaration"){
          r.item.title=pendingTitle+r.item.title;
          r.revisionLink=page.revisionLink;
          priority.add(r);
          const update=updates.get(page);
          if(update)updates.set(r,update);
          // Keep the versioned route to the original. Only elide it if
          // this very declaration actually fit in the same handoff.
          if(!page.item.conflict)page.declaredBy=r.link.id;
          return true;
        }
        if(priority.delete(r))priority.add(page);
        return false;
      });
    }
    // Preserve a route to the evidence and any verified warning before spending
    // the shared packet budget on optional originals, even for exact-ID queries.
    if(priority.size||warnings.length||updates.size){
      const ordered=new Set(priority);
      for(const r of [...priority,...warnings,...selection.records]){
        ordered.add(r);
        const update=updates.get(r);
        if(update){
          r.revisionLink=update.link;
          if(selection.records.includes(update))ordered.add(update);
        }
      }
      selection.records=[...ordered];
      for(const r of [...priority,...warnings,...updates.values()])if(r.alsoIn)r.alsoIn.defer=false;
    }
    if(!view){
      const protectedRows=new Set([...priority,...warnings,...updates.keys(),...updates.values()]);
      // Differently worded tails can otherwise spend the entire packet on
      // copies of one claim. Preserve a stronger match inside an original.
      const seen=new Set<string>(),repeats=new Set<string>();
      for(const key of claimsByRow.values()){
        if(seen.has(key))repeats.add(key);
        seen.add(key);
      }
      if(repeats.size&&!intent.exact)for(const {row,via,score} of originals.values()){
        const key=claimsByRow.get(via);
        if(key&&repeats.has(key)&&row.item.role!=="file"&&score<=intent.topic(via.item.excerpt))later.add(row);
      }
      selection.records=distinctFirst(selection.records,r=>claimsByRow.get(r),
        r=>!!(r.handoff||r.item.conflict||protectedRows.has(r)),later);
    }
    if(audit)for(const r of selection.records){
      const entry=audit.find(e=>e.id===r.link.id&&e.kind===r.link.kind);
      if(entry)entry.reason="eligible";
      else audit.push({...r.link,reason:"eligible"});
    }
    return selection;
  }
}

/** Statements are indivisible. Never truncate a qualifier, negative or approval condition to fit. */
export function packMemory(data:Selection,ref:(record:RecordRow)=>string,view?:MemoryView,budget=MAX_MEMORY,
  files?:ReadonlyMap<string,string>){
  const value:ProjectMemory={items:[],partial:data.partial},refs:LocalEvidence[]=[];
  const limit=view?MAX_MEMORY_BASIS:Math.min(budget,MAX_MEMORY);
  for(const text of data.preferences??[]) {
    const next={...value,preferences:[...value.preferences??[],text]};
    if(size(next)>Math.min(920,Math.floor(limit/3))||!safeMemoryText(text,160)||!validContext({items:[],memoryV2:next})){
      value.partial=true;continue;
    }
    value.preferences=next.preferences;
  }
  // Only a complete original that fit in this very packet can stand in for a
  // duplicate sentence. Keep an event anchor for basis and all other states.
  const originals=new Map<string,Set<string>>(),anchors=new Set<string>();
  const sentences=(text:string)=>new Set(text.split(/(?<=[。！？\n])/u).map(s=>s.trim()));
  if(!view&&files)for(const [id,text] of files)originals.set(id,sentences(text));
  const paired=new Map<MemoryRow,Link|null>();
  const sent=new Set<string>(),routes=new Set<string>(),later:RecordRow[]=[];
  for(const group of [data.records,later])for(const record of group){
    const {alsoIn}=record,route=alsoIn&&alsoIn.id+"/"+record.item.state;
    // Preserve a verified drill-down for each source and state. Reorder
    // only after both that link and the full original were actually sent.
    if(!view&&!files?.size&&group!==later&&alsoIn?.defer&&route&&sent.has(alsoIn.id)&&routes.has(route)){
      later.push(record);
      continue;
    }
    const {item,link,at,paragraph,declaredBy,revisionLink}=record;
    const trace=data.audit?.find(e=>e.id===link.id&&e.kind===link.kind);
    if(trace)Object.assign(trace,{reason:"duplicate",limit,bytes:size(item),excerpt:item.excerpt});
    if(!view&&declaredBy&&refs.some(r=>r.memoryV2?.kind==="declaration"&&r.memoryV2.id===declaredBy))continue;
    if(!view&&paragraph&&item.kind==="event"&&item.role==="file"&&item.state==="observation"&&
      !item.conflict&&anchors.has(paragraph)&&originals.get(paragraph)?.has(item.excerpt))continue;
    const row={...item,ref:ref(record)};
    const valid=view==="basis"?validProjectReply("project_overview",{view,items:[row],coverage:"complete"},view):
      size(row)<=MAX_EVIDENCE&&validContext({items:[],memoryV2:{items:[row],partial:false}});
    if(value.items.length>=14||!valid||
      size({...value,items:[...value.items,row]})>limit){
      if(trace)trace.reason=value.items.length>=14?"slots":!valid?"invalid_or_too_long":"budget";
      value.partial=true;continue;
    }
    if(trace){trace.reason="packed";trace.ref=row.ref;}
    value.items.push(row);
    if(link.kind==="source")sent.add(link.id);
    if(route)routes.add(route);
    if(!view&&revisionLink!==undefined)paired.set(row,revisionLink);
    if(!view&&item.kind==="source"&&item.role==="file"&&link.kind==="source")
      originals.set(link.id,sentences(item.excerpt));
    if(paragraph&&item.kind==="event"&&item.state==="observation")anchors.add(paragraph);
    refs.push({ref:row.ref,kind:"memory",memoryV2:link,observedAt:at,digest:sha(item.excerpt),conflict:item.conflict});
  }
  // Selection is not delivery. An unrelated record may contain exactly the
  // same sentence. Change only our own prefix, keeping the same byte length.
  for(const [row,link] of paired){
    if(link&&refs.some(({memoryV2:r})=>r?.kind===link.kind&&r.id===link.id&&r.version===link.version))continue;
    value.partial=true;
    row.title=row.title.replace(pendingTitle,"有修订待复核，新记录未附 · ");
  }
  return {value,refs};
}
