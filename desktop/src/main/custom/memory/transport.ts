import { projectSurface } from "../../../shared/memory-v2";
import type {ServerMsg,ServerCapabilities,ToolResult,ClientMsg} from "../../../../../src/protocol";
import type {SessionMeta,UserItem} from "../../../shared/types";
import type {ConversationEvidence,EvidenceJob} from "./delivery";

type Active={item:UserItem;job:EvidenceJob};
type Read=Extract<ServerMsg,{type:"tool_call";projectReadGrant:string}>;
type Ready=Extract<ServerMsg,{type:"ready"}>;
type Reply=Extract<ClientMsg,{type:"tool_result"}>;
const denied:ToolResult={text:'{"code":"unavailable"}',isError:true};

/** Never use the general tool replay cache for project evidence. */
export class MemoryTransport {
  private active?:Active;
  private suspect?:Active;
  private retryId?:string;
  private calls=new Map<string,AbortController>();
  private seen=new Set<string>();
  private cap?:ServerCapabilities;
  private declared=false;
  constructor(private evidence:ConversationEvidence|undefined,private emit:(i:UserItem)=>void){}
  offer(meta:SessionMeta,live:boolean) {
    const surface=meta.surface;
    if(!projectSurface(surface)||meta.taskId||meta.startedBy||meta.forkedFrom)return;
    if(!live)this.declared=!!this.evidence&&!!meta.memoryIdentity&&!meta.memoryOff;
    return {surface,capabilities:{assistantSurfaceV1:true,...(this.declared?
      {contextV1:true,personalV1:true,memoryActionV1:true,...(meta.projectId?{projectReadV1:true,projectBriefV1:true,memoryV2:true}:{})}:{})}};
  }
  ready(m:Ready,meta:SessionMeta) {
    if(m.capabilities?.assistantSurfaceV1!==true || !this.declared || m.capabilities.contextV1!==true ||
        m.capabilities.userMessageIds!==true)this.cap=undefined;
    else this.cap=m.capabilities;
    this.evidence?.reconnected(m.resumed==="live"&&this.cap?.memoryV2===true);
    if(this.suspect) {
      const {item,job}=this.suspect;
      if(m.resumed==="live"&&!m.busy&&item.delivery==="unconfirmed"&&job.valid&&this.enabled&&
         (!job.grant||this.allowRead(meta))&&(!job.needsBrief||this.cap?.projectBriefV1===true)&&
         (!job.needsPersonal||this.cap?.personalV1===true)&&(!job.needsMemory||this.cap?.memoryV2===true))this.retryId=item.id;
      else this.forgetRetry();
    }
  }
  get enabled(){return !!this.cap;}
  allowRead(meta:SessionMeta){return !!meta.projectId&&this.cap?.projectReadV1===true&&this.cap.cancel===true;}
  begin(meta:SessionMeta,id:string,text:string,valid:()=>boolean) {
    this.finish();
    if(!this.enabled)return;
    return this.evidence?.begin({meta,id,text,valid,read:this.allowRead(meta),brief:this.cap?.projectBriefV1===true,
      personal:this.cap?.personalV1===true,memoryV2:this.cap?.memoryV2===true});
  }
  retry(item:UserItem) {
    if(!this.suspect||this.suspect.item!==item||this.retryId!==item.id||!this.suspect.job.valid)
      throw new Error("无法确认旧资料是否仍适用。请先核对上一条的送达状态，再新发一条消息。");
    const job=this.suspect.job;
    this.retryId=undefined;
    this.suspect=undefined;
    return job;
  }
  restoreRetry(item:UserItem,job:EvidenceJob) {
    if(!job.valid||item.delivery!=="unconfirmed"||!this.enabled||this.active||this.suspect){job.end();return;}
    this.suspect={item,job};
    this.retryId=item.id;
  }
  private forgetRetry() {
    this.suspect?.job.end();
    this.suspect=undefined;
    this.retryId=undefined;
  }
  sent(item:UserItem,job:EvidenceJob) {
    this.finish();
    item.memoryReceipt=job.receipt("sent");
    this.active={item,job};
  }
  status(item:UserItem) {
    const r=item.memoryReceipt;
    if(!r||r.phase==="limited")return;
    if(item.delivery==="cancelled"||item.delivery==="unconfirmed"){
      r.phase=item.delivery;
      if(item.delivery==="cancelled"&&this.active?.item===item)this.finish();
      if(item.delivery==="cancelled"&&this.suspect?.item===item)this.forgetRetry();
    }
    if(item.delivery==="delivered"){
      r.phase="received";
      if(this.active?.item===item)this.active.job.received();
      if(this.suspect?.item===item)this.forgetRetry();
    }
  }
  disconnect(){
    this.forgetRetry();
    if(this.active&&["sending","unconfirmed"].includes(this.active.item.delivery??"")){
      this.suspect=this.active;
      this.active=undefined;
    }
    this.clearCalls();
    this.active?.job.end();
    this.active=undefined;
    this.cap=undefined;
    this.evidence?.disconnected();
  }
  private clearCalls(notify=false){
    this.seen.clear();
    for(const c of this.calls.values())c.abort(notify?"revoked":undefined);
    this.calls.clear();
  }
  finish(reset=false,notify=false){
    this.clearCalls(notify);
    this.active?.job.end();
    this.active=undefined;
    this.forgetRetry();
    if(reset)this.evidence?.reset();
  }
  lookupAudit(id:string){return this.active?.job.lookupAudit(id);}
  cancel(id:string){
    if(!this.seen.has(id))return false;
    this.calls.get(id)?.abort();
    return true;
  }
  async read(m:Read,send:(reply:Reply)=>boolean,started?:()=>void) {
    const active=this.active;
    const respond=(result:ToolResult)=>send({type:"tool_result",id:m.id,...result});
    if(!active||active.job.id!==m.messageId||!active.job.grant||m.projectReadGrant!==active.job.grant||
      !this.enabled||active.item.delivery!=="delivered"||this.seen.size>=24) {respond(denied);return;}
    if(this.seen.has(m.id))return;
    this.seen.add(m.id);
    started?.();
    const stop=new AbortController();
    this.calls.set(m.id,stop);
    let settled=false;
    const interrupted=()=>{
      if(settled)return;
      settled=true;
      active.job.interrupted();
      active.item.memoryReceipt=active.job.receipt("received");
      this.emit(active.item);
    };
    stop.signal.addEventListener("abort",()=>{
      interrupted();
      if(stop.signal.reason==="revoked")respond(denied);
    },{once:true});
    try {
      const result=await active.job.call(m.projectReadGrant,m.id,m.name,m.input,stop.signal).catch(()=>denied);
      if(stop.signal.aborted||this.active!==active)return;
      const {job,item}=active;
      if(!job.valid) {respond(denied);return;}
      if(!respond(result)||this.active!==active)return;
      job.reported(result,m.input);
      settled=true;
      item.memoryReceipt=job.receipt("received");
      this.emit(item);
    } finally {
      if(this.calls.get(m.id)===stop)this.calls.delete(m.id);
      if(!settled)interrupted();
    }
  }
}
