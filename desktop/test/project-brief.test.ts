import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {briefLab,handoff,materials,prompts} from "./fixtures/project-brief";

test("B0 no keywords, negotiated file tools only. Measure first context separately from an informed search",async t=>{
  const {meta,file,scope,open,index,db,addRecord}=briefLab(t);
  assert(!scope.semantic&&!scope.rerank);
  file("本期/小组.md",handoff);
  await index.scan();
  await addRecord({topic:"交付",status:"confirmed",statement:materials[2][1]});
  const results=[];
  for(const text of prompts){
    const job=open().begin({meta,id:randomUUID(),text,valid:()=>true,read:true})!;
    const {contextV1:c,projectReadGrant:grant}=(await job.prepare())!;
    job.received();
    const hits=materials.filter(([,value])=>JSON.stringify(c).includes(value)).length;
    assert.equal(hits,0);
    const controller=new AbortController();
    const found=await job.call(grant!,randomUUID(),"project_search",{query:"图注"},controller.signal);
    assert(!found.isError&&found.text.includes(materials[4][1]));
    results.push({hits,bytes:Buffer.byteLength(JSON.stringify(c)),informedSearch:Buffer.byteLength(found.text)});
    job.end();
  }
  assert.match((await db.search(scope.id,"图注")).method,/词法/);
  t.diagnostic(JSON.stringify(results));
});
