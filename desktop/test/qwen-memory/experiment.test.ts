import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {experiment,type Event} from "./experiment";
import {fake,predicted} from "../fixtures/memory-v2-pipeline";
import {projectFixture} from "./project";
import {routeCase} from "./cases";
import {MemoryModelError} from "../../../src/memory-model";
import {route} from "../fixtures/memory-v2";

test("a scope violation on either side of background inference stops the batch before another cycle",async()=>{
  for(const side of ["input","output"]){
    const notes:Event[]=[];
    const lab=projectFixture(routeCase,true,row=>notes.push(row));
    let calls=0;
    try{
      await lab.add({id:"s",kind:"session",date:"2026-12-01",user:side==="input"?route.marker:route.plan.text});
      await lab.scan();
      await assert.rejects(lab.settle(async(_input,o)=>{
        calls++;o.onSend();
        return {text:route.marker,usage:{input:12,output:4}};
      },"guard"),/STOP other scope reached experiment/);
      assert.equal(calls,side==="input"?0:1);
      assert(!notes.some(row=>row.type==="settled"||row.type==="generated"));
      assert(!JSON.stringify(notes).includes(route.marker));
    }finally{lab.close();}
  }
});

test("three-arm synthetic rehearsal with real local queues, metadata, private history and receipt mapping",async()=>{
  const out:Event[]=[];
  const suite=experiment(async list=>{
    await Promise.all(list.map(async item=>{
      const meter:Event[]=[];
      await item.run({
        model:fake((sources,data)=>{
          if(!sources)return {base:JSON.parse(data).base,changes:[]};
          return {events:sources.map(row=>predicted(row,row.outcome==="failure"?"failure":
            row.role==="assistant"?"proposal":row.role==="user"?"requirement":"observation"))};
        }),
        chat:async p=>{
          assert(p.v2,"use identical desktop capability negotiation for all arms");
          p.received?.();
          const c=p.contextV1;
          const refs=[...c?.items??[],...c?.overview?.items??[],...c?.memoryV2?.items??[]].map(r=>r.ref);
          const toolRefs:string[]=[];
          if(p.projectReadGrant&&p.call){
            const data=await p.call(p.projectReadGrant,randomUUID(),"project_search",{query:"第三站"},new AbortController().signal);
            assert(!data.isError);
            toolRefs.push(...JSON.parse(data.text).items.map((r:{ref:string})=>r.ref));
          }
          meter.push({refs,toolRefs});
          return {text:"fixture",ms:1,tools:[]};
        },
        close:async()=>{},
      },meter);
    }));
  },event=>out.push(event));
  try{
    await suite.race().run({
      model:fake((sources,data)=>sources?{events:sources.map(r=>predicted(r))}:
        {base:JSON.parse(data).base,changes:[]}),
      chat:async()=>assert.fail(),close:async()=>{},
    },[]);
    await suite.fixed([1]);
  }finally{suite.dispose();}
  const race=out.find(r=>r.type==="race");
  assert(race?.injected&&race.cancelled&&race.correction&&!race.stalePage&&!race.staleEvent);
  const answers=out.filter(r=>r.type==="answer");
  assert.equal(answers.length,30);
  assert.equal(new Set(answers.map(r=>String(r.arm)+r.id)).size,30);
  assert(answers.every(r=>Array.isArray(r.notSent)&&!r.notSent.length));
  assert(answers.every(r=>Number(r.validatedMs)>=0&&Number(r.validatedMs)<=Number(r.prepMs)&&Number(r.loopActiveMs)>=0));
  assert(answers.filter(r=>r.arm==="provided").every(r=>r.validatedMs===0&&r.memoryPartial===undefined));
  assert(answers.some(r=>r.arm==="v2"&&typeof r.memoryPartial==="boolean"&&
    Object.values(r.refs as Record<string,{title?:string}>).some(v=>v.title)));
  const d=(id:string,arm:string)=>JSON.stringify(answers.find(r=>r.arm===arm&&r.id===id)?.refs);
  assert.match(d("d01","v2"),/甲先放一放/);
  assert.match(d("d03","v2"),/第一个样例/);
  assert.doesNotMatch(d("d04","v2"),/第一个样例|负责人还没点头/);
  for(const arm of ["v1","v2","provided"]){
    assert.match(d("d06",arm),/早会/);
    assert.doesNotMatch(d("d07",arm),/早会/);
    assert.doesNotMatch(d("d09",arm),/"d2"/);
    assert.doesNotMatch(d("d10",arm),/当日返回乙城过夜/);
  }
});

test("all empty controls reach extraction once and a repeat scan stays free",async()=>{
  const out:Event[]=[];
  const suite=experiment(async list=>{
    assert.equal(list.length,8);
    for(const job of list)await job.run({
      model:fake(rows=>{assert.equal(rows.length,1);return {events:[]};}),
      chat:async()=>assert.fail(),close:async()=>{},
    },[]);
  },event=>out.push(event));
  try{await suite.empty();}finally{suite.dispose();}
  assert.equal(out.filter(v=>v.type==="input"&&v.role==="extract").length,8);
  const exhausted=out.filter(v=>v.type==="settled"&&v.phase==="empty-load-unchanged");
  assert.equal(new Set(exhausted.map(v=>v.project)).size,8);
  for(const s of exhausted)assert(s.complete&&s.before===1&&Array.isArray(s.events)&&!s.events.length);
});

test("background regression rebuilds a new store without retrying any blind answer",async()=>{
  const out:Event[]=[];
  const suite=experiment(async list=>{
    assert.equal(list.length,1);
    assert.equal(list[0].tag.id,"background-recheck");
    await list[0].run({
      model:fake(rows=>{assert(rows.length>0);return {events:[]};}),
      chat:async()=>assert.fail("a background-only check cannot ask questions"),close:async()=>{},
    },[]);
  },event=>out.push(event));
  try{await suite.background([{...routeCase,sources:routeCase.sources.slice(0,2)}]);}finally{suite.dispose();}
  assert(!out.some(e=>e.type==="answer"));
  assert(out.some(e=>e.type==="input"&&e.role==="extract"));
  assert(out.some(e=>e.type==="settled"&&e.phase==="background-recheck-unchanged"&&e.complete));
});

test("real queue controls the retry position, a timed-out lane cannot strand an unrelated job",async t=>{
  const lab=projectFixture(routeCase,true);
  try{
    await lab.add(routeCase.sources[0]);await lab.scan();
    // Advance only the injected wait clock. Scheduler load must not use
    // part of the backoff before the fixture gets to inspect it.
    const now=Date.now();
    t.mock.method(Date,"now",()=>now);
    const waits:number[]=[],contents:string[]=[];
    const result=await lab.settle(async(input,o)=>{
      contents.push(input.material);
      if(contents.length===1){o.onSend();throw new MemoryModelError("timeout");}
      if(contents.length===2)throw new MemoryModelError("busy");
      o.onSend();return {text:'{"events":[]}',usage:{input:12,output:4}};
    },"timeout-recovery",async ms=>{waits.push(ms);});
    assert.deepEqual(result.outcomes,["timeout","busy","completed","idle"]);
    assert.equal(waits.length,2);
    assert(waits[0]>=30000&&waits[1]>=60000);
    assert.equal(new Set(contents).size,1);
    assert(result.complete);
    assert.deepEqual(result.usage.map(u=>u.attempt),[1,3]);
    assert.equal(result.status.calls,2);
  }finally{lab.close();}
});

test("a global stop cancels the pending memory backoff before another request",async()=>{
  const ctl=new AbortController();
  const lab=projectFixture(routeCase,true,r=>{if(r.type==="backoff")ctl.abort();},ctl.signal);
  let sent=0;
  try{
    await lab.add(routeCase.sources[0]);await lab.scan();
    await assert.rejects(lab.settle(async(_input,o)=>{
      o.onSend();sent++;throw new MemoryModelError("timeout");
    },"interrupted"),{name:"AbortError"});
    assert.equal(sent,1);
  }finally{lab.close();}
});

test("a failed provider does not get silent retries after the queue limit",async()=>{
  const lab=projectFixture(routeCase,true);
  try{
    await lab.add(routeCase.sources[0]);await lab.scan();
    const waits:number[]=[];
    const result=await lab.settle(async(_input,o)=>{
      o.onSend();throw new MemoryModelError("timeout");
    },"timeout-exhausted",async ms=>{waits.push(ms);});
    assert.deepEqual(result.outcomes,["timeout","timeout","timeout","idle"]);
    assert.equal(result.status.calls,3);
    assert.equal(result.status.failed,1);
    assert(!result.complete);
    assert.equal(waits.at(-1),4000);
  }finally{lab.close();}
});
