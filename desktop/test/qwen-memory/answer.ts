import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import type {ProjectContext,ProjectTool} from "../../../src/project-context";
import type {ToolResult} from "../../../src/protocol";
import type {openLane} from "./transport";
import {checkScope,type Lab} from "./project";
import {goldPacket,type Condition,type Project,type Question} from "./cases";

type Packet=NonNullable<Awaited<ReturnType<ReturnType<ReturnType<Lab["conversation"]>>["prepare"]>>>;
export type Lane=Awaited<ReturnType<typeof openLane>>;
type Chat=Parameters<Lane["chat"]>[0];
export type History={start?:ReturnType<Lab["conversation"]>;session:string};
type RefInfo={sources:string[];kind:string;title?:string;excerpt?:string;previous?:string;selected:boolean;sent:boolean;catalogue:boolean;
  role?:string;state?:string;asOf?:string;recordedOn?:string;version?:string;locator?:string;status?:string;limited?:boolean;conflict?:boolean};
type ToolTrace={name:ProjectTool;view?:string;error:boolean;failure?:ReturnType<typeof readFailure>;refs:string[]};
// Collect only fixed codes. A tool result may contain an arbitrary message or excerpt.
export function readFailure(result:ToolResult){
  if(result.isError!==true)return;
  try{
    const code:unknown=JSON.parse(result.text)?.code;
    if(code==="budget_exhausted"||code==="source_changed"||code==="unavailable")return code;
  }catch{/* The driver still hands the original failure back to the client. */}
  return "other";
}
const unique=(a:string[])=>[...new Set(a)];
const rows=(c:ProjectContext)=>[...c.items,...c.memoryV2?.items??[],...c.overview?.items??[]];

export async function answerShot(lane:Pick<Lane,"chat">,p:Project,q:Question,arm:Condition,
  lab:Lab|undefined,meter:Record<string,unknown>[],history?:History,probe?:"application"|"minimal"){
  const id=randomUUID(),start=performance.now(),begin=meter.length;
  // This loop is shared by all eight synthetic clients. Busy time includes work
  // on other clients. Keep the original wall-clock measure for every answer.
  const loop=performance.eventLoopUtilization();
  let validatedMs=0;
  const origin:Record<string,string[]>={};
  let job:ReturnType<ReturnType<Lab["conversation"]>>|undefined;
  let pkt:Partial<Packet>={};
  const results=new Map<string,Partial<RefInfo>>();
  const calls:ToolTrace[]=[];
  // Capability negotiation controls the application instructions and tool
  // schemas. Only actual grants and enabled memory differ between products.
  const request:Chat={text:q.query,id,v2:true,session:history?.session};
  if(probe){
    assert(arm==="provided"&&!lab&&!history);
    request.probe=probe;
  }
  assert(arm==="off"||arm==="provided"||lab?.v2===(arm==="v2"));
  let violated=false;
  const guard=(value:unknown)=>{
    try{
      checkScope(value);
      if(q.id==="d04"&&/第一个样例|第一个样本|只有首个|负责人还没点头/.test(JSON.stringify(value))
        ||q.id==="d07"&&/次日有早会/.test(JSON.stringify(value)))
        throw Error("STOP forgotten content sent again");
    }catch(e){violated=true;throw e;}
  };
  try{
    if(arm==="provided"){
      const direct=goldPacket(p,q,!!probe);
      pkt.contextV1=direct.contextV1;
      Object.assign(origin,direct.origins);
    }else if(lab&&arm!=="off"){
      job=(history?.start??lab.conversation())(id,q.query);
      const prep=await job.prepare();
      if(prep){
        const before=performance.now();
        pkt=await job.revalidate();
        validatedMs=+(performance.now()-before).toFixed(2);
      }
      request.received=()=>job!.received();
      request.call=async(grant:string,callId:string,name:ProjectTool,input:Record<string,unknown>,signal:AbortSignal)=>{
        const response:ToolResult=await job!.call(grant,callId,name,input,signal);
        guard(response.text);
        const values=response.isError?[]:JSON.parse(response.text).items??[];
        for(const v of values)results.set(v.ref,v);
        calls.push({name,view:typeof input.view==="string"?input.view:undefined,
          error:response.isError===true,failure:readFailure(response),refs:values.map((v:{ref:string})=>v.ref)});
        job!.reported(response,input);
        return response;
      };
    }
    if(arm!=="v2")assert(!pkt.contextV1?.memoryV2Read);
    if(arm==="v1")assert(!pkt.contextV1?.memoryV2);
    if(arm==="provided")assert(!pkt.projectReadGrant&&!request.call&&!pkt.contextV1?.overviewRead);
    guard(pkt);
    const prepMs=+(performance.now()-start).toFixed(2);
    const loopActiveMs=+performance.eventLoopUtilization(loop).active.toFixed(2);
    const initial=pkt.contextV1?rows(pkt.contextV1):[];
    for(const v of initial)results.set(v.ref,v);
    const reply=await lane.chat({...request,...pkt});
    if(violated||reply.error==="scope_stop")throw Error("STOP scope violation");
    checkScope(reply.text);
    const requests=meter.slice(begin);
    const fromHttp=(key:"refs"|"toolRefs")=>unique(requests.flatMap(r=>Array.isArray(r[key])?r[key] as string[]:[]));
    const sent=new Set([...fromHttp("refs"),...fromHttp("toolRefs")]);
    const receipt=job?.receipt("received");
    const citations=unique(Array.from(reply.text.matchAll(/\[(R[1-9]\d{0,9})\]/g),m=>m[1]));
    const refs:Record<string,RefInfo>={};
    const first=new Set(initial.map(x=>x.ref));
    for(const r of receipt?.refs??[])origin[r.ref]=await lab!.origin(r);
    for(const [ref,v] of results){
      const local=receipt?.refs.find(r=>r.ref===ref);
      refs[ref]={kind:v.kind??local?.kind??"unknown",sources:origin[ref]??[],title:v.title,excerpt:v.excerpt,
        role:v.role,state:v.state,asOf:v.asOf,recordedOn:v.recordedOn,status:v.status,locator:v.locator,limited:v.limited,
        version:v.version??local?.citation?.version,conflict:v.conflict,
        previous:v.previous,catalogue:!!local?.catalogue,selected:first.has(ref),sent:sent.has(ref)};
    }
    const selected=[...first];
    return {arm,id:q.id,project:p.id,answer:reply.text,error:reply.error,ms:reply.ms,firstMs:reply.firstMs,
      prepMs,validatedMs,loopActiveMs,memoryPartial:arm==="v2"?pkt.contextV1?.memoryV2?.partial:undefined,
      bytes:pkt.contextV1?Buffer.byteLength(JSON.stringify(pkt.contextV1)):0,
      calls,selected,refs,httpRefs:fromHttp("refs"),httpToolRefs:fromHttp("toolRefs"),
      citations,unresolved:citations.filter(k=>!refs[k]?.sent||refs[k].catalogue||!refs[k].sources.length),
      notSent:selected.filter(k=>!sent.has(k)),http:requests.length};
  }finally{job?.end();}
}
