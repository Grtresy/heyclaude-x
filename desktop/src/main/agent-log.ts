import {createHash,randomUUID} from "node:crypto";
import type {ChatItem,SessionMeta,ToolItem,UserItem} from "../shared/types";
import {ConnectionLog} from "./remote/connection-log";
import type {MemoryModel} from "./custom/memory/v2/contracts";
import {MemoryModelError} from "../../../src/memory-model";

const events=["connect","connect_failed","established","closed","retry","gave_up","bad_message",
  "prompt","selection","evidence","recall","delivery","lookup","decision","tool","turn","compaction","background","error",
  "model_start","model_end","cache_section","project_queue","project_change","memory_action","personal_settings","personal_queue","personal_result","personal_wait"] as const;
type Event=typeof events[number];
const labels=new Set(("chat code opus sonnet haiku other auto ready success failed interrupted offline unavailable rejected received "+
  "preparing limited unsupported cancelled timeout invalid quota busy unconfirmed delivered sending sent empty disabled ineligible unavailable stale "+
  "unbound reused selected omitted done pending running awaiting denied allow deny always readonly mode rule user session server native "+
  "read_file write_file edit_file bash grep glob todo agent project_search project_read project_overview "+
  "background-task monitor wakeup extract consolidate personal project settings pause resume run stop remember correct forget accept undoBatch "+
  "removePreference restore promote import automatic manual rules format limits history batch urgent weekly update saved assist adoptDeclaration dismissDeclaration batch age budget threshold idle backoff no_connection foreground locked").split(" "));
const numbers=new Set(("ttl position ms personal memories references cited citedMemory lookups bytes files overview turns input output read write cost "+
  "pending running failed retries corrections waiting added removed accepted dismissed active samples skipped revision attempts contextBefore before after").split(" "));
const flags=new Set("projectBound scheduled child fork changed partial enabled automatic urgent privateMode appended error mainOnly citedHere".split(" "));
const codes=new Set("surface stage outcome source tool model action trigger".split(" "));
const refs=new Set("session turn project call job memory section".split(" "));
const tag=(s:string)=>createHash("sha256").update(s).digest("hex").slice(0,16);
type Fields=Record<string,unknown>;

/** Only emit closed categories, numeric counters and opaque join keys. Do not spread caller objects into the log. */
export class AgentLog {
  private sink:ConnectionLog;
  constructor(file:string,limit=16*1024*1024){this.sink=new ConnectionLog(file,limit);}
  write(event:Event,fields:Fields={}){
    try{
      if(!events.includes(event))return;
      const safe:Record<string,string|number|boolean>&{event:string}={v:1,event};
      for(const [k,v] of Object.entries(fields)){
        if(numbers.has(k)&&typeof v==="number"&&Number.isFinite(v)&&v>=0)safe[k]=v;
        if(flags.has(k)&&typeof v==="boolean")safe[k]=v;
        if(typeof v!=="string"||!v)continue;
        if(codes.has(k))safe[k]=labels.has(v)?v:"other";
        if(refs.has(k))safe[k]=tag(v);
      }
      this.sink.write("agent",safe);
    }catch{/* Diagnostics must never change the result of an operation. */}
  }
  model(run:MemoryModel,project?:string):MemoryModel{
    return async(input,options)=>{
      const base={project,job:randomUUID(),stage:input.role,source:project?"project":"personal",model:family(options.model)};
      const start=Date.now();
      this.write("model_start",base);
      try{
        const result=await run(input,options),u=result.usage;
        u.layout?.forEach((b,position)=>this.write("cache_section",{...base,position,revision:1,stage:b.kind,section:b.hash,bytes:b.bytes,ttl:b.ttl}));
        this.write("model_end",{...base,outcome:"success",ms:Date.now()-start,input:u.input,output:u.output,
          cost:u.costUSD,read:u.cache?.read,write:u.cache?.write});
        return result;
      }catch(e){
        this.write("model_end",{...base,ms:Date.now()-start,outcome:e instanceof MemoryModelError?e.code:"failed"});
        throw e;
      }
    };
  }
}
function family(model:string){return /opus/i.test(model)?"opus":/sonnet/i.test(model)?"sonnet":/haiku/i.test(model)?"haiku":"other";}

export class TurnLog {
  private current?:UserItem;
  constructor(private log:AgentLog,private meta:()=>SessionMeta){}
  write(event:string,fields:Fields={}){
    if(!events.includes(event as Event))return;
    const m=this.meta();
    if(!m||m.memoryOff)return;
    this.log.write(event as Event,{session:m.id,turn:this.current?.id,surface:m.surface,project:m.projectId,projectBound:!!m.projectId,
      scheduled:!!m.taskId,child:!!m.startedBy,fork:!!m.forkedFrom,...fields});
  }
  receipt(event:"recall"|"delivery"|"lookup",item:UserItem,outcome?:string,ms?:number){
    const r=item.memoryReceipt;
    this.write(event,{turn:item.id,ms,outcome:outcome??r?.phase??item.delivery,stage:item.delivery,
      personal:r?.personalCount??0,memories:r?.memoryV2?.count??0,overview:r?.overview?.count,
      partial:r?.memoryV2?.partial||r?.overview?.partial||r?.coverage==="partial",changed:r?.changed,
      references:r?.refs.length,files:r?.refs.filter(x=>x.kind==="file").length,lookups:r?.calls,bytes:r?.bytes});
  }
  tool(item:ToolItem){
    this.write("tool",{call:item.id,tool:item.name,outcome:item.status,source:item.decidedBy,child:!!item.parentId,
      ms:item.endedAt&&item.startedAt?item.endedAt-item.startedAt:undefined});
  }
  item(item:ChatItem,items:ChatItem[]){
    if(this.meta().memoryOff)return;
    switch(item.kind){
      case "user":
        if(!item.appended)this.current=item;
        this.write("prompt",{turn:item.id,appended:!!item.appended,enabled:!!item.memorySource});break;
      case "tool":this.tool(item);break;
      case "error":this.write("error");break;
      case "event":this.write("background",{source:item.source});break;
      case "compaction":this.write("compaction",{outcome:item.state,before:item.preTokens,after:item.postTokens});break;
      case "turn":{
        const refs=this.current?.memoryReceipt?.refs??[],used=new Set<string>();
        if(refs.length&&this.current){
          for(let i=items.length-1;i>=0;i--){
            const row=items[i];
            if(row.id===this.current.id)break;
            if(row.kind==="assistant"&&!row.intermediate)
              for(const match of row.text.matchAll(/\[(R\d+)\]/g))used.add(match[1]);
          }
        }
        const u=item.usage,cited=refs.filter(r=>used.has(r.ref));
        for(const r of refs.slice(0,32))if(r.memoryV2)this.write("evidence",{
          memory:r.memoryV2.id,revision:r.memoryV2.version,citedHere:used.has(r.ref)});
        this.write("turn",{outcome:item.subtype,model:family(this.meta().model),ms:item.durationMs,cost:item.costUsd,
          contextBefore:item.contextBefore,turns:item.turns,input:u?.inputTokens,output:u?.outputTokens,read:u?.cacheReadTokens,
          write:u?.cacheWriteTokens,mainOnly:u?.mainOnly,references:refs.length,cited:cited.length,citedMemory:cited.filter(r=>r.memoryV2).length});
        this.current=undefined;
      }
    }
  }
}
