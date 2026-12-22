import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake,predicted } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";

async function contested(t:TestContext){
  const x=organizeLab(t);
  const record=async(text:string)=>{
    x.advance(20);
    x.addTurn(text);
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(rows=>({events:rows.map(r=>predicted(r,"observation"))}))),"completed");
  };
  await record("两份班次表的值班时间不同。");
  assert.equal(await x.run(({events})=>[{
    op:"quote",kind:"topic",title:"值班时间",event:events[0].id,conflict:true,
  }]),"completed");
  const draft=x.graph.pages(x.a.key,true).find(p=>p.review)!;
  await x.controls.accept(x.a,x.revision(),draft.id);
  const [old]=x.pages();
  assert(old.conflict);
  await record("门卫说值班时间是上午九点。");
  return {x,old};
}

for(const target of ["id","replaces"] as const)test("M3 a confirmed conflict cannot be silently resolved via "+target,async t=>{
  const {x,old}=await contested(t);
  assert.equal(await x.run(({events,pages})=>[{
    op:"write",title:"值班时间",kind:"topic",state:"observation",
    text:events.find(e=>e.increment)!.text,events:[events.find(e=>e.increment)!.id],
    [target]:target==="id"?pages[0].id:[pages[0].id],
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  const [draft]=x.graph.pages(x.a.key,true).filter(p=>p.review);
  assert.deepEqual(draft.expected,[{id:old.id,version:old.version}]);
  assert.equal(draft.conflict,false);
  await x.controls.accept(x.a,x.revision(),draft.id);
  assert.equal(x.pages().length,1);
  assert.equal(x.pages()[0].id,target==="id"?old.id:draft.id);
  assert.equal(x.pages()[0].conflict,false);
  assert.match(x.pages()[0].text,/门卫/);
  assert(x.graph.page(x.a.key,old.id,old.version)?.conflict);
});

test("M3 a quote cannot overwrite a confirmed conflict even with identical page kind",async t=>{
  const {x,old}=await contested(t);
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",kind:"topic",id:pages[0].id,event:events.find(e=>e.increment)!.id,title:"值班时间",
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert.equal(x.graph.pages(x.a.key,true).filter(p=>p.review).length,1);
});

test("M3 an archive cannot discard a conflict or publish other changes from a rejected revision",async t=>{
  const {x,old}=await contested(t);
  assert.equal(await x.run(({events,pages})=>[
    {op:"quote",kind:"topic",title:"门卫",event:events.find(e=>e.increment)!.id},
    {op:"archive",id:pages[0].id,events:[events.find(e=>e.increment)!.id]},
  ]),"invalid");
  assert.deepEqual(x.pages(),[old]);
  assert.equal(x.queue.status(x.a.key).pendingEvents,1);
});
