import { sha } from "../paths";
import { type Access, type Atom, type Event, type Page, type Partition, type SourceRef, originKey, partition, fileMarks } from "./contracts";
import type { MemoryQueue } from "./queue";
import { lookup } from "./lookup";
import type { MemoryLookup } from "../../../../shared/memory-v2";
import { obsolete } from "./sqlite";

type EventRow = {
  id:string; at:number; body:string; state:Event["state"]; review:number; retired:number; sources:string;
  covered:number; pageSupport:0|1|null;
};
type Stored = {id:string;data:string;processed:number;batch:string|null};
const event = (e:EventRow):Event => ({
  id:e.id,at:e.at,text:e.body,state:e.state,review:!!e.review,replaced:!!e.retired,
  archived:e.covered===1&&e.pageSupport===0,sources:JSON.parse(e.sources),
});
const record = <T>(row:{data:string})=>JSON.parse(row.data) as T;
const markers=(ref:SourceRef)=>{
  const o=ref.origin;
  return [sha("source:"+ref.id),...ref.role==="tool"?[]:[sha("digest:"+ref.digest)],
    ...(o.kind==="file"?o.marks??[]:o.kind==="session"?[sha("turn:"+o.key+":"+o.turn)]:[])];
};
// A withdrawn page retains its provenance, but no longer archives a surviving event
// when consolidation accepts that event without writing a new page. A subsequent
// page gets its own coverage and can genuinely supersede the event.
// Retiring a draft clears its queue flag. Its saved review state still records
// that the draft was never a published page.
const covers=`p.review=0 AND (p.active=1 OR (
  json_extract(p.data,'$.review') IS NOT 1 AND json_extract(p.data,'$._released."'||s.event||'"') IS NULL))`;
// Preserve the three results of the existing archive lookup. Zero means only
// history remains, one means a live page, NULL means no published coverage.
const pageSupport=`(SELECT max(p.active) FROM support s JOIN pages p
  ON p.k=s.k AND p.id=s.page AND p.version=s.version
  WHERE s.k=e.k AND s.event=e.id AND ${covers})`;
const archived=`(e.covered=1 AND ${pageSupport} IS 0)`;
const eventSelect=`SELECT e.*, ${pageSupport} pageSupport, (SELECT json_group_array(source) FROM evidence
  WHERE k=e.k AND event=e.id) sources FROM events e`;
const inSession=`EXISTS(SELECT 1 FROM evidence v JOIN sources s ON s.k=v.k AND s.id=v.source
  WHERE v.k=e.k AND v.event=e.id AND s.origin=?)`;
const currentTargets=`NOT EXISTS(SELECT 1 FROM json_each(p.data,'$.expected') old WHERE NOT EXISTS(
  SELECT 1 FROM pages a WHERE a.k=p.k AND a.id=json_extract(old.value,'$.id')
  AND a.version=json_extract(old.value,'$.version') AND a.active=1 AND a.review=0))`;
type RevisionBasis={refs:string[];increments:string[]};
type RevisionsByPage=Map<string,RevisionBasis[]>;
export type PendingRevisions={
  targets:RevisionsByPage;partial:boolean;limited?:boolean;
  /** For verification only. Includes displaced recent alternatives in original order. */
  alternatives?:RevisionsByPage;
};

/** Relational provenance. Mutators ending in InTransaction must be called within the caller's atomic commit. */
export class Graph {
  constructor(readonly queue:MemoryQueue){}
  get db(){return this.queue.db;}
  exclusions(p:Partition){
    this.db.checkHead();
    const tags=new Set(this.db.all<{tag:string}>("SELECT tag FROM exclusions WHERE project=? AND owner=? AND destination=?",
      p.project,p.owner,p.identity).map(r=>r.tag));
    return {
      stamp:sha(JSON.stringify([...tags].sort())),
      has:(source:SourceRef)=>markers(source).some(tag=>tags.has(tag)),
      corrected:(source:SourceRef)=>markers(source).some(tag=>tags.has(sha("corrected:"+tag))),
      file:(id:string)=>tags.has(sha("file:"+id)),
      legacyFile:(id:string)=>tags.has(sha("file:"+id))||tags.has(sha("v1-file:"+id)),
      session:(key:string)=>tags.has(sha("history:"+key)),
      undo:(ref:SourceRef)=>ref.origin.kind==="session"&&tags.has(sha("undo:"+ref.origin.key+":"+ref.origin.turn)),
      text:(text:string)=>!!tags.size&&[sha("digest:"+sha(text)),...fileMarks(text)]
        .some(t=>tags.has(t)||tags.has(sha("corrected:"+t))),
    };
  }
  correctInTransaction(p:Partition,ref:SourceRef) {
    // These marks prevent rebuilding an old conclusion even after its original disappears.
    // Unlike a deletion they do not prevent explicit inspection of the superseded evidence.
    for(const tag of markers(ref))this.db.run("INSERT OR IGNORE INTO exclusions VALUES(?,?,?,?)",
      p.project,p.owner,p.identity,sha("corrected:"+tag));
  }
  excludeInTransaction(p:Partition,source:SourceRef) {
    const tags=markers(source);
    // V1 has no turn-level filter. Quarantine this history from automatic V1 recall as well.
    if(source.origin.kind==="session")tags.push(sha("history:"+source.origin.key));
    if(source.origin.kind==="file")tags.push(sha("v1-file:"+source.origin.citation.id));
    for(const tag of tags)this.db.run("INSERT OR IGNORE INTO exclusions VALUES(?,?,?,?)",p.project,p.owner,p.identity,tag);
  }
  stored(k:string,id:string){
    const row=this.db.get<Stored>("SELECT * FROM sources WHERE k=? AND id=?",k,id);
    if(row)return record<SourceRef>(row);
  }
  sources(k:string,ids:string[]){
    const byId=new Map(this.db.all<Stored>("SELECT id,data FROM sources WHERE k=? AND id IN (SELECT value FROM json_each(?))",
      k,JSON.stringify(ids)).map(s=>[s.id,record<SourceRef>(s)]));
    return ids.map(id=>{
      const source=byId.get(id);
      if(source?.id!==id)throw obsolete();
      return source;
    });
  }
  events(k:string,ids:string[]){
    const rows=this.db.all<EventRow>(eventSelect+" WHERE e.k=? AND e.id IN (SELECT value FROM json_each(?))",k,JSON.stringify(ids));
    const byId=new Map(rows.map(r=>[r.id,event(r)]));
    return ids.map(id=>{
      const e=byId.get(id);
      if(!e || !e.sources.length)throw obsolete();
      return e;
    });
  }
  /** An active event cannot release the rest of a paragraph held for review or retired. */
  withheldSources(k:string,ids:string[]){
    if(!ids.length)return new Set<string>();
    const rows=this.db.all<{source:string}>(`SELECT DISTINCT v.source FROM evidence v
      JOIN events e ON e.k=v.k AND e.id=v.event WHERE v.k=?
      AND v.source IN (SELECT value FROM json_each(?))
      AND (e.review=1 OR e.retired=1 OR ${archived})`,k,JSON.stringify(ids));
    return new Set(rows.map(r=>r.source));
  }
  /** Automatic originals can arrive through another page or event. Block the source
   * itself, including drafts outside the limited set used for display labels.
   * A separately requested basis still follows the event-level checks above. */
  withheldOriginals(k:string,ids:string[]){
    const held=this.withheldSources(k,ids);
    if(!ids.length)return held;
    const rows=this.db.all<{source:string}>(`WITH held_pages(id,version) AS (
      SELECT id,version FROM pages WHERE k=? AND review=1
      UNION
      SELECT json_extract(t.value,'$.id'),json_extract(t.value,'$.version')
        FROM pages p,json_each(p.data,'$.expected') t
        WHERE p.k=? AND p.review=1 AND ${currentTargets}
    )
    SELECT DISTINCT v.source FROM held_pages h JOIN support s ON s.k=? AND s.page=h.id AND s.version=h.version
      JOIN evidence v ON v.k=s.k AND v.event=s.event WHERE v.source IN (SELECT value FROM json_each(?))`,
      k,k,k,JSON.stringify(ids));
    for(const row of rows)held.add(row.source);
    return held;
  }
  // Report a gap without disclosing unprocessed history, a held event, or the current chat.
  hasPendingWork(k:string,exclude:string){
    const origin="s:"+exclude;
    return !!this.db.get("SELECT 1 FROM sources WHERE k=? AND processed=0 AND origin<>? LIMIT 1",k,origin)||
      !!this.db.get(`SELECT 1 FROM events e WHERE e.k=? AND e.covered=0 AND e.retired=0
        AND NOT ${inSession} LIMIT 1`,k,origin);
  }
  targetsCurrent(k:string,page:Page){
    return (page.expected??[]).every(old=>this.db.get(
      "SELECT 1 FROM pages WHERE k=? AND id=? AND active=1 AND review=0 AND version=?",k,old.id,old.version));
  }
  /** Match the all-targets version check at acceptance. Never expose the proposal's body or title. */
  pendingRevisions(k:string,exclude?:string,candidates?:readonly string[]):PendingRevisions{
    const eligible=`WHERE p.k=? AND p.review=1 AND json_extract(p.data,'$.kind')<>'preference'
      AND ${currentTargets}
      AND NOT EXISTS(SELECT 1 FROM support u WHERE u.k=p.k AND u.page=p.id AND u.version=p.version
        AND EXISTS(SELECT 1 FROM evidence v JOIN sources s ON s.k=v.k AND s.id=v.source
          WHERE v.k=u.k AND v.event=u.event AND s.origin=?))`;
    const fields=`json_extract(p.data,'$.expected') expected,json_extract(p.data,'$.increments') increments,
      (SELECT json_group_array(json_array(u.event,v.source)) FROM support u CROSS JOIN evidence v
        ON v.k=u.k AND v.event=u.event WHERE u.k=p.k AND u.page=p.id AND u.version=p.version) refs`;
    // Reserve the latest draft per candidate in candidate order, counting a merge
    // once. Keep the original 100 as well, so a failed check of a priority draft
    // cannot lose a previously available alternative. Only fetch reference metadata.
    const query=candidates?.length?`WITH eligible AS MATERIALIZED (
        SELECT p.rowid seq FROM pages p ${eligible}
      ), wanted AS (SELECT value id,key FROM json_each(?)), latest AS (
        SELECT max(d.seq) seq,json_extract(t.value,'$.id') target
        FROM eligible d JOIN pages p ON p.rowid=d.seq,json_each(p.data,'$.expected') t
        WHERE (SELECT count(*) FROM eligible)>100 AND json_extract(t.value,'$.id') IN (SELECT id FROM wanted)
        GROUP BY target
      ), priority AS (
        SELECT seq FROM latest JOIN wanted ON id=target GROUP BY seq ORDER BY min(key) LIMIT 100
      ), recent AS (SELECT seq FROM eligible ORDER BY seq DESC LIMIT 100),
      selected AS (SELECT seq FROM priority UNION SELECT seq FROM recent)
      SELECT ${fields},(SELECT count(*) FROM eligible)>100 limited,d.seq IN (SELECT seq FROM priority) preferred
      FROM selected d JOIN pages p ON p.rowid=d.seq ORDER BY p.rowid DESC`:
      `SELECT ${fields} FROM pages p ${eligible} ORDER BY p.rowid DESC LIMIT 101`;
    const drafts=this.db.all<{expected:string;refs:string;increments:string|null;limited?:number;preferred?:number}>(
      query,k,exclude?"s:"+exclude:"",...candidates?.length?[JSON.stringify(candidates)]:[]);
    const targets:RevisionsByPage=new Map();
    const alternatives:RevisionsByPage|undefined=candidates?.length&&drafts.length>100?new Map():undefined;
    const add=(map:RevisionsByPage,id:string,basis:RevisionBasis)=>{
      if(!map.has(id))map.set(id,[]);
      map.get(id)!.push(basis);
    };
    let slots=100-drafts.filter(d=>d.preferred).length;
    for(const draft of drafts){
      const primary=draft.preferred||slots>0;
      if(!primary&&!alternatives)break;
      if(primary&&!draft.preferred)slots--;
      const expected:{id:string}[]=JSON.parse(draft.expected??"[]");
      if(!expected.length)continue;
      const edges:[string,string][]=JSON.parse(draft.refs);
      const refs=[...new Set(edges.map(([,source])=>source))];
      const events=new Set(edges.map(([event])=>event));
      const ids:string[]=JSON.parse(draft.increments??"[]");
      const basis={refs,increments:ids.filter(id=>events.has(id))};
      for(const {id} of expected){
        if(primary)add(targets,id,basis);
        if(alternatives)add(alternatives,id,basis);
      }
    }
    // A fallback may verify an already selected target, never introduce a new one.
    if(alternatives)for(const [id,rows] of alternatives){
      const primary=targets.get(id);
      if(!primary||primary.length===rows.length)alternatives.delete(id);
    }
    return {targets,partial:drafts.length>0,limited:drafts.length>100||!!drafts[0]?.limited,
      ...(alternatives?.size?{alternatives}:{})};
  }
  recentEvents(k:string,count:number,options:MemoryLookup&{pending?:boolean;archive?:boolean;review?:boolean;exclude?:string}={}) {
    const rank=lookup(k,"event",options);
    return this.db.all<EventRow>(eventSelect+rank.join+" WHERE e.k=?"+(options.review?"":" AND review=0")+
      (options.archive?"":" AND retired=0 AND NOT "+archived)+
      (options.pending===undefined?"":options.pending?" AND covered=0":" AND covered=1")+
      (options.exclude?" AND NOT "+inSession:"")+
      " ORDER BY "+rank.order+"e.at DESC,e.rowid DESC LIMIT ?",...rank.params,k,
      ...options.exclude?["s:"+options.exclude]:[],...rank.focus,count).map(row=>({
        ...event(row),covered:row.covered===1,
        timelineOnly:row.covered===1&&row.pageSupport===null&&!row.review&&!row.retired,
      }));
  }
  pages(k:string,review=false,limit=100,options:MemoryLookup={}) {
    const rank=lookup(k,"page",options);
    return this.db.all<{data:string}>("SELECT p.data FROM pages p"+rank.join+" WHERE p.k=? AND "+
      (review?"(active=1 OR review=1)":"active=1 AND review=0")+" ORDER BY "+rank.order+"p.at DESC,p.rowid DESC LIMIT ?",
      ...rank.params,k,...rank.focus,limit).map(record<Page>);
  }
  page(k:string,id:string,version?:number) {
    const row=version===undefined?
      this.db.get<{data:string}>("SELECT data FROM pages WHERE k=? AND id=? AND (active=1 OR review=1) ORDER BY version DESC LIMIT 1",k,id):
      this.db.get<{data:string}>("SELECT json_remove(data,'$._released') data FROM pages WHERE k=? AND id=? AND version=?",k,id,version);
    if(row)return record<Page>(row);
  }
  dropPreferencesInTransaction(k:string,ids:string[]){
    if(!ids.length)return;
    const hashed=ids.map(id=>sha(k+":"+id));
    this.db.run(`DELETE FROM preferences WHERE origin IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(preferences.origin) WHERE value IN (SELECT value FROM json_each(?)))`,JSON.stringify(hashed));
  }
  /** Removing a dependency must remove *text* too. Keep independent events, never relabel a mixed summary. */
  purgeInTransaction(k:string,ids:string[]){
    if(!ids.length)return;
    const values=JSON.stringify(ids);
    this.dropPreferencesInTransaction(k,ids);
    const affected=this.db.all<{event:string}>(`SELECT DISTINCT event FROM evidence WHERE k=? AND source IN
      (SELECT value FROM json_each(?))`,k,values).map(x=>x.event);
    if(affected.length)this.dropEventsInTransaction(k,affected);
    this.db.run("DELETE FROM sources WHERE k=? AND id IN (SELECT value FROM json_each(?))",k,values);
    this.queue.clearInvalidated(k);
    this.db.run("UPDATE scopes SET scan=NULL WHERE k=?",k);
  }
  /** Run before removing or retiring pages. Reopen only independent events that
   * lose every live page in this operation, never an older version's siblings. */
  reopenSurvivorsInTransaction(k:string,ids:string[]){
    if(!ids.length)return;
    const survivors=this.db.all<{id:string}>(`WITH removed(id) AS (SELECT value FROM json_each(?)), lost(page,version) AS (
      SELECT DISTINCT s.page,s.version FROM support s JOIN pages p
        ON p.k=s.k AND p.id=s.page AND p.version=s.version
      WHERE s.k=? AND s.event IN (SELECT id FROM removed) AND p.active=1 AND p.review=0
    )
    UPDATE events AS e SET covered=0 WHERE e.k=? AND e.covered=1 AND e.retired=0 AND e.review=0
      AND e.id NOT IN (SELECT id FROM removed)
      AND e.id IN (SELECT event FROM support WHERE k=? AND (page,version) IN (SELECT page,version FROM lost))
      AND NOT EXISTS (SELECT 1 FROM support s JOIN pages p ON p.k=s.k AND p.id=s.page AND p.version=s.version
        WHERE s.k=e.k AND s.event=e.id AND p.active=1 AND p.review=0
        AND (s.page,s.version) NOT IN (SELECT page,version FROM lost)) RETURNING id`,JSON.stringify(ids),k,k,k);
    // Scope the marker to this event's existing versions, including earlier
    // versions of the same topic. Keep every support edge for audit and erasure.
    for(const {id} of survivors)this.db.run(`UPDATE pages SET data=json_set(data,?,1)
      WHERE k=? AND review=0 AND (id,version) IN
        (SELECT page,version FROM support WHERE k=? AND event=?)`,'$._released."'+id+'"',k,k,id);
  }
  dropEventsInTransaction(k:string,ids:string[]){
    this.reopenSurvivorsInTransaction(k,ids);
    const values=JSON.stringify(ids);
    const pages=this.db.all<{page:string;version:number;active:number;review:number}>(`SELECT DISTINCT s.page,s.version,p.active,p.review
      FROM support s JOIN pages p ON p.k=s.k AND p.id=s.page AND p.version=s.version
      WHERE s.k=? AND s.event IN (SELECT value FROM json_each(?))`,k,values);
    for(const {page,version,active,review} of pages){
      if(!active&&!review){
        // An inactive page can be the last record that an otherwise intact event was
        // superseded. Preserve that fact when its mixed summary must be erased.
        this.db.run(`UPDATE events AS e SET retired=1 WHERE e.k=? AND ${archived} AND e.id IN
          (SELECT event FROM support WHERE k=? AND page=? AND version=?) AND NOT EXISTS (
            SELECT 1 FROM support s JOIN pages p ON p.k=s.k AND p.id=s.page AND p.version=s.version
            WHERE s.k=e.k AND s.event=e.id AND ${covers} AND (p.id!=? OR p.version!=?)
          )`,k,k,page,version,page,version);
      }
      this.db.run("DELETE FROM pages WHERE k=? AND id=? AND version=?",k,page,version);
      this.db.run("INSERT OR IGNORE INTO invalidated VALUES(?,?)",k,page);
    }
    this.db.run("DELETE FROM events WHERE k=? AND id IN (SELECT value FROM json_each(?))",k,values);
    this.db.run("UPDATE scopes SET dirty=max(dirty,1) WHERE k=?",k);
  }
  /** Persist only the reference, never caller-supplied text, a private path or tool input. */
  addInTransaction(k:string,ref:SourceRef,batch?:string,processed=false){
    const {id,origin,digest,role,at,bytes,outcome,keys}=ref;
    const data=JSON.stringify({id,origin,digest,role,at,bytes,outcome,keys});
    return this.db.run(`INSERT OR IGNORE INTO sources(k,id,origin,digest,at,data,batch,processed) VALUES(?,?,?,?,?,?,?,?)`,
      k,id,originKey(ref),digest,at,data,batch??null,Number(processed));
  }
  /** Replace a single file manifest, or add newly eligible turns. Batches never overwrite a live cursor. */
  ingest(a:Access,atoms:Atom[],fileId?:string,expected?:number) {
    this.queue.require(a,"contribute",expected);
    const excluded=this.exclusions(partition(a.auth));
    const before=fileId?this.db.all<Stored>("SELECT * FROM sources WHERE k=? AND origin=?",a.key,"f:"+fileId):[];
    const previous=new Map(before.map(s=>[s.id,record<SourceRef>(s)]));
    const input=atoms.filter(ref=>!excluded.has(ref)&&!excluded.undo(ref)&&(!excluded.corrected(ref)||previous.has(ref.id)));
    const keep=new Set(input.map(x=>x.id));
    const lost=before.filter(s=>!keep.has(s.id)).map(s=>s.id);
    return this.db.transaction(()=>{
      this.queue.require(a,"contribute",expected);
      let updates=0,added=0;
      this.purgeInTransaction(a.key,lost);
      for(const atom of input){
        if(atom.digest!==sha(atom.text)||fileId&&originKey(atom)!=="f:"+fileId||a.auth.folder&&atom.role!=="file")throw obsolete();
        const old=previous.get(atom.id);
        if(old) {
          if(JSON.stringify(old.origin)!==JSON.stringify(atom.origin)){
            const data=JSON.stringify({...old,origin:atom.origin});
            this.db.run("UPDATE sources SET data=? WHERE k=? AND id=?",data,a.key,atom.id);
            updates++;
          }
        }else added+=Number(this.addInTransaction(a.key,atom));
      }
      if(added){
        // Re-slice only freshly queued live inputs from these originals. A subsequent save
        // restarts the idle window, without disturbing a lease, a retry or an import batch.
        const origins=JSON.stringify([...new Set(input.map(originKey))]);
        this.db.run(`DELETE FROM jobs WHERE k=? AND kind='extract' AND attempt=0 AND token IS NULL AND error IS NULL
          AND json_extract(ids,'$[0]') IN (SELECT id FROM sources WHERE k=? AND batch IS NULL
            AND origin IN (SELECT value FROM json_each(?)))`,a.key,a.key,origins);
      }
      if(added||updates||lost.length)this.queue.touch(a.key);
      return {added,lost:lost.length,reused:input.length-added};
    },lost.length>0);
  }
  invalidate(a:Access,ids:string[]) {
    if(!ids.length)return;
    this.db.transaction(()=>{
      this.queue.require(a);
      this.purgeInTransaction(a.key,ids);
      this.queue.touch(a.key);
    },true);
  }
  removeConversation(owner:string,key:string) {
    const rows=this.db.all<{k:string;id:string}>(`SELECT k,id FROM sources WHERE origin=?
      AND k IN (SELECT k FROM scopes WHERE owner=?)`,"s:"+key,owner);
    if(rows.length)this.db.transaction(()=>{
      for(const k of new Set(rows.map(r=>r.k))){
        this.purgeInTransaction(k,rows.filter(r=>r.k===k).map(r=>r.id));
        this.queue.touch(k);
      }
    },true);
  }
}
