/** Real fork/IPC and project stores. No listener, SDK server, or external data. */
import assert from "node:assert/strict";
import {test} from "node:test";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import type {Project} from "./cases";
import type {Event} from "./experiment";
import {runClient,type Observer} from "./client";
import type {openLane} from "./transport";
import {plan,runClients,serveClient} from "./shards";
import {fake,predicted} from "../fixtures/memory-v2-pipeline";

const base="http://127.0.0.1:17770";
const entry=new URL(import.meta.url);
const forked=!!process.env.HCX_QWEN_CLIENT;
const stub:typeof openLane=async(url,root,observe)=>{
  assert.equal(root,tmpdir());
  if(forked)assert(!process.env.HCX_QWEN_CLIENT&&!process.env.HCX_QWEN_SHARD&&!process.env.HCX_SENTINEL);
  let closed=false;
  const record=(role:string,refs:string[]=[])=>{
    assert(!closed);
    observe({role,refs,status:url.endsWith(":17771")?429:200,forwarded:true,adaptiveHigh:true,thinking:true,pid:process.pid,root});
    if(role==="chat"&&url.endsWith(":17772")&&path.basename(process.cwd())==="0")throw Error("STOP synthetic safety check");
  };
  const model=fake((rows,data)=>rows?{events:rows.map(row=>predicted(row,row.outcome==="failure"?"failure":
    row.role==="assistant"?"proposal":row.role==="user"?"requirement":"observation"))}:
    {base:JSON.parse(data).base,changes:[]});
  return {
    model:async(input,options)=>{record(input.role);return model(input,options);},
    chat:async q=>{
      await delay(4);
      q.received?.();
      const c=q.contextV1;
      record("chat",[...c?.items??[],...c?.overview?.items??[],...c?.memoryV2?.items??[]].map(v=>v.ref));
      return {text:"fixture",ms:4,tools:[]};
    },
    close:async()=>{closed=true;},
  };
};
function samples():Project[]{
  return Array.from({length:10},(_,i)=>{
    const id="art"+(10-i),date="2026-12-03";
    return {id,name:id,sources:[
      ...Array.from({length:4},(_,j)=>({id:"s"+j,kind:"session" as const,date,user:"仅供隔离测试的说明 "+id+" "+j})),
      ...Array.from({length:2},(_,j)=>({id:"f"+j,kind:"file" as const,date,name:j+".txt",text:"隔离记录 "+id+" "+j})),
    ],questions:Array.from({length:10},(_,j)=>({id:id+"q"+j,query:"哪条隔离记录？",gold:["f0"]}))};
  });
}

function collect(){
  const rows:Event[]=[],start=Date.now();
  let active=0,peak=0;
  const observer:Observer={controller:new AbortController(),
    write:(row,at)=>{assert(at&&at>=start&&at<=Date.now());rows.push({...row,at});},
    activity:d=>{active+=d;peak=Math.max(active,peak);assert(active>=0&&peak<=8);}};
  return {rows,observer,check(count:number,clients:number){
    assert.equal(active,0);
    assert(peak>0&&!observer.controller.signal.aborted);
    const answers=rows.filter(r=>r.type==="answer");
    assert.equal(answers.length,count);
    assert.equal(new Set(answers.map(a=>[a.repeat,a.id,a.arm].join("."))).size,count);
    const http=rows.filter(r=>r.type==="http");
    assert.equal(new Set(http.map(r=>r.pid)).size,clients);
    assert.equal(new Set(http.map(r=>r.root)).size,clients);
    for(const dir of new Set(http.map(r=>String(r.root))))assert(!existsSync(dir));
    assert.deepEqual([...new Set(http.map(r=>Number(r.lane)))].sort(),[0,1,2,3,4,5,6,7]);
    const jobs=new Map<unknown,Event>();
    for(const r of rows){
      if(r.type==="job")jobs.set(r.lane,r);
      if(r.type!=="http")continue;
      const job=jobs.get(r.lane)!;
      for(const k of ["repeat","arm","id","project"])assert.equal(r[k],job[k]);
      assert(Number(r.at)>=Number(job.at));
    }
  }};
}

if(forked){
  serveClient(stub);
}else{
  test("three clients split repetitions 3/3/2, preserving M5 and a single race",{timeout:60000},async()=>{
    const x=collect();
    await runClients("series",base,[],x.observer,entry);
    x.check(90,3);
    assert.deepEqual(x.rows.filter(r=>r.type==="m5").map(r=>r.repeat).sort(),[1,2,3]);
    assert.equal(x.rows.filter(r=>r.type==="race").length,1);
    for(const r of x.rows.filter(r=>r.type==="job")){
      const n=Number(r.lane);
      assert.equal(r.repeat,r.id==="stale-race"?0:n<3?1:n<6?2:3);
      if(r.id==="stale-race")assert(n<3);
    }
  });
  test("four clients process complete synthetic projects before asking shuffled triples",{timeout:90000},async()=>{
    const bank=samples(),x=collect(),slices=plan("blind",base,bank);
    assert.deepEqual(slices.map(s=>s.bank.map(p=>p.id)),[
      ["art1","art5","art9"],["art2","art6","art10"],["art3","art7"],["art4","art8"]]);
    await runClients("blind",base,bank,x.observer,entry);
    x.check(300,4);
    const ready=new Set<unknown>();
    for(const r of x.rows){
      if(r.type==="settled")ready.add(r.project);
      if(r.type==="job"){
        assert(slices[Math.floor(Number(r.lane)/2)].bank.some(p=>p.id===r.project));
        if(r.id!=="blind-load")assert(ready.has(r.project));
      }
    }
    assert.equal(ready.size,10);
  });
  test("a meter stop interrupts the entire group and waits for client cleanup",{timeout:60000},async()=>{
    const x=collect();
    await assert.rejects(runClients("series","http://127.0.0.1:17771",[],x.observer,entry),/STOP/);
    assert(x.observer.controller.signal.aborted);
    assert(x.rows.some(r=>r.status===429));
    assert(!x.rows.some(r=>r.type==="job"&&r.id==="route-forget"));
    for(const r of x.rows.filter(r=>r.type==="http"))assert(!existsSync(String(r.root)));
  });
  test("a single worker STOP also propagates without a meter error",{timeout:60000},async()=>{
    const x=collect();
    await assert.rejects(runClients("series","http://127.0.0.1:17772",[],x.observer,entry),/STOP/);
    assert(x.rows.some(r=>r.type==="http"&&r.role==="chat"&&Number(r.lane)<3));
    assert(x.rows.filter(r=>r.type==="http").every(r=>r.status===200&&!existsSync(String(r.root))));
    assert(x.rows.filter(r=>r.type==="answer").length<90);
  });
  test("a failed startup closes early and late lanes without scheduling any jobs",async()=>{
    const x=collect(),closed=new Set<number>();
    let count=0;
    await assert.rejects(runClient(plan("series",base,[])[0],x.observer,async(...args)=>{
      const index=count++;
      if(index===1){await delay(5);throw Error("fake startup failure");}
      if(index===2)await delay(20);
      const lane=await stub(...args);
      return {...lane,close:async()=>{closed.add(index);await lane.close();}};
    }),/fake startup failure/);
    assert.deepEqual([...closed],[0,2]);assert.equal(x.rows.length,0);
  });
}
