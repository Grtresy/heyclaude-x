import {randomInt} from "node:crypto";
import type {ProjectContext,ProjectTool} from "../../../../../src/project-context";
import type {ToolResult} from "../../../../../src/protocol";
import type {SessionMeta} from "../../../shared/types";
import type {EvidenceReceipt,LocalEvidence} from "../../../shared/projects";
import type {PrivateHistory} from "./history";
import type {Knowledge} from "./knowledge";
import type {Projects} from "./service";
import type {Authorization} from "./catalog";
import {ProjectTurn,composeEvidence,type Extras,type SourceTurn} from "./turn";
import {sha} from "./paths";
import { projectSurface } from "../../../shared/memory-v2";
import {projectBrief} from "./brief";
import {packMemory,type Recall} from "./v2/recall";
import type {BriefSelection} from "./brief-page";

type Store=Pick<Projects,"outline"|"catalog"|"list"|"read"|"validate"|"search"|"authorize">;
export type EvidenceResources={
  db:Store;book:Knowledge;bank:()=>PrivateHistory;
  current:()=>boolean;
  diagnostics?:(session:string,turn:string,project:string|undefined,personal:string,outcome:string)=>void;
  personal?:()=>{items:string[];revision:number;valid:()=>boolean};
  recall?:(auth:Authorization,personal:boolean)=>Recall|undefined;
  extend?:SourceTurn["extend"];
};
export type EvidenceInput={
  meta:SessionMeta;id:string;text:string;
  valid:()=>boolean;read:boolean;personal?:boolean;brief?:boolean;memoryV2?:boolean;overviewUnsupported?:boolean;
};
export type EvidencePayload={contextV1:ProjectContext;projectReadGrant?:string};
type Prior={stamp:string;personal?:boolean;refs:LocalEvidence[];briefStamp?:string};
const progress=/(?:项目(?:概览|背景|进展|进度)|上次的工作|接下来|(?:当前|目前|现在|项目)的?(?:进度|进展|阶段)|(?:到|处于)了?(?:哪个|哪一|什么)阶段|下一步|做到哪|最近(?:的)?变化|\b(?:current|which|what|project) (?:phase|stage)\b|\b(?:progress|overview|status)\b|what.?s next|where we left off)/i;
const obsolete=()=>new Error("本次记忆的范围已变化。消息没有发送，请重新核对。");
const denied:ToolResult={text:'{"code":"unavailable"}',isError:true};
const unique=(rows:LocalEvidence[])=>[...new Map(rows.filter(r=>r.fingerprint||r.citation&&!r.catalogue).map(r=>[r.fingerprint??"file:"+r.citation!.id+":"+r.citation!.version,r])).values()];
const MAX_ACTIVE=18;
// A restrictive request can narrow automatic retrieval, never grant additional access.
const withoutFiles=/(?:纯|只|仅)(?:能|许)?(?:靠|凭|用|依赖|使用|依据|根据)(?:本轮|自动|提供的|已有的?|以前的?|之前的?|跨会话|对话|项目|长期|历史|你[的]?|的|\s)*记忆|(?:不(?:要|用|许|得)?|勿|别|禁止)(?:去|再|自动)?(?:读(?:取)?|查(?:阅|看)?|搜索|检索|访问|打开|翻阅)[^，。！？\n]{0,14}(?:文件|资料|文档|目录|代码库)|\b(?:from memory only|(?:use|rely on) (?:only )?(?:your )?memory only|(?:do not|don't|without) (?:read(?:ing)?|open(?:ing)?|search(?:ing)?|access(?:ing)?) (?:any |the |project )*files?)\b/iu;
function permitted(data:BriefSelection,excluded?:Recall["excluded"]):BriefSelection {
  if(!excluded)return data;
  const records=data.records.filter(({local,item})=>!(local.citation&&excluded.legacyFile(local.citation.id))&&
    !(local.history&&excluded.session(local.history.key))&&!excluded.text(item.excerpt));
  return {...data,records,partial:data.partial||records.length!==data.records.length,
    dependencies:data.dependencies?.filter(c=>!excluded.legacyFile(c.id))};
}

/** One live SDK conversation. No text, authorization handles or prior indices persist across restarts. */
export class ConversationEvidence {
  private prior?:Prior;
  private resumable?:Pick<Prior,"stamp"|"briefStamp">;
  private changed=false;
  constructor(private resources:EvidenceResources) {}
  reset(changed=!!this.prior) {
    this.resumable=undefined;
    this.prior=undefined;
    this.changed||=changed;
  }
  disconnected(){
    const prior=this.prior;
    this.reset();
    if(prior?.briefStamp&&this.resources.recall)this.resumable={stamp:prior.stamp,briefStamp:prior.briefStamp};
  }
  reconnected(live:boolean){
    if(live&&this.resumable){
      // The very same SDK acknowledged this handoff. Do not retain old citations or tool grants.
      this.prior={...this.resumable,refs:[]};
      this.changed=false;
    }
    this.resumable=undefined;
  }
  begin(input:EvidenceInput) {
    const {meta}=input;
    if(!meta.memoryIdentity||!meta.conversationKey||!meta.connectionId||meta.memoryOff||meta.taskId||
       meta.forkedFrom||meta.startedBy||!input.text.trim()||input.text.trimStart().startsWith("/")||
       !meta.projectId&&!projectSurface(meta.surface))return;
    const {book,db,current}=this.resources;
    if(!current())throw obsolete();
    const settings=book.settings(meta.projectId);
    if(!settings.enabled){this.reset();return;}
    const auth=meta.projectId?db.catalog.access(meta.projectId,meta.connectionId):undefined;
    if(auth&&auth.destination!==meta.memoryIdentity)throw obsolete();
    const prefs=book.preferences(meta.projectId);
    const history=settings.history && (!meta.projectId || auth&&!auth.folder) ? this.resources.bank():undefined;
    const profile=input.personal?this.resources.personal?.():undefined;
    const personal=profile?.items.length?profile.items:undefined;
    const personalState=!input.personal?"unsupported":personal?"selected":"empty";
    if(!personal&&!auth&&!prefs&&!history&&!this.prior&&!this.changed){
      this.resources.diagnostics?.(meta.id,input.id,meta.projectId,personalState,meta.projectId?"denied":"unbound");
      return;
    }
    const revision=book.readRevision(meta.projectId);
    const recall=auth?this.resources.recall?.(auth,settings.projectPreferences):undefined;
    const stamp=sha(JSON.stringify([meta.conversationKey,meta.memoryIdentity,meta.projectId,revision,auth?.id,
      history?.readRevision(meta.projectId),recall?.stamp,profile?.revision,!!input.memoryV2]));
    if(this.prior&&this.prior.stamp!==stamp)this.reset();
    // Only received() records delivery. A live reconnect may restore the project
    // overview stamp, but never assumes the personal snapshot survived.
    const reusePersonal=!!personal&&this.prior?.personal===true;
    const previous=this.prior?.refs??[];
    const eligible=!!(auth&&projectSurface(meta.surface)&&settings.projectOverview);
    const allow=!!input.brief&&eligible;
    const previousScope=allow&&!progress.test(input.text)?this.prior?.briefStamp:undefined;
    this.resources.diagnostics?.(meta.id,input.id,meta.projectId,reusePersonal?"reused":personalState,
      !meta.projectId?"unbound":!auth?"denied":!settings.projectOverview?"disabled":
      !input.brief||!input.memoryV2?"unsupported":!recall?.enabled?"disabled":previousScope?"reused":"ready");
    return new EvidenceJob(this.resources,{...input,valid:()=>input.valid()&&(!profile||profile.valid()),brief:allow,overviewUnsupported:eligible&&!input.brief},auth,revision,history,previousScope,
      {personal:reusePersonal?undefined:personal,preferences:prefs,changed:this.changed,excluded:recall?.excluded},previous,recall,(refs,changed,overview)=>{
        const kept=unique([...(changed?[]:this.prior?.refs??[]),...refs.filter(r=>!r.previous)]);
        const briefStamp=overview??(changed?undefined:this.prior?.briefStamp);
        this.prior=personal||kept.length||briefStamp?{stamp,personal:!!personal,briefStamp,refs:kept.slice(-MAX_ACTIVE)}:undefined;
        this.changed=false;
      },reusePersonal?personal:undefined);
  }
}

export class EvidenceJob {
  private turn?:ProjectTurn;
  private stop=new AbortController();
  private historyRevision?:number;
  private fileStamp?:string;
  private verifyHistory?:()=>boolean;
  private delivered=false;
  private prepared=false;
  private initial:LocalEvidence[]=[];
  private issued:LocalEvidence[]=[];
  private incomplete=false;
  private reportedBytes=0;
  private outstanding=new Set<string>();
  private replace=false;
  private context?:ProjectContext;
  private readonly memoryOnly:boolean;
  constructor(
    private resources:EvidenceResources,private input:EvidenceInput,private auth:Authorization|undefined,
    private revision:number,private history:PrivateHistory|undefined,private previousScope:string|undefined,private extras:Extras,
    private previous:LocalEvidence[],private recall:Recall|undefined,private save:(refs:LocalEvidence[],changed:boolean,overview?:string)=>void,
    private reusedPersonal?:string[],
  ) {
    this.extras.audit=[];
    this.extras.lookups=new Map();
    this.historyRevision=history?.readRevision(input.meta.projectId);
    this.memoryOnly=!!auth&&withoutFiles.test(input.text);
    if(auth&&!this.memoryOnly)this.turn=new ProjectTurn(resources.db,{
      owner:input.meta.connectionId!,conversation:input.meta.conversationKey!,message:input.id,
      authorized:auth,valid:()=>this.valid,extend:resources.extend,
    });
  }
  get audit(){return this.extras.audit;}
  lookupAudit(id:string){return this.extras.lookups?.get(id);}
  get needsBrief(){return !!(this.context?.overview||this.context?.overviewRead);}
  get needsPersonal(){return !!this.context?.personal;}
  get needsMemory(){return !!(this.context?.memoryV2||this.context?.memoryV2Read);}
  get id(){return this.input.id;}
  get checkingSource(){return this.turn?.checkingSource===true;}
  get grant(){return this.input.read && this.turn?.canRead?this.turn.grant:undefined;}
  get valid(){
    try {
      const {input,auth,resources:{book,db,current}}=this;
      return !this.stop.signal.aborted&&!input.meta.memoryOff&&input.valid()&&current()&&book.readRevision(input.meta.projectId)===this.revision&&
        (!auth||db.catalog.valid(auth))&&(!this.history||this.history.readRevision(input.meta.projectId)===this.historyRevision)&&
        (!this.verifyHistory||this.verifyHistory())&&(!this.recall||this.recall.valid());
    } catch{return false;}
  }
  private verify(){if(!this.valid)throw obsolete();}
  end(){
    this.stop.abort();
    this.turn?.end();
    this.context=undefined;
    this.initial=[];
    this.previous=[];
    this.issued=[];
    this.outstanding.clear();
    this.extras={};
    this.reusedPersonal=undefined;
    this.verifyHistory=undefined;
    this.recall=undefined;
  }
  async prepare():Promise<EvidencePayload|undefined> {
    this.verify();
    if(this.prepared)throw obsolete();
    this.prepared=true;
    const {text,meta}=this.input;
    const {book,db}=this.resources;
    const auth=this.auth;
    if(this.memoryOnly){
      if(!this.input.brief||!this.input.memoryV2||!this.recall?.enabled){
        if(!this.extras.personal&&!this.extras.changed&&!this.extras.preferences)return;
        this.context=composeEvidence(this.extras,undefined,[],text).context;
        return {contextV1:this.context};
      }
      const selection=await this.recall.select(text,meta.conversationKey!,this.stop.signal,undefined,undefined,false,true,this.extras.audit);
      this.verify();
      let next=randomInt(1000,1_000_000)*1000;
      const memory=packMemory(selection,()=>"R"+next++);
      const {context,refs}=composeEvidence(this.extras,undefined,[],text,undefined,memory);
      this.initial=refs;
      this.context=context;
      return {contextV1:context};
    }
    if(this.previous.length) {
      const files=this.previous.flatMap(r=>r.citation?[r.citation]:[]);
      try {
        if(auth&&files.length)await db.validate(auth.projectId,files,auth.folder?.rel);
        this.verify();
        this.extras.prior=new Map(this.previous.filter(r=>r.fingerprint).map(r=>[r.fingerprint!,r.ref]));
      } catch {this.verify();this.replace=true;this.extras.changed=true;}
      this.verify();
    }
    const scope={owner:meta.connectionId!,identity:meta.memoryIdentity!,project:meta.projectId,exclude:meta.conversationKey};
    const [choices,selected]=await Promise.all([
      auth?book.select(auth,text):undefined,
      this.history?.selected(scope,this.stop.signal),
    ]);
    this.verify();
    const excluded=this.extras.excluded;
    const decisions=choices&&permitted(choices,excluded);
    if(selected&&excluded) {
      const n=selected.out.length;
      selected.out=selected.out.filter(r=>!excluded.session(r.link.key)&&!excluded.text(r.row.text));
      selected.partial||=n!==selected.out.length;
    }
    const confirmed=decisions?.records.filter(r=>r.item.status==="confirmed"&&!r.item.conflict&&!r.viaAlias).map(r=>r.item.excerpt);
    const history=selected?this.history?.rank(scope,text,selected,confirmed):undefined;
    this.verifyHistory=history?.verify;
    this.verify();
    if(history?.changed||decisions?.changed) {
      this.extras.changed=true;
      this.extras.prior=undefined;
      this.replace=true;
    }
    this.extras.records=[...decisions?.records??[],...history?.records??[]];
    this.extras.partial=!!(history?.partial||decisions?.partial);
    this.extras.dependencies=decisions?.dependencies;
    if(auth&&this.input.brief) {
      const memory=this.input.memoryV2&&this.recall?.enabled?this.recall:undefined;
      // Only the current subtree contributes to this stamp. Include additions absent from prior citations.
      this.fileStamp=auth.conversationOnly?auth.epoch:(await db.list(auth.projectId,0,1,auth.folder?.rel,"*")).stamp;
      this.verify();
      if(!this.fileStamp||this.previousScope!==this.fileStamp||this.extras.changed) {
        const [raw,selection]=await Promise.all([projectBrief(db,book,auth),
          memory?.select(text,scope.exclude!,this.stop.signal,undefined,undefined,!!this.grant,false,this.extras.audit)]);
        const page=permitted(raw,excluded);
        this.verify();
        this.extras.overview=page;
        this.extras.memory=selection;
        this.extras.dependencies=[...decisions?.dependencies??[],...page.dependencies??[],...selection?.dependencies??[]];
        if(page.changed) {
          this.extras.changed=true;
          this.extras.prior=undefined;
          this.replace=true;
        }
      }
      if(this.grant&&memory)this.extras.inspectMemory=(view,query,signal,link,audit)=>
        memory.select(query,scope.exclude!,signal,view,link,false,false,audit);
      if(this.grant)this.extras.inspect=async({view,query})=>{
        this.verify();
        if(view==="brief"||view==="changes")return permitted(await projectBrief(db,book,auth,view==="changes"),excluded);
        if(view==="decisions"&&query)return permitted(await book.select(auth,query,true),excluded);
        if(view==="history"&&query&&this.history&&selected&&!auth.folder) {
          const found=this.history.rank(scope,query,selected);
          if(!found.verify())throw obsolete();
          const previous=this.verifyHistory;
          this.verifyHistory=()=>!!found.verify()&&(!previous||previous());
          return {...found,records:found.records.map(r=>({...r,section:"history" as const}))};
        }
        throw obsolete();
      };
    }
    // A changed reference invalidates earlier evidence, including the profile.
    if(this.extras.changed&&this.reusedPersonal)this.extras.personal=this.reusedPersonal;
    if(this.turn) {
      const context=await this.turn.prepare(text,this.extras);
      this.verify();
      this.context=context;
      this.initial=[...this.turn.refs.values()];
    } else {
      if(!this.extras.records.length&&!this.extras.changed&&!this.extras.personal&&!this.extras.preferences)return;
      const base=randomInt(1000,1_000_000)*1000;
      const {context,refs}=composeEvidence(this.extras,history?.partial?"partial":undefined,
        this.extras.records.map(({item,local},i)=>{
          const ref="R"+(base+i);
          return {item:{...item,ref},local:{...local,ref}};
        }),text);
      this.context=context;
      this.initial=refs;
    }
    this.verify();
    return {contextV1:this.context,...this.grant?{projectReadGrant:this.grant}:{}};
  }
  async revalidate(){
    this.verify();
    if(!this.context||this.delivered)throw obsolete();
    await this.turn?.revalidate();
    this.verify();
    return {contextV1:this.context,...this.grant?{projectReadGrant:this.grant}:{}};
  }
  received(){
    if(!this.delivered&&this.context&&this.valid) {
      this.turn?.acknowledge(this.initial);
      this.save(this.initial,this.replace,this.fileStamp);
      this.delivered=true;
    }
  }
  interrupted(){this.incomplete=true;}
  /** Only the specific result handed to the live socket joins the answer's receipt. */
  reported(result:ToolResult,input?:Record<string,unknown>) {
    if(!this.delivered||!this.turn||!this.valid)return;
    if(result.isError){this.incomplete=true;return;}
    this.reportedBytes+=Buffer.byteLength(result.text);
    const data=JSON.parse(result.text) as {items:{ref:string;limited?:boolean}[];coverage:string;limit?:boolean;next?:string};
    if(typeof input?.cursor==="string")this.outstanding.delete(input.cursor);
    if(data.next)this.outstanding.add(data.next);
    if(data.coverage!=="complete"||data.limit||data.items.some(i=>i.limited))this.incomplete=true;
    const rows=data.items.flatMap(({ref})=>{
      const row=this.turn!.refs.get(ref);
      return row?[row]:[];
    });
    this.turn.acknowledge(rows);
    this.issued.push(...rows);
    this.save(rows,false);
  }
  receipt(phase:EvidenceReceipt["phase"]):EvidenceReceipt {
    const brief=this.context?.overview;
    const memory=this.context?.memoryV2;
    return {id:this.id,phase,
      ...(this.input.overviewUnsupported?{overviewUnsupported:true as const}:{}),
      ...(brief?{overview:{count:brief.items.length,partial:brief.partial,bytes:Buffer.byteLength(JSON.stringify(brief))}}:{}),
      ...(this.context?.personal?{personalCount:this.context.personal.length}:{}),
      ...(memory?{memoryV2:{count:memory.items.length,partial:memory.partial,bytes:Buffer.byteLength(JSON.stringify(memory))}}:{}),
      refs:structuredClone([...this.initial,...this.issued]),
      calls:this.turn?.usage.calls??0,bytes:this.reportedBytes,coverage:this.incomplete||this.outstanding.size?"partial":this.context?.coverage,
      preferences:!!this.context?.preferences||!!memory?.preferences?.length,
      changed:this.turn?.changed||this.context?.changed};
  }
  async call(grant:string,id:string,tool:ProjectTool,params:unknown,signal:AbortSignal):Promise<ToolResult> {
    if(!this.delivered||!this.turn||!this.grant||this.grant!==grant||!this.valid||signal.aborted)return denied;
    const result=await this.turn.call(grant,id,tool,params,signal);
    return this.valid&&!signal.aborted?result:denied;
  }
}
