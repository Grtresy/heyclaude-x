import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { pageRows } from "../src/main/custom/memory/v2/view";

async function pending(t:TestContext) {
  const x=organizeLab(t);
  const prior="展厅 EX-720 原定周三开放。",first="展厅改在周五开放。",second="请带好登记卡。";
  x.addTurn(prior);await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"quote",event:events[0].id,kind:"overview",title:"展厅",
  }]),"completed");
  const page=x.pages()[0];
  x.addTurn("门口有停车位。");await x.extract();
  assert.equal(await x.run(()=>[]),"completed");
  const session=x.addTurn(first);x.addTurn(second);await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    op:"write",kind:"overview",id:pages[0].id,title:"候审标题",text:first,state:"requirement",
    events:events.map(e=>e.id),review:true,
  }]),"completed");
  const draft=x.graph.pages(x.a.key,true).find(p=>p.review)!;
  assert.equal(draft.events.length,4);
  const [one,two]=[first,second].map(text=>x.events().find(e=>e.text===text)!.id);
  const desk=(query?:string)=>pageRows(x.controls,x.a,x.revision(),{query});
  return {x,page,draft,session,one,two,desk};
}

test("M3 pending page links only to verified increments present in this search",async t=>{
  const {x,page,draft,session,one,two,desk}=await pending(t);
  const revision=x.revision();
  const full=await desk();
  assert.deepEqual(new Set(full.rows.find(r=>r.id===page.id)?.revisionEvents),new Set([one,two]));
  assert(!full.rows.some(r=>r.id!==page.id&&r.revisionEvents));
  assert.deepEqual((await desk("展厅")).rows.find(r=>r.id===page.id)?.revisionEvents,[one]);
  const narrow=await desk("EX-720");
  assert(narrow.rows.some(r=>r.id===page.id&&r.pendingRevision&&!r.revisionEvents));
  assert(![one,two,draft.id].some(id=>JSON.stringify(narrow).includes(id)));
  x.off.add(session.meta.conversationKey!);
  const lost=await desk();
  assert(lost.partial&&lost.rows.some(r=>r.id===page.id));
  assert(!lost.rows.some(r=>r.pendingRevision||r.revisionEvents));
  x.off.clear();
  assert.equal(x.revision(),revision);
  await x.controls.accept(x.a,revision,draft.id);
  const accepted=await desk();
  assert(!accepted.rows.some(r=>r.pendingRevision||r.revisionEvents));
  assert(accepted.versions.some(r=>r.id===page.id&&!("revisionEvents" in r)));
});

test("M3 a superseded event can still be inspected but is not a pending update",async t=>{
  const {x,page,one,two,desk}=await pending(t);
  x.storage.run("UPDATE events SET state='superseded' WHERE k=? AND id=?",x.a.key,one);
  const {rows}=await desk();
  assert(rows.some(r=>r.id===one&&r.replaced));
  assert.deepEqual(rows.find(r=>r.id===page.id)?.revisionEvents,[two]);
});

test("M3 a legacy draft or reprocessed original keeps the warning without an inferred link",async t=>{
  const {x,page,draft,desk}=await pending(t);
  const identity=[x.a.key,draft.id,draft.version] as const;
  x.storage.run("UPDATE pages SET data=json_remove(data,'$.increments') WHERE k=? AND id=? AND version=?",...identity);
  const warningOnly=async()=>assert((await desk()).rows.some(r=>r.id===page.id&&r.pendingRevision&&!r.revisionEvents));
  await warningOnly();
  x.storage.run("UPDATE pages SET data=json_set(data,'$.increments',json_array(?)) WHERE k=? AND id=? AND version=?",
    page.events[0],...identity);
  await warningOnly();
});
