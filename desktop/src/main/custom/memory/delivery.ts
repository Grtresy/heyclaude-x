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
import {projectBrief} from "./brief";

type Store=Pick<Projects,"outline"|"catalog"|"list"|"read"|"validate"|"search"|"authorize">;
export type EvidenceResources={
  db:Store;book:Knowledge;bank:()=>PrivateHistory;
  current:()=>boolean;
  extend?:SourceTurn["extend"];
};
export type EvidenceInput={
  meta:SessionMeta;id:string;text:string;
  valid:()=>boolean;read:boolean;brief?:boolean;overviewUnsupported?:boolean;
};
export type EvidencePayload={contextV1:ProjectContext;projectReadGrant?:string};
type Prior={stamp:string;refs:LocalEvidence[];briefStamp?:string};
const progress=/(?:项目(?:概览|背景|进展|进度)|上次的工作|接下来|(?:当前|目前|现在|项目)的?(?:进度|进展|阶段)|(?:到|处于)了?(?:哪个|哪一|什么)阶段|下一步|做到哪|最近(?:的)?变化|\b(?:current|which|what|project) (?:phase|stage)\b|\b(?:progress|overview|status)\b|what.?s next|where we left off)/i;
const obsolete=()=>new Error("本次记忆的范围已变化。消息没有发送，请重新核对。");
const denied:ToolResult={text:'{"code":"unavailable"}',isError:true};
const unique=(rows:LocalEvidence[])=>[...new Map(rows.filter(r=>r.fingerprint||r.citation&&!r.catalogue).map(r=>[r.fingerprint??"file:"+r.citation!.id+":"+r.citation!.version,r])).values()];
const MAX_ACTIVE=18;

/** One live SDK conversation. No text, authorization handles or prior indices persist across restarts. */
export class ConversationEvidence {
  private prior?:Prior;
  private changed=false;
  constructor(private resources:EvidenceResources) {}
  reset(changed=!!this.prior) {
    this.prior=undefined;
    this.changed||=changed;
  }
  begin(input:EvidenceInput) {
    const {meta}=input;
    if(!meta.memoryIdentity||!meta.conversationKey||!meta.connectionId||meta.memoryOff||meta.taskId||
       meta.forkedFrom||meta.startedBy||!input.text.trim()||input.text.trimStart().startsWith("/")||
       !meta.projectId&&meta.surface!=="chat")return;
    const {book,db,current}=this.resources;
    if(!current())throw obsolete();
    const settings=book.settings(meta.projectId);
    if(!settings.enabled){this.reset();return;}
    const auth=meta.projectId?db.catalog.access(meta.projectId,meta.connectionId):undefined;
    if(auth&&auth.destination!==meta.memoryIdentity)throw obsolete();
    const prefs=book.preferences(meta.projectId);
    const history=settings.history && (!meta.projectId || auth&&!auth.folder) ? this.resources.bank():undefined;
    if(!auth&&!prefs&&!history&&!this.prior&&!this.changed)return;
    const revision=book.readRevision(meta.projectId);
    const stamp=sha(JSON.stringify([meta.conversationKey,meta.memoryIdentity,meta.projectId,revision,auth?.id,history?.readRevision(meta.projectId)]));
    if(this.prior&&this.prior.stamp!==stamp)this.reset();
    const previous=this.prior?.refs??[];
    const eligible=!!(auth&&meta.surface==="chat"&&settings.projectOverview);
    const allow=!!input.brief&&eligible;
    const previousScope=allow&&!progress.test(input.text)?this.prior?.briefStamp:undefined;
    return new EvidenceJob(this.resources,{...input,brief:allow,overviewUnsupported:eligible&&!input.brief},auth,revision,history,previousScope,
      {preferences:prefs,changed:this.changed},previous,(refs,changed,overview)=>{
        const kept=unique([...(changed?[]:this.prior?.refs??[]),...refs.filter(r=>!r.previous)]);
        const briefStamp=overview??(changed?undefined:this.prior?.briefStamp);
        this.prior=kept.length||briefStamp?{stamp,briefStamp,refs:kept.slice(-MAX_ACTIVE)}:undefined;
        this.changed=false;
      });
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
  constructor(
    private resources:EvidenceResources,private input:EvidenceInput,private auth:Authorization|undefined,
    private revision:number,private history:PrivateHistory|undefined,private previousScope:string|undefined,private extras:Extras,
    private previous:LocalEvidence[],private save:(refs:LocalEvidence[],changed:boolean,overview?:string)=>void,
  ) {
    this.historyRevision=history?.readRevision(input.meta.projectId);
    if(auth)this.turn=new ProjectTurn(resources.db,{
      owner:input.meta.connectionId!,conversation:input.meta.conversationKey!,message:input.id,
      authorized:auth,valid:()=>this.valid,extend:resources.extend,
    });
  }
  get needsBrief(){return !!(this.context?.overview||this.context?.overviewRead);}
  get id(){return this.input.id;}
  get checkingSource(){return this.turn?.checkingSource===true;}
  get grant(){return this.input.read && this.turn?.canRead?this.turn.grant:undefined;}
  get valid(){
    try {
      const {input,auth,resources:{book,db,current}}=this;
      return !this.stop.signal.aborted&&!input.meta.memoryOff&&input.valid()&&current()&&book.readRevision(input.meta.projectId)===this.revision&&
        (!auth||db.catalog.valid(auth))&&(!this.history||this.history.readRevision(input.meta.projectId)===this.historyRevision)&&
        (!this.verifyHistory||this.verifyHistory());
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
    this.verifyHistory=undefined;
  }
  async prepare():Promise<EvidencePayload|undefined> {
    this.verify();
    if(this.prepared)throw obsolete();
    this.prepared=true;
    const {text,meta}=this.input;
    const {book,db}=this.resources;
    const auth=this.auth;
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
    const [decisions,selected]=await Promise.all([
      auth?book.select(auth,text):undefined,
      this.history?.selected(scope,this.stop.signal),
    ]);
    this.verify();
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
      // Only the current subtree contributes to this stamp. Include additions absent from prior citations.
      this.fileStamp=(await db.list(auth.projectId,0,1,auth.folder?.rel,"*")).stamp;
      this.verify();
      if(!this.fileStamp||this.previousScope!==this.fileStamp||this.extras.changed) {
        const page=await projectBrief(db,book,auth);
        this.verify();
        this.extras.overview=page;
        this.extras.dependencies=[...decisions?.dependencies??[],...page.dependencies];
        if(page.changed) {
          this.extras.changed=true;
          this.extras.prior=undefined;
          this.replace=true;
        }
      }
      if(this.grant)this.extras.inspect=async({view,query})=>{
        this.verify();
        if(view==="brief"||view==="changes")return projectBrief(db,book,auth,view==="changes");
        if(view==="decisions"&&query)return book.select(auth,query,true);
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
    if(this.turn) {
      const context=await this.turn.prepare(text,this.extras);
      this.verify();
      this.context=context;
      this.initial=[...this.turn.refs.values()];
    } else {
      if(!this.extras.records.length&&!this.extras.changed&&!this.extras.preferences)return;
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
    return {id:this.id,phase,
      ...(this.input.overviewUnsupported?{overviewUnsupported:true as const}:{}),
      ...(brief?{overview:{count:brief.items.length,partial:brief.partial,bytes:Buffer.byteLength(JSON.stringify(brief))}}:{}),
      refs:structuredClone([...this.initial,...this.issued]),
      calls:this.turn?.usage.calls??0,bytes:this.reportedBytes,coverage:this.incomplete||this.outstanding.size?"partial":this.context?.coverage,preferences:!!this.context?.preferences,
      changed:this.turn?.changed||this.context?.changed};
  }
  async call(grant:string,id:string,tool:ProjectTool,params:unknown,signal:AbortSignal):Promise<ToolResult> {
    if(!this.delivered||!this.turn||!this.grant||this.grant!==grant||!this.valid||signal.aborted)return denied;
    const result=await this.turn.call(grant,id,tool,params,signal);
    return this.valid&&!signal.aborted?result:denied;
  }
}
