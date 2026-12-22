import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { pipelineLab, predicted, fake } from "./memory-v2-pipeline";
import { queueExtraction } from "../../src/main/custom/memory/v2/extract";
import { organizer, queueOrganization } from "../../src/main/custom/memory/v2/organize";
import { Pipeline } from "../../src/main/custom/memory/v2/pipeline";
import { Controls } from "../../src/main/custom/memory/v2/controls";
import type { MemoryState } from "../../src/shared/memory-v2";

export type ModelContext = {
  base:number; invalidated:number;observedOrder:string[][];
  events:{id:string;state:MemoryState;text:string;roles:string[];increment:boolean}[];
  pages:{id:string;kind:string;title:string;text:string;events:string[]}[];
};
export function organizeLab(t:TestContext) {
  const x=pipelineLab(t,{dailyCalls:100});
  const a=x.access,controls=new Controls(x.sources);
  const extract=async()=>{
    queueExtraction(x.graph,a,true);
    while(true){
      const code=await x.step(fake(rows=>({events:rows.map(row=>predicted(row,
        row.role==="user"?"requirement":row.role==="assistant"?"proposal":row.outcome==="failure"?"failure":"observation"))})));
      if(code==="idle")break;
      assert.equal(code,"completed");
    }
  };
  const run=async(fn:(data:ModelContext)=>unknown,stale=false)=>{
    queueOrganization(x.graph,a,true);
    const pipeline=new Pipeline(x.sources,async(input,options)=>{
      assert.equal(input.role,"consolidate");
      options.onSend();
      const data=JSON.parse(input.material) as ModelContext;
      const changes=fn(data);
      return {text:JSON.stringify({base:data.base-Number(stale),changes}),usage:{input:123,output:50}};
    },organizer(x.graph));
    return pipeline.one(a,new AbortController().signal);
  };
  const revision=()=>x.queue.scope(a.key)!.revision;
  const pages=()=>x.graph.pages(a.key);
  const events=()=>x.graph.recentEvents(a.key,100);
  return {...x,a,controls,extract,run,revision,pages,events};
}
