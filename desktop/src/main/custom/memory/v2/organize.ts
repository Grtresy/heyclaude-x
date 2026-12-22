import { randomUUID } from "node:crypto";
import { type MemoryState, type PageKind, pageKinds } from "../../../../shared/memory-v2";
import { prepareRelevance, relevance } from "../knowledge";
import { bigrams, exactKeys, normalize, retrievalQuery } from "../lexical";
import { type Access, type Event, type Lease, type Page, type Revision, type Write } from "./contracts";
import { safeMemoryText } from "./conversations";
import { abstractOnly, communication, stable, temporary } from "./communication";
import { checkClaim, flag, invalid, isState, object, parseResponse } from "./extract";
import { assignsToUser, pageRisk, scopeRisk } from "./scope-claims";
import type { Graph } from "./graph";
import type { Work } from "./pipeline";
import { indexPage } from "./lookup";
import { organizationInstructions } from "./prompts";
import { retryLimit } from "./queue";
import { obsolete } from "./sqlite";

const declaration=(corrected=false)=>`EXISTS(SELECT 1 FROM evidence v JOIN sources s ON s.k=v.k AND s.id=v.source
  WHERE v.k=e.k AND v.event=e.id AND s.origin LIKE 'd:%'${corrected?" AND json_extract(s.data,'$.origin.correction')=1":""})`;

export function queueOrganization(graph:Graph,a:Access,immediate=false,readyExtractions=0,canWait=false) {
  const {db,queue}=graph;
  queue.require(a,"background");
  const scope=queue.scope(a.key)!,dirty=scope.dirty,urgent=dirty>0;
  // An explicit correction can arrive during a different batch's backoff. Leave that
  // batch and its retry deadline intact. The lease still serializes all inference.
  const waiting=db.get<{priority:number}>(`SELECT priority FROM jobs WHERE k=? AND kind='consolidate'
    AND (attempt<? OR until>?) ORDER BY priority DESC LIMIT 1`,a.key,retryLimit,queue.now());
  if(waiting&&dirty<2)return;
  // Choose a new declaration or correction before filling the batch with older history.
  // The regular path can still take the oldest entries straight from pending_events.
  const first=urgent?`correction DESC,CASE WHEN ${declaration()} THEN e.rowid ELSE 0 END DESC,`:"";
  const pending=db.all<{id:string;at:number;correction:number}>(`SELECT id,at,${dirty>=2?declaration(true):"0"} correction
    FROM events e WHERE k=? AND covered=0 AND review=0 ${waiting?"AND "+declaration(true):""}
    AND retired=0 AND e.id NOT IN (SELECT i.value FROM jobs j,json_each(j.ids) i
      WHERE j.k=? AND j.kind='consolidate') ORDER BY ${first}at,rowid LIMIT 24`,a.key,a.key);
  if(!pending.length)return;
  // Keep the first publication prompt. Once an overview or topic is available, a
  // burst of dense imports can share the next revision. Leave time for the last
  // source to fail without stranding all progress, even during a manual battery run.
  const remaining=readyExtractions?queue.remaining(a):0;
  const lastCall=readyExtractions>0&&remaining===1;
  if(!urgent&&lastCall&&pending.length<8&&queue.canGroupLastInput(a,pending.map(e=>e.id),scope.lastSuccess))return;
  const finalPair=remaining===2&&readyExtractions===1;
  const recent=scope.lastSuccess!==null&&queue.now()-scope.lastSuccess<600_000;
  // A sparse tail must respect the same deadline and power constraints as a
  // dense batch. Still collect the first few sources together on a new project.
  const protectTail=finalPair&&scope.lastSuccess!==null&&(!canWait||!recent||urgent);
  if(readyExtractions&&pending.length<3&&!lastCall&&!protectTail&&dirty<2&&(immediate||!urgent))return;
  // Bound the merge window by the last successful publication, not a historical
  // message's possibly years-old timestamp. Never defer a second ten-minute window.
  // With just enough credit for one input and one revision, do not freeze
  // the revision before that input. A retry keeps its original evidence.
  if(!urgent&&(canWait&&finalPair||readyExtractions>=2&&remaining>=3)&&pending.length<8&&recent&&
     db.get(`SELECT 1 FROM pages WHERE k=? AND active=1 AND review=0
       AND json_extract(data,'$.kind') IN ('overview','topic') LIMIT 1`,a.key)){
    // Two dense conversations already give the model a cross-session revision.
    // Keep grouping sparse material and paragraphs from the same document.
    if(finalPair||pending.length<5||!db.get(`SELECT DISTINCT s.origin FROM evidence v
      JOIN sources s ON s.k=v.k AND s.id=v.source
      WHERE v.k=? AND v.event IN (SELECT value FROM json_each(?)) LIMIT 1 OFFSET 1`,
      a.key,JSON.stringify(pending.map(e=>e.id))))return;
  }
  if(immediate||urgent||lastCall||pending.length>=3||queue.now()-pending[0].at>=600_000){
    // A manual retry may revive older, previously terminal ordinary revisions.
    const priority=pending.some(e=>e.correction)?Math.max(4,(waiting?.priority??0)+1):3;
    queue.enqueue(a,"consolidate",pending.sort((x,y)=>x.at-y.at).map(e=>e.id),priority);
  }
}

type Context = {
  base:number; pending:Set<string>; pages:Map<string,Page>; events:Map<string,Event>;
  roles:Map<string,string[]>; invalidated:number;
};
function input(graph:Graph,l:Lease) {
  const fresh=graph.events(l.key,l.ids);
  if(!fresh.length||fresh.some(e=>e.replaced||e.review))throw obsolete();
  const pending=new Set(l.ids), pool=new Map(fresh.map(e=>[e.id,e]));
  const query=retrievalQuery(fresh.map(e=>e.text).join("\n"));
  const {score:scorePage}=prepareRelevance(query);
  const ranked=graph.pages(l.key,false,200,{query}).map(p=>{
    const body=p.title+" "+p.text;
    return {p,body,score:(p.kind==="overview"?100:0)+scorePage(body)};
  }).sort((a,b)=>b.score-a.score);
  // Only when space is tight, reserve the strongest individual match before
  // spending either budget on overviews. An exact ID outranks word overlap.
  const pageLimit=16,eventLimit=42;
  if(ranked.length>pageLimit||ranked.reduce((n,r)=>n+r.p.events.length,fresh.length)>eventLimit){
    let best=0,position=0;
    for(const e of fresh){
      const {keys,score:scoreBody}=prepareRelevance(retrievalQuery(e.text));
      for(const [i,{body}] of ranked.entries()){
        const match=scoreBody(body);
        if(!match)continue;
        const score=(keys.length?20:0)+Math.min(20,match);
        if(score>best){best=score;position=i;}
      }
    }
    if(position)ranked.unshift(...ranked.splice(position,1));
  }
  const pages:Page[]=[];
  for(const {p:page} of ranked.slice(0,pageLimit)){
    if(pool.size+page.events.filter(id=>!pool.has(id)).length>eventLimit)continue;
    for(const e of graph.events(l.key,page.events)){
      if(e.review||e.replaced)throw obsolete();
      pool.set(e.id,e);
    }
    pages.push(page);
  }
  for(const e of graph.recentEvents(l.key,12,{pending:false})){
    if(pool.size>=eventLimit)break;
    pool.set(e.id,e);
  }
  const refs=graph.sources(l.key,[...new Set([...pool.values()].flatMap(e=>e.sources))]);
  const roles=new Map(refs.map(r=>[r.id,r.role]));
  // Keep the incremental e1… sequence. Historical aliases depend on the selected
  // history alone, never on increment count, page rank or a persistent source ID.
  const eventCodes=new Map(fresh.map((e,i)=>[e.id,"e"+(i+1)]));
  const history=[...pool.values()].filter(e=>!pending.has(e.id))
    .sort((a,b)=>a.at-b.at||(a.id<b.id?-1:a.id>b.id?1:0));
  // Small contexts have no history breakpoint. Retain their original layout.
  const cacheHistory=history.length>=4;
  if(cacheHistory)history.forEach((e,i)=>eventCodes.set(e.id,"e"+(101+i)));
  else [...pool.keys()].forEach((id,i)=>eventCodes.set(id,"e"+(i+1)));
  const ctx:Context={
    base:l.base,pending,
    pages:new Map(pages.map((p,i)=>["p"+(i+1),p])),
    events:new Map([...pool.values()].map(e=>[eventCodes.get(e.id)!,e])),
    // Roles are an unordered description of the contributors. Keep their counts
    // without leaking the random source hash order into an otherwise identical prompt.
    roles:new Map([...pool.values()].map(e=>[e.id,e.sources.map(id=>roles.get(id)!).sort()])),
    invalidated:graph.db.get<{n:number}>("SELECT count(*) n FROM invalidated WHERE k=?",l.key)!.n,
  };
  // Timestamp metadata must not be copied into claims. The store and frontend keep
  // the actual instants. The organizer needs the relative observation order only.
  const groups=new Map<number,string[]>(),shared=new Map<string,string[]>();
  for(const [id,e] of ctx.events){
    if(!groups.has(e.at))groups.set(e.at,[]);
    groups.get(e.at)!.push(id);
    for(const source of e.sources){
      if(!shared.has(source))shared.set(source,[]);
      shared.get(source)!.push(id);
    }
  }
  const observedOrder=[...groups].sort(([a],[b])=>a-b).map(([,ids])=>ids);
  // Hashes and source locations never leave the store. Sorting groups also
  // avoids encoding the database's arbitrary ordering of source hashes.
  const sameSource=[...shared.values()].filter(group=>group.length>1).sort();
  const material=JSON.stringify({events:(cacheHistory?[...history,...fresh]:[...pool.values()]).map(e=>({
    id:eventCodes.get(e.id),
    text:e.text,state:e.state,roles:ctx.roles.get(e.id),increment:pending.has(e.id),
  })),base:l.base,invalidated:ctx.invalidated,observedOrder,sameSource,pages:[...ctx.pages].map(([id,p])=>({
    id,title:p.title,text:p.text,state:p.state,kind:p.kind,events:p.events.map(code=>eventCodes.get(code)),conflict:p.conflict,
    // A local eligibility hint, not an instruction to replace this page.
    // validateRevision still checks the complete action against its lease.
    quoteWith:fresh.filter(e=>mayReplace(p,[e],e.state)&&!fileOverStatement(p,[e],ctx,e.text)&&
      (p.kind!=="experience"||e.state==="success"||e.state==="failure")&&
      (p.kind!=="preference"||ctx.roles.get(e.id)?.some(r=>r==="user"||r==="declaration"))).map(e=>eventCodes.get(e.id)),
  }))});
  return {ctx,refs,material};
}

function references(raw:unknown,ctx:Context){
  if(!Array.isArray(raw)||!raw.length||raw.length>8||new Set(raw).size!==raw.length)return invalid();
  const rows=raw.map(id=>typeof id==="string"&&ctx.events.get(id)||invalid());
  if(!rows.some(e=>ctx.pending.has(e.id)))return invalid();
  return rows;
}
const tentative=(e:Event)=>e.state==="proposal"||e.state==="unverified";
const changesRule=(text:string)=>/改为|改成|调整为|更正|替代|取代|不再|以.+为准|\b(?:instead|replace|corrected|no longer|changed to)\b/iu.test(text);
// A relative change can be true and still be unusable once the earlier
// assignment is archived. Preserve it for review unless the new evidence
// spells out both sides again in separate clauses.
const swap=/对调|互换|调换顺序|换个顺序|次序调(?:个)?头|(?:次序|顺序)倒过来|\b(?:swap(?:ped)?|reverse(?:d)? the order)\b/iu;
const parts=(s:string)=>normalize(s).split(/[,。!?.;:\n]/u).map(s=>s.trim()).filter(Boolean);
function relativeSwap(before:string,after:string){
  if(!swap.test(after))return false;
  const old=parts(before);
  // Each reassignment must name something distinctive from each side of
  // the old pair. Repeating both desk labels with new opening hours does
  // not tell us who moved. Ambiguous lists remain reviewable.
  if(old.length!==2)return true;
  const terms=old.map((s,i)=>[...bigrams(s),...s.match(/[a-z0-9_-]{2,}/g)??[]]
    .filter(term=>!old[1-i].includes(term)));
  const assignments=parts(after).filter(s=>!swap.test(s)&&terms.every(t=>t.some(word=>s.includes(word))));
  return new Set(assignments).size<2;
}

// A replacement naming just one of two parallel assignments can erase
// the other. Only use distinctive labels with matching endings, not a
// common job or the assigned person's name at the end of the clause.
function parallelEdit(before:string,after:string){
  const old=parts(before);
  if(old.length!==2)return;
  const labels=old.map((s,i)=>bigrams(s.slice(0,-2).slice(0,7)).filter(k=>!old[1-i].includes(k)));
  const next=parts(after);
  for(const a of labels[0])for(const b of labels[1]){
    if(a[1]!==b[1])continue;
    const first=next.findIndex(s=>s.includes(a)),second=next.findIndex(s=>s.includes(b));
    if(first>=0&&second>=0&&first!==second)return "both";
    if((first>=0)!==(second>=0))return "one";
  }
}

function dependsOnPrior(before:string,after:string){
  if(relativeSwap(before,after))return true;
  if(/照旧|如常|不变|除外|其余|其他.{0,8}仍|沿用原|破例|\b(?:unchanged|except|as before|as usual)\b/iu.test(after))return true;
  if(/(?:仍然?|继续)(?:按|照|算|沿用)|(?:按照?|照)(?:原来|原先|之前|上次|以前|曾经)/u.test(after))return true;
  const continuing=/(?:仍然?|继续)用|还是(?!改|换|定为|决定|选)|依旧/u.test(after);
  if(!continuing&&!/(?:改(?:由|为|成)|换(?:成|为)|调整为)/u.test(after))return false;
  const changed=parallelEdit(before,after);
  return continuing?changed!=="both":changed==="one";
}
function mayReplace(page:Page,events:Event[],state?:MemoryState) {
  const retained=page.events.every(id=>events.some(e=>e.id===id));
  if(!retained&&!events.some(e=>!page.events.includes(e.id)&&e.at>=page.evidenceAt))return false;
  if(page.state==="requirement"&&(!retained||state!=="requirement")&&
    !(state==="requirement"&&events.some(e=>e.state==="requirement"&&!page.events.includes(e.id)&&e.at>=page.evidenceAt)))return false;
  if(["observation","success","failure","requirement"].includes(page.state)&&["proposal","unverified"].includes(state??""))return false;
  if(page.state==="success"&&state==="failure"||page.state==="failure"&&state==="success")
    return events.some(e=>e.state===state&&e.at>=page.evidenceAt);
  return true;
}

// Files are dated by local observation. Importing a file later does not
// establish that it supersedes a user's earlier account. Keep the new fact
// independently available, but do not silently retire that user's evidence.
function fileOverStatement(page:Page,events:Event[],ctx:Context,body?:string){
  if(!["observation","success","failure","requirement"].includes(page.state))return false;
  const roles=(id:string)=>ctx.roles.get(id)??[];
  const personal=(role:string)=>role==="user"||role==="declaration"||role==="tool";
  const increments=events.filter(e=>ctx.pending.has(e.id));
  if(!page.events.some(id=>roles(id).some(personal))||!increments.some(e=>roles(e.id).includes("file")))return false;
  // Archiving leaves no surviving quote. An incidental chat reference
  // cannot authenticate a file or lend the update its own timestamp.
  return !increments.some(e=>body===e.text&&!tentative(e)&&e.at>=page.evidenceAt&&
    !page.events.includes(e.id)&&roles(e.id).length&&roles(e.id).every(personal));
}

// Merged prose has no single asOf. An unanchored relative date or a blanket
// assertion that a quantity has stayed constant needs an original or a review.
function temporalRisk(text:string,events:Event[]){
  if(new Set(events.map(e=>e.at)).size<2)return false;
  if(/今天|今日|昨[天日晚上夜]|明[天日早晚年]|前天|后天|今[早晚夜年]|去年|[上下本这](?:个)?(?:周|星期|礼拜|月|季度|年度)|\b(?:today|yesterday|tomorrow|tonight|(?:last|this|next) (?:week|month|year))\b/iu.test(text))return true;
  return /[\d零〇一二两三四五六七八九十百千万亿]/u.test(text)&&
    /一直|始终|一贯|仍[为是按旧然有需]|依然|照旧|现行|保持不变|\b(?:still|unchanged|always)\b/iu.test(text)&&
    !events.some(e=>e.text===text&&e.at===Math.max(...events.map(x=>x.at)));
}

// Resolve a verbatim citation through this lease's event map. Keep it subject
// to the same increment, replacement, state, title, review and atomicity checks.
function quotedChange(value:unknown,ctx:Context):unknown {
  if(!object(value,["op","id","kind","title","event","review","conflict"])||value.op!=="quote")return value;
  const {event,...fields}=value;
  const row=typeof event==="string"&&ctx.events.get(event);
  if(!row)return invalid();
  return {...fields,op:"write",text:row.text,state:row.state,events:[event]};
}

export function validateRevision(text:string,ctx:Context):Revision {
  const result=parseResponse(text);
  if(!object(result,["base","changes"])||result.base!==ctx.base||!Array.isArray(result.changes)||result.changes.length>24)return invalid();
  const consumed=new Set<string>(),dedup=new Set<string>();
  const take=(value:unknown)=>{
    const page=typeof value==="string"&&ctx.pages.get(value);
    if(!page||consumed.has(page.id))return invalid();
    consumed.add(page.id);
    return page;
  };
  const changes:Revision["changes"]=result.changes.map(value=>{
    const c=quotedChange(value,ctx);
    if(object(c,["op","id","events"])&&c.op==="archive"){
      const page=take(c.id),events=references(c.events,ctx);
      // A suggestion cannot borrow the status or date of the page being archived.
      // Archive has no reviewable draft. Only an explicit local decision may
      // remove a dispute the user has elected to keep visible.
      if(page.conflict||fileOverStatement(page,events,ctx)||!mayReplace(page,events)||
        events.some(e=>ctx.pending.has(e.id)&&dependsOnPrior(page.text,e.text))||
        !events.some(e=>ctx.pending.has(e.id)&&!page.events.includes(e.id)&&
        !tentative(e)&&e.at>=page.evidenceAt))return invalid();
      return {op:"archive",id:page.id,events:events.map(e=>e.id)};
    }
    if(!object(c,["op","id","title","kind","text","state","events","replaces","conflict","review"])||
      c.op!=="write"||!pageKinds.some(k=>c.kind===k)||!safeMemoryText(c.title,48)||!safeMemoryText(c.text,360)||
      !isState(c.state)||c.state==="superseded"||!flag(c.conflict)||!flag(c.review)||
      c.replaces!==undefined&&(!Array.isArray(c.replaces)||c.replaces.length>8))return invalid();
    const events=references(c.events,ctx),state=c.state,kind=c.kind as PageKind;
    const old=c.id===undefined?undefined:take(c.id);
    const replaced=((c.replaces??[]) as unknown[]).map(take);
    const targets=[...old?[old]:[],...replaced];
    if(old&&old.kind!==kind||targets.some(p=>!mayReplace(p,events,state)))return invalid();
    if(!events.some(e=>e.state===state)&&state!=="unverified"||
      kind==="experience"&&!events.some(e=>e.state==="failure"||e.state==="success")||
      kind==="preference"&&(replaced.length||events.some(e=>!ctx.roles.get(e.id)?.some(r=>r==="user"||r==="declaration"))))
      return invalid();
    const originals=events.map(e=>e.text),support=originals.join("\n");
    const toolsOnly=events.every(e=>ctx.roles.get(e.id)?.every(r=>r==="tool"));
    if(toolsOnly&&!events.some(e=>e.text===c.text&&e.state===state))return invalid();
    // A receipt does not establish which larger task succeeded or failed. Keep the
    // same neutral title used for the original, even when the model invents a subject.
    const body=c.text.trim(),title=toolsOnly?"本机执行回执":c.title.trim();
    // These tests only rule out unsupported candidates. Final promotion
    // still needs the complete user originals and explicit human consent.
    if(kind==="preference"&&(temporary.test(body)||!communication.test(body)||
      events.some(e=>temporary.test(e.text)||!communication.test(e.text))||
      events.length===1&&!stable.test(events[0].text)))return invalid();
    const bodyRisk=checkClaim(body,state,support),titleRisk=checkClaim(title,"observation",support);
    const conflict=!!c.conflict||events.some(e=>e.state==="success")&&events.some(e=>e.state==="failure");
    // A generic tool receipt must never silently become a verdict on the user's
    // work by combining it with an unrelated plan, proposal or question.
    // Even a literal receipt can be misattributed by a mixed page's title.
    const mixedReceipt=events.length>1&&events.some(e=>ctx.roles.get(e.id)?.includes("tool"));
    // A title and overlapping evidence do not identify a revision target. Hold
    // the potential duplicate separately, without changing any page or draft.
    const fresh=events.filter(e=>ctx.pending.has(e.id));
    // An older batch can arrive after the batch that changed the rule. Neither
    // direction of this comparison gives an untargeted draft an implicit ID.
    const ambiguous=!old&&!replaced.length&&[...ctx.pages.values()].some(p=>
      p.kind===kind&&p.title===title&&(events.some(e=>p.events.includes(e.id))||
        p.state===state&&(changesRule(body)||changesRule(p.text)&&fresh.every(e=>e.at<p.evidenceAt))&&
          relevance(p.text,body)>0)||
      p.state==="requirement"&&state!=="requirement"&&p.events.every(id=>events.some(e=>e.id===id)));
    // A proposal cannot supply the wording of a requirement just because
    // an unrelated instruction happens to be cited alongside it.
    const newRequirements=fresh.filter(e=>e.state==="requirement");
    const mixedPlan=state==="requirement"&&events.some(e=>e.state!==state)&&
      !newRequirements.some(e=>e.text===body);
    // A factual synthesis may mention a suggestion as context. Require a new
    // fact in that state and hold wording supplied only by the suggestion.
    const sameState=fresh.filter(e=>e.state===state);
    const confirmations=sameState.filter(e=>e.text===body);
    const mixedFact=["observation","success","failure"].includes(state)&&events.some(tentative)&&
      (!sameState.length||!confirmations.length&&events.some(e=>tentative(e)&&e.text.includes(body)));
    // A result has to belong to the quoted event. Do not let another event
    // supply its status or the identifier of the object in the heading.
    const copied=events.some(e=>e.text===body);
    const borrowedResult=(state==="success"||state==="failure")&&!events.some(e=>e.state===state&&e.text===body)||
      copied&&exactKeys(title).some(k=>!exactKeys(body).includes(k));
    // Copying an earlier observation beside a newer, unrelated reference would
    // give that observation a new evidence date. A fresh confirmation is fine.
    const depends=targets.some(p=>fileOverStatement(p,events,ctx,body)||
      (copied||p.text===body)&&!confirmations.some(e=>!p.events.includes(e.id)&&e.at>=p.evidenceAt)||
      p.state==="requirement"&&p.text!==body&&!newRequirements.some(e=>e.at>=p.evidenceAt)||
      p.events.some(id=>!events.some(e=>e.id===id))&&dependsOnPrior(p.text,body));
    // A self-contained communication habit belongs to the preference workflow.
    // A project's own deliverable or wording rule may still publish normally.
    const style=stable.test(body)&&communication.test(body)&&
      abstractOnly(body.normalize("NFKC").replace(/(以后|今后|每次|请你|请您)都(?=用|使用|以)/gu,"$1"))&&
      events.some(e=>ctx.roles.get(e.id)?.some(r=>r==="user"||r==="declaration"));
    const speaker=events.some(e=>ctx.roles.get(e.id)?.some(r=>r!=="user"&&r!=="declaration"))&&
      (assignsToUser(body,originals)||assignsToUser(title,[body]));
    const review=bodyRisk||titleRisk||mixedReceipt||conflict||ambiguous||mixedPlan||mixedFact||borrowedResult||depends||style||speaker||
      !!c.review||kind==="preference"||
      targets.some(p=>p.conflict)||temporalRisk(body,events)||temporalRisk(title,events)||scopeRisk(body,originals,title)||
      pageRisk(body,title,events,ctx.events.values());
    const tag=JSON.stringify([kind,title,body]);
    if(dedup.has(tag))return invalid();
    dedup.add(tag);
    return {op:"write",kind,title,text:body,state,events:events.map(e=>e.id),
      id:old?.id,replaces:replaced.map(p=>p.id),conflict,review};
  });
  return {base:ctx.base,changes};
}

export function archive(graph:Graph,k:string,id:string) {
  if(!graph.db.run("UPDATE pages SET active=0 WHERE k=? AND id=? AND active=1",k,id))throw obsolete();
}
export function publish(graph:Graph,k:string,change:Write,pending?:ReadonlySet<string>) {
  const {db,queue}=graph;
  // A pending edit is a separate object. An action on the active page must never resolve to its newer draft.
  const id=change.review?randomUUID():change.id??randomUUID();
  if(!change.review){
    if(change.id)db.run("UPDATE pages SET active=0 WHERE k=? AND id=?",k,id);
    for(const target of change.replaces??[])archive(graph,k,target);
  }
  const {op,...data}=change;
  const expected=change.review?[...change.id?[change.id]:[],...change.replaces??[]].map(key=>{
    const old=db.get<{version:number}>("SELECT version FROM pages WHERE k=? AND id=? AND active=1",k,key);
    if(!old)throw obsolete();
    return {id:key,version:old.version};
  }):undefined;
  const evidenceAt=Math.max(...graph.events(k,change.events).map(e=>e.at));
  const page:Page={...data,id,version:queue.scope(k)!.revision+1,at:queue.now(),evidenceAt,expected,
    update:change.review?change.id:undefined,
    increments:expected?.length&&pending?change.events.filter(event=>pending.has(event)):undefined};
  db.run("INSERT INTO pages VALUES(?,?,?,?,?,?,?)",k,id,page.version,JSON.stringify(page),page.at,Number(!change.review),Number(!!change.review));
  indexPage(db,k,page);
  for(const e of page.events)db.run("INSERT INTO support VALUES(?,?,?,?)",k,id,page.version,e);
  return page;
}

export function organizer(graph:Graph) {
  return (_a:Access,l:Lease):Work=>{
    const {ctx,refs,material}=input(graph,l);
    const instructions=organizationInstructions(l.attempt>1);
    return {refs,input:{role:"consolidate",instructions,material},validate:text=>{
      const revision=validateRevision(text,ctx);
      return ()=>{
        if(graph.queue.scope(l.key)?.revision!==revision.base)throw obsolete();
        for(const change of revision.changes){
          if(change.op==="archive")archive(graph,l.key,change.id);
          else publish(graph,l.key,change,ctx.pending);
        }
        const n=graph.db.run(`UPDATE events SET covered=1 WHERE k=? AND covered=0 AND retired=0
          AND review=0 AND id IN (SELECT value FROM json_each(?))`,l.key,JSON.stringify(l.ids));
        if(n!==l.ids.length)throw obsolete();
        // An older revision may finish while a newer correction waits in backoff.
        // Preserve its urgency and invalidations until that correction is covered.
        let dirty=0;
        if(graph.queue.scope(l.key)!.dirty){
          const pending=`SELECT 1 FROM events e WHERE e.k=? AND e.covered=0 AND e.retired=0 AND e.review=0 AND `;
          if(graph.db.get(pending+declaration(true)+" LIMIT 1",l.key))dirty=2;
          else if(graph.db.get(pending+declaration()+" LIMIT 1",l.key))dirty=1;
        }
        graph.db.run("UPDATE scopes SET lastSuccess=?,dirty=? WHERE k=?",graph.queue.now(),dirty,l.key);
        if(dirty<2)graph.db.run("DELETE FROM invalidated WHERE k=?",l.key);
      };
    }};
  };
}
