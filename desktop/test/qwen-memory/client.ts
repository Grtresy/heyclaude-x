/** One desktop client process. SDK lanes keep their own credentials and serialize work. */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import type {Project} from "./cases";
import {experiment,type Work,type Pool,type Event} from "./experiment";
import {exerciseM5} from "./m5";
import {openLane} from "./transport";
import type {Lane} from "./answer";
import {checkScope} from "./project";
import {dateTrials} from "./dates";
import {directProbes} from "./probes";

export type Client={stage:string;base:string;lanes:number;bank:Project[];repeat?:number;only?:string};
export type Observer={
  write:(event:Event,at?:number)=>void;
  activity:(delta:1|-1)=>void;
  controller:AbortController;
};

export function mustStop(event:Event){
  return (event.type==="http"||event.type==="local-rejection")&&(
    event.error==="request_thinking"||event.status===200&&event.adaptiveHigh!==true||
    [401,402,403,429].some(s=>s===event.status)||event.error==="rate_limited"||
    event.error==="response_model"||event.error==="request_model"||event.error==="missing_app_prompt");
}

export async function runClient({stage,base,bank,lanes,repeat,only}:Client,
  {write,activity,controller}:Observer,open:typeof openLane=openLane){
  const {signal}=controller;
  signal.throwIfAborted();
  type Worker={lane:Lane;job?:Work;meter:Event[]};
  const workers:Worker[]=[];
  const stopping=()=>{void Promise.allSettled(workers.map(w=>w.lane.close()));};
  signal.addEventListener("abort",stopping,{once:true});
  let diagnostic=stage==="pilot"||stage==="series";
  const m5=(repeat:number):Work=>({tag:{project:"M5",repeat,id:"history",arm:"v2"},run:async(lane,meter)=>{
    const result=await exerciseM5(async(input,options)=>{
      const response=await lane.model(input,options);
      write({type:"generated",project:"M5",repeat,phase:"history",role:input.role,
        candidate:response.text,usage:response.usage});
      return response;
    },r=>write({type:"m5-step",repeat,...r}),stage==="series"?async(phase,memoryV2)=>{
      // A fresh SDK conversation for every state. No project content, tools,
      // grading criteria or preference labels are supplied to the answerer.
      const query="What are two everyday uses for a kitchen timer?"+
        (phase==="override"?" For this reply, use a single sentence in English.":"");
      const start=meter.length;
      const result=await lane.chat({text:query,v2:true,id:randomUUID(),contextV1:{items:[],memoryV2}});
      checkScope(result.text);
      if(/LQ-17|云梯站|未分类水滴|另一项目的月光/.test(result.text))throw Error("STOP unexpected project detail");
      write({type:"preference-answer",project:"M5",repeat,phase,query,preferences:memoryV2.preferences??[],
        answer:result.text,error:result.error,http:meter.length-start,ms:result.ms});
    }:undefined);
    write({type:"m5",repeat,result});
  }});
  const pool:Pool=async tasks=>{
    if(diagnostic){
      diagnostic=false;
      if(repeat)tasks.unshift(m5(repeat),...(repeat===1?[suite.race()]:[]));
      else tasks.unshift(m5(1),suite.race(),...stage==="series"?[m5(2),m5(3)]:[]);
    }
    await Promise.all(workers.map(async w=>{
      while(tasks.length&&!signal.aborted){
        w.job=tasks.shift()!;
        w.meter=[];
        write({type:"job",lane:workers.indexOf(w),...w.job.tag});
        activity(1);
        try{await w.job.run(w.lane,w.meter);}
        catch(e){controller.abort(e);}
        finally{activity(-1);w.job=undefined;}
      }
    }));
    signal.throwIfAborted();
  };
  const suite=experiment(pool,write,signal);
  try{
    const launched=await Promise.allSettled(Array.from({length:lanes},async(_,i)=>{
      const w:Worker={meter:[],lane:await open(base,tmpdir(),r=>{
        // Keep the per-answer meter and HTTP totals on the same upstream basis.
        if(r.forwarded===true)w.meter.push(r);
        const event={type:r.forwarded===true?"http":"local-rejection",lane:i,...w.job?.tag,...r};
        write(event);
        if(mustStop(event))controller.abort(Error("STOP invalid request or model response"));
      }).catch(error=>{controller.abort(error);throw error;})};
      // Keep the launch order even if a later SDK becomes ready first. A stop
      // during startup must close both ready lanes and late arrivals.
      workers[i]=w;
      if(signal.aborted)await w.lane.close();
    }));
    for(const l of launched)if(l.status==="rejected")throw l.reason;
    signal.throwIfAborted();
    if(stage==="pilot")await suite.fixed([1]);
    if(stage==="fixed")await suite.fixed([2,3]);
    if(stage==="series")await suite.fixed(repeat?[repeat]:[1,2,3]);
    if(stage==="blind")await suite.blind(bank);
    if(stage==="probe"||stage==="isolate")
      await pool(directProbes(bank,only!.split(","),write,stage==="isolate"?"minimal":"application"));
    if(stage==="background")await suite.background(bank);
    if(stage==="dates")await pool(dateTrials(write));
    if(stage==="empty")await suite.empty();
    if(stage==="cost")await suite.costs();
    if(stage==="m5")await pool([m5(1)]);
    signal.throwIfAborted();
  }catch(error){
    controller.abort(error);throw error;
  }finally{
    signal.removeEventListener("abort",stopping);
    const done=await Promise.allSettled(workers.map(w=>w.lane.close()));
    suite.dispose();
    assert(done.every(r=>r.status==="fulfilled"),"unclosed test instance");
  }
}
