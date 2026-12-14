// Deterministic coverage check. Wall-clock timings are diagnostic only. No models, network or user files.
import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {briefLab,handoff,materials,prompts} from "./fixtures/project-brief";

test("a short handoff competes with 240 keyword-rich records, without an encoder or optional ranker",async t=>{
  const {open,meta,file,scope,index}=briefLab(t);
  assert(!scope.semantic&&!scope.rerank);
  for(let i=0;i<240;i++){
    file("公开/讨论记录-"+i+".md","记录 Q-"+(i+101)+"。讨论项目目标、当前阶段、已完成、下一步、交付、约束、负责人、最近变化和重要资料的记录方式。");
  }
  file("公开/本期交接.md",handoff);
  const start=performance.now();
  await index.scan();
  const scanMs=Math.round(performance.now()-start);
  assert.equal(index.coverage().complete,241);
  const results=[];
  for(const brief of [false,true])for(const text of prompts) {
    const job=open().begin({meta:{...meta,conversationKey:randomUUID()},text,id:randomUUID(),read:true,brief,valid:()=>true})!;
    const at=performance.now();
    const frame=(await job.prepare())!.contextV1;
    const sent=JSON.stringify(frame),elapsedMs=Math.round(performance.now()-at);
    if(brief) {
      assert.equal(frame.overview?.items.length,materials.length);
      assert.equal(new Set(frame.overview?.items.map(row=>row.ref)).size,materials.length);
      assert(frame.overview?.items.every(row=>row.kind==="file"&&row.locator&&row.version));
    } else assert.equal(frame.overview,undefined);
    results.push({brief,elapsedMs,hits:materials.filter(([,line])=>sent.includes(line)).length,bytes:Buffer.byteLength(sent)});
    job.received();job.end();
  }
  t.diagnostic(JSON.stringify({scanMs,results}));
  assert.equal(results.length,prompts.length*2);
  assert(results.filter(r=>r.brief).every(r=>r.hits===materials.length&&r.bytes<=8192));
});
