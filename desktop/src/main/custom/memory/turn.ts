import {projectLabel} from "../../../../../src/project-label";
import { randomUUID,randomInt } from "node:crypto";
import path from "node:path";
import {
  MAX_CONTEXT,MAX_EVIDENCE,MAX_PROJECT_RESULT,validContext,validProjectReply,validReadParams,
  type EvidenceItem,type ProjectContext,type ProjectTool,type ReadParams,
} from "../../../../../src/project-context";
import type { Citation,Coverage,LocalEvidence,Passage,Source } from "../../../shared/projects";
import type { ToolResult } from "../../../../../src/protocol";
import type { Authorization } from "./catalog";
import type { Projects } from "./service";
import {cut} from "./excerpt";
import {packBrief,type BriefSelection,type InspectBrief} from "./brief-page";
import { exactKeys,exactAllowed,retrievalQuery } from "./lexical";
import { sha } from "./paths";
import { unsafeText } from "./parse";

export const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
const error=(code="unavailable",message="本轮项目资料不可用，请重新核对授权和来源。"):ToolResult=>
  ({text:JSON.stringify({code,message}),isError:true});
const stop=()=>new Error("轮次、授权或来源已失效");
const status=(c:Coverage)=>c.scanning||c.clipped||c.pending||c.partial||c.skipped||c.failed||c.error||!c.lastScan?"partial":"complete";
const baseName=(s:Source)=>projectLabel(path.posix.basename(s.name),80);
const MAX_REQUESTS=6,MAX_BYTES=32*1024,MAX_TIME=20*60_000;
type Reader=Pick<Projects,"authorize"|"list"|"search"|"read"|"validate">;
export type Supplement={item:Omit<EvidenceItem,"ref">;local:Omit<LocalEvidence,"ref">;viaAlias?:boolean};
export type Extras={
  preferences?:ProjectContext["preferences"];
  records?:Supplement[];
  overview?:BriefSelection;
  inspect?:InspectBrief;
  dependencies?:Citation[]; // Local only. Includes links used for resolution even if their text was not sent.
  changed?:boolean;
  partial?:boolean;
  verify?:()=>boolean;
  prior?:ReadonlyMap<string,string>;
};
export type SourceTurn={
  owner:string;conversation:string;message:string;
  authorized:Authorization;
  valid:()=>boolean;
  extend?:(calls:number,bytes:number)=>Promise<boolean>;
};
type Cursor={at:number;key:string;stamp?:string};
type Payload={view?:ReadParams["view"];items:Record<string,unknown>[];coverage:"complete"|"partial";changed?:true;next?:string;method?:string;limit?:boolean};
type Prepared={row:Record<string,unknown>;local:LocalEvidence;source:Source};
const reference=(s:Source,p:Passage):Citation=>({id:s.id,version:s.version,part:p.part,through:p.through});
const maxCount=2; // initial budget plus one user-approved increase
/** Shared size and provenance rules for project evidence and approved chat history. */
export function composeEvidence(extras:Extras,coverage:ProjectContext["coverage"],candidates:Iterable<{item:EvidenceItem;local:LocalEvidence}>,query?:string,brief?:ReturnType<typeof packBrief>) {
  const context:ProjectContext={items:[],
    ...(brief?{overview:{items:brief.items,partial:brief.partial}}:{}),
    ...(extras.inspect?{overviewRead:true as const}:{}),...(coverage?{coverage}:{}),
    ...(extras.preferences?{preferences:extras.preferences}:{}),...(extras.changed?{changed:true}:{})};
  const refs:LocalEvidence[]=[...brief?.refs??[]];
  // Reserve bytes as well as slots. Redistribute the unused allowance of small records.
  const list=[...candidates];
  const sizes=list.slice(0,6).map(({item})=>Math.min(MAX_EVIDENCE,bytes(item))).sort((a,b)=>a-b);
  let remaining=MAX_CONTEXT-bytes(context)-48,cap=MAX_EVIDENCE;
  for(let i=0;i<sizes.length;i++){
    const fair=Math.floor(remaining/(sizes.length-i));
    if(sizes[i]>fair){cap=fair;break;}
    remaining-=sizes[i];
  }
  const precise=!!query&&!!exactKeys(query).length;
  // A labelled record is indivisible. Reserve the actual byte cost of the first two file hits
  // before spending the remaining space on such records, even when they are all distinct.
  const files=list.filter(c=>c.item.kind==="file").slice(0,2);
  const reserved=new Map(files.map(({item})=>[item,Math.min(precise?MAX_EVIDENCE:cap,bytes(item))+1]));
  let held=[...reserved.values()].reduce((n,cost)=>n+cost,0);
  for(const {item,local} of list) {
    held-=reserved.get(item)??0;
    if(context.items.length>=6){context.coverage="partial";break;}
    if(unsafeText([item.name,item.locator,item.excerpt].join("\n"))) {context.coverage="partial";continue;}
    // A long exact code may not fit a sixth of the budget. Keep the leading hits intact before sharing the rest.
    const room=Math.min(MAX_EVIDENCE,MAX_CONTEXT-bytes(context)-held-18);
    const labeled=!!local.section&&item.kind==="decision";
    const priority=precise&&(reserved.has(item)||context.items.length<2);
    const budget=priority||labeled?room:Math.min(cap,room);
    const fitted=budget<=0||labeled&&bytes(item)>budget?undefined:cut(item,budget,query);
    if(!fitted){context.coverage="partial";continue;}
    const {ref,...fields}=fitted;
    const fingerprint=sha(JSON.stringify([local.record,local.history,local.citation,fields]));
    const prior=labeled?undefined:extras.prior?.get(fingerprint);
    const pointer=prior?{...fitted,previous:prior,excerpt:"同一来源和版本，原文见先前的 ["+prior+"]。"}:undefined;
    const candidate=pointer&&bytes(pointer)<=room?pointer:fitted;
    const previous=candidate.previous;
    if(!validContext({...context,items:[candidate]}) ||
      bytes({...context,items:[...context.items,candidate]})>MAX_CONTEXT-16) {context.coverage="partial";continue;}
    if(candidate.limited)context.coverage="partial";
    context.items.push(candidate);
    refs.push({...local,ref,digest:sha(fitted.excerpt),fingerprint,previous,limited:candidate.limited,
      status:candidate.status,conflict:candidate.conflict,asOf:candidate.asOf});
  }
  if(!validContext(context))throw stop();
  return {context,refs};
}

/** One desktop message and one connection grant. All text stays transient. */
export class ProjectTurn {
  readonly grant=randomUUID();
  readonly refs=new Map<string,LocalEvidence>();
  private prefix=randomInt(1000,1_000_000)*1000;
  private acknowledged=new Map<string,Citation>();
  private drift=false;
  get changed(){return this.drift;}
  acknowledge(rows:LocalEvidence[]) {
    for(const c of this.extras?.dependencies??[])this.acknowledged.set(c.id+":"+c.version,c);
    for(const {citation} of rows)if(citation)this.acknowledged.set(citation.id+":"+citation.version,citation);
  }
  private async checkEarlier(body:Payload,delivered:LocalEvidence[]) {
    if(!this.drift&&this.acknowledged.size){
      const previous=[...this.acknowledged.values()];
      // Bound the number of re-reads per request, even across several pages of a large directory.
      if(previous.length>24)body.coverage="partial";
      const versions=new Map(delivered.flatMap(r=>r.citation?[[r.citation.id,r.citation.version] as const]:[]));
      if(previous.some(p=>versions.has(p.id)&&versions.get(p.id)!==p.version))this.drift=true;
      else {
        try {await this.db.validate(this.p,previous.slice(0,24),this.folder);}
        catch { this.check(); this.drift=true; }
      }
    }
    if(this.drift){body.changed=true;body.coverage="partial";}
  }
  private next=0;
  private calls=0;
  private total=0;
  private blocks=1;
  private expired=false;
  private abort=new AbortController();
  private prepared=false;
  private checking=false;
  get checkingSource(){return this.checking;}
  private approvalRequested=false;
  private cursors=new Map<string,Cursor>();
  private ids=new Set<string>();
  private chain=Promise.resolve();
  private deadline=Date.now()+MAX_TIME;
  private extras?:Extras;
  constructor(private db:Reader,readonly turn:SourceTurn) {}
  private get folder(){return this.turn.authorized.folder?.rel;}
  private get p(){return this.turn.authorized.projectId;}
  get usage(){return {calls:this.calls,bytes:this.total};}
  get canRead(){return this.turn.authorized.level==="full";}
  get valid(){
    try {this.check();return true;}catch{return false;}
  }
  private check(){
    const {authorized,valid,owner}=this.turn;
    if(this.expired || Date.now()>=this.deadline || authorized.owner!==owner || !valid() || this.extras?.verify?.()===false)throw stop();
    this.db.authorize(authorized);
  }
  end(){
    this.expired=true;
    this.abort.abort();
    this.cursors.clear();
    this.acknowledged.clear();
    this.ids.clear();
    this.refs.clear();
    this.extras=undefined;
  }
  private ref(){return "R"+(this.prefix+(++this.next));}
  private async verify(items:LocalEvidence[],initial=true,dependencies?:Citation[]) {
    this.check();
    const refs=items.flatMap(i=>i.citation?[i.citation]:[]);
    if(initial)refs.push(...this.extras?.dependencies??[]);
    if(dependencies)refs.push(...dependencies);
    if(refs.length){
      // A failed final source check cannot be downgraded to a plain user turn.
      this.checking=true;
      await this.db.validate(this.p,refs,this.folder);
      this.check();
      this.checking=false;
    }
  }
  async revalidate(){await this.verify([...this.refs.values()]);}
  private file(source:Source,part:Passage,excerptOnly:boolean,question=""):Prepared|undefined {
    const name=baseName(source),ref=this.ref(),title=part.heading?.replace(/\s+/g," ").trim()??"";
    if(!source.version || !part.text.trim() || unsafeText([name,part.locator,title,part.text].join("\n")))return;
    const keys=exactKeys(question);
    let heading=projectLabel(title,76);
    if(keys.length&&!exactAllowed(question,part.text)&&!exactAllowed(question,heading)) {
      const ids=exactKeys(title).filter(k=>keys.includes(k));
      if(ids.length)heading=ids.join(", ");
    }
    const locator=heading?part.locator+" · "+heading:part.locator;
    if(locator.length>192||unsafeText(locator))return;
    let item:EvidenceItem={ref,name,locator,version:source.version.slice(0,12),kind:"file",excerpt:part.text,
      ...(part.limited||source.state==="partial"?{limited:true}:{})};
    if(excerptOnly) {
      const result=cut(item,MAX_EVIDENCE,question);
      if(!result || (keys.length&&!exactAllowed(question,[result.excerpt,heading,name].join(" "))))return;
      item=result;
    }
    const local:LocalEvidence={ref,kind:"file",name,locator,observedAt:source.observedAt,digest:sha(item.excerpt),citation:reference(source,part),
      ...(item.limited?{limited:true}:{})};
    return {row:item,source,local};
  }
  async prepare(question:string,extras:Extras={}):Promise<ProjectContext> {
    if(this.extras)throw stop();
    this.extras=extras;
    this.check();
    const data=await this.db.search(this.p,retrievalQuery(question),16,this.folder);
    this.check();
    const candidates:{item:EvidenceItem;local:LocalEvidence}[]=[];
    let coverage:ProjectContext["coverage"]=extras.partial||data.truncated?"partial":status(data.coverage);
    const overview=extras.overview?packBrief(extras.overview,()=>this.ref()):undefined;
    const differences=extras.overview?.records.filter(r=>r.section==="stage"&&r.item.conflict)??[];
    for(const {item,local,viaAlias} of extras.records??[]) {
      if(item.kind!==local.kind || this.folder && (item.kind!=="decision" || !local.citation))continue;
      // The overview already carries the full record with its section and source. An alias can add new information.
      const resolved=local.record&&differences.some(r=>r.local.record===local.record)?{...item,conflict:true}:item;
      if(!viaAlias&&local.record&&overview?.refs.some(r=>r.record===local.record&&r.kind===resolved.kind&&
          r.status===resolved.status&&!!r.conflict===!!resolved.conflict))continue;
      const ref=this.ref();
      candidates.push({item:{...resolved,ref},local:{...local,ref}});
    }
    const files:{item:EvidenceItem;local:LocalEvidence}[]=[];
    for(const m of data.matches) {
      const record=this.file(m.source,m,true,question);
      if(!record){coverage="partial";continue;}
      if(differences.some(r=>r.item.kind==="file"&&r.local.citation?.id===m.source.id&&
          r.local.citation.version===m.source.version&&r.local.citation.part===m.part&&m.text.includes(r.item.excerpt))) {
        record.row.conflict=true;
        record.local.section="stage";
      }
      files.push({item:record.row as EvidenceItem,local:record.local});
    }
    // Reserve a place for the source and a counterexample even with a long list of related memories.
    const supplement=candidates.splice(4);
    const {context:result,refs:local}=composeEvidence(extras,coverage,[...candidates,...files.slice(0,2),...supplement,...files.slice(2)],question,overview);
    await this.verify(local);
    this.check();
    for(const e of local)this.refs.set(e.ref,e);
    this.prepared=true;
    return result;
  }
  call(grant:string,id:string,tool:ProjectTool,input:unknown,signal?:AbortSignal):Promise<ToolResult> {
    if(!this.prepared || grant!==this.grant || !this.canRead || !id || id.length>160 || this.ids.has(id) ||
        this.ids.size>=24 || !this.valid || !validReadParams(tool,input))return Promise.resolve(error());
    this.ids.add(id);
    const job=this.chain.then(()=>this.run(tool,input,signal)).catch(()=>error());
    this.chain=job.then(()=>{});
    return job;
  }
  private async more(signal?:AbortSignal) {
    if(this.approvalRequested || this.blocks>=maxCount || !this.turn.extend)return false;
    this.approvalRequested=true;
    const cancel=AbortSignal.any([this.abort.signal,AbortSignal.timeout(Math.max(1,this.deadline-Date.now())),...(signal?[signal]:[])]);
    cancel.throwIfAborted();
    const yes=await new Promise<boolean>((resolve,reject)=>{
      const onCancel=()=>reject(stop());
      cancel.addEventListener("abort",onCancel,{once:true});
      Promise.resolve().then(()=>this.turn.extend!(this.calls,this.total))
        .then(resolve,reject).finally(()=>cancel.removeEventListener("abort",onCancel));
    });
    this.check();
    signal?.throwIfAborted();
    if(yes)this.blocks++;
    return yes;
  }
  private async run(tool:ProjectTool,input:ReadParams,signal?:AbortSignal):Promise<ToolResult> {
    const limitMsg="本轮查阅额度已用完或没有追加，尚未读完。请说明范围，不推断余下内容。";
    this.check();signal?.throwIfAborted();
    const {cursor,...fields}=input;
    const key=sha(JSON.stringify([tool,fields.query,fields.type,fields.ref,fields.limit]));
    const slot=cursor?this.cursors.get(cursor):undefined;
    if(cursor && slot?.key!==key)return error();
    if(fields.query && unsafeText(fields.query))return error();
    if(this.calls>=MAX_REQUESTS*this.blocks && !await this.more(signal))return error('budget_exhausted',limitMsg);
    this.check();signal?.throwIfAborted();
    this.calls++;
    const body:Payload={items:[],coverage:"partial"};
    const start=slot?.at??0;
    let next:number|undefined,stamp:string|undefined;
    const delivered:LocalEvidence[]=[];
    const add=(data:Prepared)=>{
      const {row,local}=data;
      if(bytes({...body,items:[...body.items,row]})+96>MAX_PROJECT_RESULT)return false;
      body.items.push(row);
      delivered.push(local);
      return true;
    };
    let dependencies:Citation[]|undefined;
    if(tool==="project_overview") {
      if(!this.extras?.inspect||!fields.view)return error();
      const data=await this.extras.inspect(input);
      this.check();signal?.throwIfAborted();
      const result=packBrief(data,()=>this.ref(),fields.view);
      body.view=fields.view;
      body.items=result.items;
      body.coverage=result.partial?"partial":"complete";
      if(data.changed)body.changed=true;
      delivered.push(...result.refs);
      dependencies=data.dependencies;
    } else if(tool==="project_list_sources") {
      const page=await this.db.list(this.p,start,100,this.folder,fields.type??"*");
      this.check();
      body.coverage=status(page.coverage);
      stamp=page.stamp;
      if(page.total && !stamp)throw stop();
      const count=fields.limit??20;
      let i=0;
      for(const s of page.sources){
        if(body.items.length>=count)break;
        const name=baseName(s);
        if(!s.version || !s.count || fields.type && s.kind!==fields.type || unsafeText(name)) {i++;continue;}
        const ref=this.ref();
        if(!add({source:s,row:{ref,name,type:s.kind,version:s.version.slice(0,12),parts:s.count,coverage:s.state},
          local:{ref,kind:"file",name,observedAt:s.observedAt,digest:sha(name),limited:true,catalogue:true,citation:{id:s.id,version:s.version,part:0}}}))break;
        i++;
      }
      if(start+i<page.total)next=start+i;
    } else if(tool==="project_search") {
      const data=await this.db.search(this.p,fields.query!,80,this.folder);
      this.check();
      body.coverage=status(data.coverage);
      body.method=data.method;
      stamp=sha(JSON.stringify(data.matches.map(m=>[m.source.id,m.source.version,m.part])));
      for(let i=start;i<data.matches.length;i++){
        const hit=data.matches[i];
        const entry=this.file(hit.source,hit,true,fields.query);
        if(!entry){body.coverage="partial";continue;}
        if(body.items.length>=(fields.limit??10) || !add(entry)){next=i;break;}
      }
      if(data.truncated||data.matches.length>=80){body.limit=true;body.coverage="partial";}
    } else {
      const source=this.refs.get(fields.ref!)?.citation;
      if(!source)return error();
      const reading=await this.db.read(this.p,{...source,part:start},32,this.folder).catch(()=>undefined);
      this.check();
      if(!reading || source.id!==reading.source.id || source.version!==reading.source.version){
        this.drift=true;
        return error("source_changed","来源已改变或不可读，请重新检索。");
      }
      body.coverage=reading.source.state==="ready"?"complete":"partial";
      let expected=start;
      for(const part of reading.passages) {
        if(part.part!==expected++)throw stop();
        const entry=this.file(reading.source,part,false);
        if(!entry)throw stop();
        if(!add(entry)){next=part.part;break;}
      }
      next??=reading.next;
    }
    if(this.extras?.partial)body.coverage="partial";
    if(slot?.stamp!==undefined && slot.stamp!==stamp || next!==undefined && next<=start)throw stop();
    if(next!==undefined)body.next=randomUUID();
    if(unsafeText(body.items.map(i=>i.excerpt??i.name).join("\n")))throw stop();
    if(this.total+bytes(body)>MAX_BYTES*this.blocks && !await this.more(signal))return error('budget_exhausted',limitMsg);
    this.check();signal?.throwIfAborted();
    await this.checkEarlier(body,delivered);
    this.check();signal?.throwIfAborted();
    const text=JSON.stringify(body),size=Buffer.byteLength(text);
    if(size>MAX_PROJECT_RESULT)throw stop();
    if(this.total+size>MAX_BYTES*this.blocks)return error('budget_exhausted',limitMsg);
    if(tool==="project_overview"&&!validProjectReply(tool,body,fields.view))throw stop();
    await this.verify(delivered,false,dependencies);
    this.check();
    signal?.throwIfAborted();
    if(cursor)this.cursors.delete(cursor);
    if(body.next && next!==undefined)this.cursors.set(body.next,{at:next,key,stamp});
    this.total+=size;
    for(const e of delivered)this.refs.set(e.ref,e);
    return {text};
  }
}
