import type { MemoryLine, MemoryLookup, MemoryView } from "../../../../shared/memory-v2";
import { prepareRelevance } from "../knowledge";
import { sha } from "../paths";
import { type Access, type Page, type SourceRef, originKey, partition } from "./contracts";
import type { Controls } from "./controls";
import { obsolete } from "./sqlite";

type Entry={row:MemoryLine;refs:SourceRef[];old?:boolean};

function basisTime(refs:SourceRef[]):MemoryLine["basisTime"]{
  const times=refs.map(r=>r.at);
  if(!times.length||times.some(t=>!Number.isSafeInteger(t)||t<=0||!Number.isFinite(new Date(t).getTime())))return;
  const files=refs.filter(r=>r.role==="file").length;
  return {first:Math.min(...times),last:Math.max(...times),
    kind:files===0?"recorded":files===times.length?"observed":"mixed"};
}

/** A desktop view is also a read. Check every displayed body and title, including inactive versions.
 * Database fields, handles, unverified records and other partitions are never serialized to IPC. */
export async function pageRows(controls:Controls,a:Access,expected:number,filter:MemoryLookup={},verify?:()=>Promise<void>) {
  const {db,graph:g,queue,sources}=controls;
  queue.require(a,"manage",expected);
  const entries:Entry[]=[];
  let partial=false;
  const {query,focus}=filter;
  const {keys,score}=prepareRelevance(query??"");
  const matches=(title:string,text:string)=>!query||score(title+" "+text)>0;
  const pages=g.pages(a.key,true,101,filter);
  const events=g.recentEvents(a.key,161,{review:true,archive:true,...filter});
  const recent=db.all<{data:string}>(`SELECT data FROM sources WHERE k=? AND processed=0
    AND origin LIKE 's:%' AND batch IS NULL ORDER BY id=? DESC,
    EXISTS(SELECT 1 FROM json_each(sources.data,'$.keys') WHERE value IN (SELECT value FROM json_each(?))) DESC,
    at DESC,rowid DESC LIMIT 25`,a.key,focus??null,JSON.stringify(keys.map(sha)));
  if(pages.length>100||events.length>160||recent.length>24)partial=true;
  const page=(p:Page,old=false)=>{
    if(!matches(p.title,p.text))return;
    const evidence=g.events(a.key,p.events);
    if(evidence.some(e=>e.review||e.replaced)){partial=true;return;}
    const refs=g.sources(a.key,[...new Set(evidence.flatMap(e=>e.sources))]);
    const {id,kind,title,text,at,state,version,conflict,review}=p;
    entries.push({row:{id,kind,title,text,at,state,version,conflict,review,
      ...(review&&!g.targetsCurrent(a.key,p)?{staleRevision:true}:{})},refs,old});
  };
  for(const p of pages.slice(0,100))page(p);
  const drafts=g.pendingRevisions(a.key,undefined,entries.filter(e=>!e.row.review).map(e=>e.row.id));
  for(const e of events.slice(0,160)) {
    if(!matches("",e.text))continue;
    const refs=g.sources(a.key,e.sources);
    const declaration=refs.length===1&&refs[0].role==="declaration";
    const replaced=e.replaced||e.archived||e.state==="superseded";
    const organization=replaced||e.review?undefined:!e.covered?"pending":e.timelineOnly?"timeline":undefined;
    entries.push({row:{id:e.id,kind:declaration?"declaration":"event",version:0,
      title:declaration?"用户声明":"工作事件",text:e.text,at:e.at,state:replaced?"superseded":e.state,replaced,review:e.review,organization},refs});
  }
  for(const r of recent.slice(0,24)){
    const ref=JSON.parse(r.data) as SourceRef;
    entries.push({row:{id:ref.id,kind:"recent",version:0,title:ref.role==="user"?"近期用户原话":ref.role==="tool"?"执行回执":"近期助手答复",
      text:"",at:ref.at,state:ref.outcome??"unverified"},refs:[ref]});
  }
  for(const p of controls.versions(a.key,focus))page(p,true);
  if(focus)entries.sort((a,b)=>Number(b.row.id===focus)-Number(a.row.id===focus));
  const pending=new Map<string,Map<string,SourceRef>>();
  const denied=g.exclusions(partition(a.auth));
  for(const entry of entries)for(const r of entry.refs){
    if(!entry.row.replaced&&denied.corrected(r))continue;
    const key=originKey(r);
    if(!pending.has(key)){
      if(pending.size>=96){partial=true;continue;}
      pending.set(key,new Map());
    }
    pending.get(key)!.set(r.id,r);
  }
  const tasks=[...pending.values()];
  const values=new Map<string,string>(),checks:(()=>boolean)[]=[];
  const read=async()=>{
    while(tasks.length){
      queue.require(a,"manage",expected);
      const group=tasks.shift()!;
      try{
        const snapshot=await sources.read(a,[...group.values()]);
        for(const [id,atom] of snapshot.atoms)values.set(id,atom.text);
        checks.push(snapshot.current);
      }catch{partial=true;}
    }
  };
  await Promise.all(Array.from({length:Math.min(tasks.length,3)},read));
  const awaiting=await sources.checkRevisions(a,drafts,entries.filter(e=>!e.old&&!e.row.review).map(e=>e.row.id),values);
  checks.push(...awaiting.checks);
  if(awaiting.partial||drafts.limited)partial=true;
  // Resolving an SSH profile may take time. Recheck the original files *after* it finishes.
  if(verify)await verify();
  queue.require(a,"manage",expected);
  if(!checks.every(check=>check()))throw obsolete();
  const rows:MemoryLine[]=[],versions:MemoryView["versions"]=[];
  for(const {row,refs,old} of entries){
    if(!refs.length||refs.some(r=>!values.has(r.id)||!row.replaced&&denied.corrected(r))){partial=true;continue;}
    row.basisTime=basisTime(refs);
    if(old){
      const {id,title,text,version,at}=row;
      versions.push({id,title,text,version,at,basisTime:row.basisTime});
    }else if(row.kind!=="recent")rows.push(row);
    else if(matches(row.title,values.get(row.id)!))rows.push({...row,text:values.get(row.id)!});
  }
  // Verify the proposal and the displayed records independently. In particular,
  // checking a draft may have read sources outside this search or display limit.
  if(awaiting.verified.size){
    const visible=new Set(rows.filter(r=>!r.review&&!r.replaced&&
      (r.kind==="event"||r.kind==="declaration"&&!a.auth.folder)).map(r=>r.id));
    for(const row of rows){
      const increments=awaiting.verified.get(row.id);
      if(!increments)continue;
      const current=pages.find(p=>!p.review&&p.id===row.id&&p.version===row.version);
      if(!current)continue;
      row.pendingRevision=true;
      const linked=increments.filter(id=>visible.has(id)&&!current.events.includes(id));
      if(linked.length)row.revisionEvents=linked;
    }
  }
  return {rows,versions,partial};
}
