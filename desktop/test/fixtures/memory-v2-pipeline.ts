import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SavedSession } from "../../src/shared/types";
import type { MemoryPolicy, MemoryState } from "../../src/shared/memory-v2";
import type { MemoryModel } from "../../src/main/custom/memory/v2/contracts";
import { Graph } from "../../src/main/custom/memory/v2/graph";
import { Sources } from "../../src/main/custom/memory/v2/sources";
import { Pipeline } from "../../src/main/custom/memory/v2/pipeline";
import { memoryLab } from "./memory-v2-lab";
import { route } from "./memory-v2";

export type Sent = {id:string;text:string;role:string;outcome?:string};
export const predicted=(source:Sent,state:MemoryState="observation",text=source.text)=>({
  text,state,evidence:[{id:source.id,quote:source.text}],
});
export const fake=(fn:(rows:Sent[],data:string)=>unknown):MemoryModel=>async (input,options)=>{
  options.onSend();
  const result=fn(JSON.parse(input.material).sources,input.material);
  return {text:typeof result==="string"?result:JSON.stringify(result),usage:{input:30,output:8,costUSD:0.001}};
};
export function pipelineLab(t:TestContext,policy:Partial<MemoryPolicy>={}) {
  const x=memoryLab(t,policy), graph=new Graph(x.queue),dir=path.join(x.userData,"sessions");
  mkdirSync(dir,{mode:0o700});
  const off=new Set<string>();
  const sources=new Sources(graph,{files:{catalog:x.catalog,...x.db},history:()=>({dir,disabled:key=>off.has(key)})});
  const saved=(text:string,id=randomUUID() as string,at=x.now()+1):SavedSession=>({
    connectionId:"A",meta:{id:randomUUID(),surface:"chat",title:route.name,workspace:x.root,createdAt:at,updatedAt:at+3,
      model:"test",projectId:x.scope.id,connectionId:"A",memoryIdentity:x.full.destination,conversationKey:randomUUID()},
    items:[{kind:"user",id,at,text,delivery:"delivered",memorySource:true},
      {kind:"turn",id:randomUUID(),subtype:"success",at:at+3}],
    resume:{secret:"never read this",sessionId:"not-a-link",serverUrl:"ssh:a"},
  });
  const save=(s:SavedSession)=>{
    const file=path.join(dir,s.meta.id+".json");
    writeFileSync(file,JSON.stringify(s),{mode:0o600});
    return file;
  };
  const addTurn=(text:string,id?:string)=>{
    x.advance(Math.max(10,Date.now()-x.now()+1));
    const s=saved(text,id);save(s);
    sources.saved(x.access,s);
    return s;
  };
  const step=(model:MemoryModel)=>new Pipeline(sources,model).one(x.access,new AbortController().signal);
  return {...x,dir,graph,sources,off,saved,save,addTurn,step};
}
