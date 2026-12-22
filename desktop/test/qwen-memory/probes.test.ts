import test from "node:test";
import assert from "node:assert/strict";
import {goldPacket,type Project} from "./cases";
import type {Event} from "./experiment";
import {directProbes} from "./probes";

const project:Project={id:"scope",name:"木架记录",sources:[
  {kind:"session",id:"first",date:"2026-10-02",user:"木架横放。",assistant:"我建议加个盒子。"},
  {kind:"file",id:"extra",date:"2026-10-03",name:"记录.txt",text:"午后还没确定盒子大小。"},
],questions:[{id:"question",query:"架子怎么放？",gold:["first"]}]};
test("direct evidence comparisons have fresh chats, identical questions, no keys or read grants",async()=>{
  const log:Event[]=[],ids=new Set<string>();
  const before=JSON.stringify(project);
  const jobs=directProbes([project],["question"],row=>log.push(row));
  assert.equal(jobs.length,2);
  for(const job of jobs){
    const meter:Event[]=[];
    await job.run({model:async()=>assert.fail(),close:async()=>{},chat:async req=>{
      assert.equal(req.text,project.questions[0].query);
      assert(req.v2&&!req.call&&!req.projectReadGrant&&!req.session&&!req.contextV1?.memoryV2Read);
      assert(!JSON.stringify(req).includes("question"));
      ids.add(req.id);
      const items=req.contextV1!.items;
      assert.deepEqual(items.map(i=>i.kind),job.tag.repeat===1?["user","assistant"]:["user","assistant","file"]);
      meter.push({refs:items.map(i=>i.ref)});
      return {text:"横放",ms:1,tools:[]};
    }},meter);
  }
  assert.equal(ids.size,2);
  assert(log.every(row=>row.type==="probe"&&row.http===1));
  assert.equal(JSON.stringify(project),before);
});
test("the post-score pair fixes the evidence labels and changes only the requested prompt profile",async()=>{
  const packets=new Map<string,string>();
  for(const probe of ["application","minimal"] as const){
    for(const work of directProbes([project],["question"],()=>{},probe)){
      const meter:Record<string,unknown>[]=[];
      await work.run({model:async()=>assert.fail(),close:async()=>{},chat:async req=>{
        assert.equal(req.probe,probe);
        const key=String(work.tag.repeat);
        const data=JSON.stringify([req.text,req.contextV1]);
        if(probe==="application")packets.set(key,data);
        else assert.equal(data,packets.get(key));
        meter.push({refs:req.contextV1!.items.map(e=>e.ref)});
        return {text:"合成答卷",ms:1,tools:[]};
      }},meter);
    }
  }
  assert.equal(packets.size,2);
  assert.notEqual(packets.get("1"),packets.get("2"));
});

test("direct probes reject unknown, duplicate and empty selections or mixed versions",()=>{
  for(const ids of [[],["bad"],["question","question"],[""]])
    assert.throws(()=>directProbes([project],ids,()=>{}));
  const mixed={...project,sources:[...project.sources,{...project.sources[1],id:"changed"}]};
  assert.throws(()=>directProbes([mixed],["question"],()=>{}));
});
test("direct evidence retains speaker and tool roles when six originals fill the ordinary packet",()=>{
  const p:Project={...project,sources:[
    {kind:"session",id:"first",date:"2026-10-02",user:"木架怎么放？",assistant:"横放吧。",failedTool:true},
    project.sources[1],...Array.from({length:4},(_,i)=>({...project.sources[1],id:"source"+i})),
  ]};
  const [short,full]=[["first"],p.sources.map(s=>s.id)].map(gold=>goldPacket(p,{...p.questions[0],gold}));
  assert.equal(full.contextV1.items.length,6);
  assert(full.contextV1.items.filter(s=>s.kind==="file").every(s=>s.asOf===undefined));
  for(const {contextV1,origins} of [short,full]){
    assert.equal(contextV1.items[0].asOf,"2026-10-02");
    assert.equal(contextV1.items[0].kind,"user");
    assert(!contextV1.memoryV2Read&&!contextV1.overviewRead);
    const extra=contextV1.memoryV2!.items;
    assert.deepEqual(extra.map(s=>s.role),["assistant","tool"]);
    assert(extra.every(s=>origins[s.ref][0]==="first"&&s.kind==="source"&&s.asOf==="2026-10-02"));
    assert.equal(extra[0].excerpt,"横放吧。");
    assert.equal(extra[1].state,"failure");
  }
});
