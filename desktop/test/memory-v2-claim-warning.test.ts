import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake, predicted } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { Recall, packMemory } from "../src/main/custom/memory/v2/recall";

const east="东厅由小吴值班。",west="西厅由小戴值班。",other="东厅的资料柜放在门口。";
const next="东厅改由小郑值班。",secret="内部草稿标题";
async function pending(t:TestContext,mode:"rewrite"|"merged"|"quoted"="rewrite"){
  const x=organizeLab(t);
  const observe=async(...sentences:string[])=>{
    const session=x.addTurn(sentences.join(""));
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(([row])=>({
      events:sentences.map(text=>predicted(row,"observation",text)),
    }))),"completed");
    return session;
  };
  const origin=await observe(east,other);
  if(mode==="merged")await observe(west);
  const prior=x.events().find(e=>e.text===east)!;
  const summary=mode==="merged"?"小吴负责东厅值班，小戴负责西厅值班。":"小吴负责东厅值班。";
  assert.equal(await x.run(({events})=>[{
    op:"write",kind:"overview",title:"东厅值班",text:summary,state:"observation",
    events:events.filter(e=>e.text!==other).map(e=>e.id),
  },...mode==="quoted"?[{op:"quote",kind:"topic",title:"值班表",event:events.find(e=>e.text===east)!.id}]:[]]),"completed");
  const page=x.pages().find(p=>p.kind==="overview")!;
  assert.equal(page.text,summary);
  const update=await observe(next);
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",kind:"overview",id:pages.find(p=>p.kind==="overview")!.id,title:secret,
    review:true,event:events.find(e=>e.increment)!.id,
  }]),"completed");
  const draft=x.graph.pages(x.a.key,true).find(p=>p.review)!;
  const read=async(query="继续吧",originals=true,exclude="elsewhere")=>{
    const data=await new Recall(x.sources,x.full,x.current).select(query,exclude,
      new AbortController().signal,undefined,undefined,originals);
    let n=0;
    const {value,refs}=packMemory(data,()=>"R"+(++n));
    return value.items.map((item,i)=>({...item,link:refs[i].memoryV2!}));
  };
  return {x,page,prior,origin,update,draft,read,observe};
}

for(const mode of ["rewrite","merged","quoted"] as const){
  test("M4 verified pending revision follows direct evidence in a "+mode+" handoff",async t=>{
    const {x,page,read,prior,origin}=await pending(t,mode);
    for(const originals of [true,false])for(const query of ["继续吧","东厅由谁值班？"]){
      const rows=await read(query,originals);
      assert(!JSON.stringify(rows).includes(secret));
      const cited=rows.filter(row=>row.excerpt===east||row.excerpt===west);
      assert.equal(cited.length,mode==="merged"?2:1);
      assert(cited.every(row=>row.title.includes("待复核")&&row.state==="observation"));
      const exact=cited.find(row=>row.excerpt===east)!;
      if(mode==="quoted")assert.equal(exact.kind,"topic");
      else {
        assert.equal(exact.link.id,prior.id);
        assert.equal(exact.role,"user");
        assert.equal(exact.asOf,new Date(origin.meta.createdAt).toISOString());
      }
      assert(rows.some(row=>row.link.id===page.id&&row.title.startsWith("有修订待复核")));
      for(const text of [next,other])assert(rows.some(row=>row.excerpt===text&&!row.title.includes("待复核")));
    }
    const events=await new Recall(x.sources,x.full,x.current).select("","elsewhere",new AbortController().signal,"events");
    assert(events.records.some(row=>row.link.id===prior.id));
    assert(!events.records.some(row=>row.item.title.includes("待复核")));
    assert(!x.pages().some(p=>p.title.includes("待复核")));
  });
}

test("M4 an independent repetition keeps its own speaker, date and evidence without a warning",async t=>{
  const {x,read,observe,prior}=await pending(t);
  const independent=await observe(east);
  assert.equal(await x.run(()=>[]),"completed");
  const rows=(await read()).filter(row=>row.excerpt===east&&row.kind==="event");
  assert.equal(rows.length,2);
  assert(rows.some(row=>row.link.id===prior.id&&row.title.includes("待复核")));
  assert(rows.some(row=>row.link.id!==prior.id&&row.role==="user"&&!row.title.includes("待复核")&&
    row.asOf===new Date(independent.meta.createdAt).toISOString()));
});

test("M4 excluded, unreadable and withdrawn drafts cannot mark the earlier evidence",async t=>{
  const {x,update,read,draft}=await pending(t);
  const key=update.meta.conversationKey!;
  const verify=(rows:Awaited<ReturnType<typeof read>>)=>{
    assert(rows.some(row=>row.excerpt===east&&row.role==="user"));
    assert(!rows.some(row=>row.excerpt===next||row.title.includes("待复核")));
  };
  verify(await read("继续吧",true,key));
  x.off.add(key);
  verify(await read());
  x.off.clear();
  assert((await read()).some(row=>row.excerpt===east&&row.title.includes("待复核")));
  x.controls.forget(x.a,x.revision(),draft.events[0]);
  verify(await read());
});

test("M4 approval retires the old assignment and clears the warning",async t=>{
  const {x,read,draft}=await pending(t);
  await x.controls.accept(x.a,x.revision(),draft.id);
  const rows=await read();
  assert(rows.some(row=>row.excerpt===next));
  assert(!rows.some(row=>row.excerpt===east||row.title.includes("待复核")));
});

test("M4 a second claim from the very same event and heading is not a revision target",async t=>{
  const x=organizeLab(t);
  x.addTurn(east+other);await x.extract();
  const summary="小吴负责东厅值班。",cabinet="资料柜在东厅入口。";
  assert.equal(await x.run(({events})=>[summary,cabinet].map((text,i)=>({
    op:"write",kind:i?"topic":"overview",title:"东厅",state:"requirement",text,events:[events[0].id],
  }))),"completed");
  assert.equal(x.pages().length,2);
  x.addTurn(next);await x.extract();
  assert.equal(await x.run(({pages,events})=>[{
    op:"quote",kind:"overview",id:pages.find(p=>p.kind==="overview")!.id,title:secret,
    event:events.find(e=>e.increment)!.id,review:true,
  }]),"completed");
  const data=await new Recall(x.sources,x.full,x.current).select("东厅","other",
    new AbortController().signal,undefined,undefined,true);
  const rows=data.records.map(row=>row.item);
  assert(rows.some(row=>row.excerpt===cabinet&&row.title==="原文有省略 · 东厅"));
  assert(rows.some(row=>row.excerpt===east+other&&row.role==="user"&&row.title.includes("待复核")));
  assert(rows.some(row=>row.excerpt===summary&&row.title.startsWith("有修订待复核")));
});

test("M4 a stale draft does not mark an independently published quote of the former assignment",async t=>{
  const {x,observe,read,draft}=await pending(t,"quoted");
  await observe("东厅暂由小周值班。");
  assert.equal(await x.run(({pages,events})=>[{
    op:"quote",kind:"overview",title:"东厅值班",id:pages.find(p=>p.kind==="overview")!.id,
    event:events.find(e=>e.increment)!.id,
  }]),"completed");
  assert(!x.graph.targetsCurrent(x.a.key,draft));
  const rows=await read();
  assert(rows.some(row=>row.kind==="topic"&&row.excerpt===east));
  assert(!rows.some(row=>row.title.includes("待复核")));
});

test("M4 a rewritten declaration retains its own citation and notice even if its page does not fit",async t=>{
  const x=organizeLab(t);
  const id=x.controls.declare(x.a,x.revision(),east);
  assert.equal(await x.run(({events})=>[{
    op:"write",kind:"overview",title:"值班",state:"requirement",text:"东厅值班由小吴负责。",events:[events[0].id],
  }]),"completed");
  x.addTurn(next);await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",kind:"overview",title:secret,id:pages[0].id,review:true,event:events.find(e=>e.increment)!.id,
  }]),"completed");
  const data=await new Recall(x.sources,x.full,x.current).select("继续吧","other",new AbortController().signal);
  let n=0;
  const {value,refs}=packMemory(data,()=>"R"+(++n),undefined,315);
  assert(value.partial&&value.items.length===1);
  assert.equal(value.items[0].excerpt,east);
  assert.equal(value.items[0].role,"declaration");
  assert.equal(value.items[0].state,"requirement");
  assert(value.items[0].title.includes("待复核"));
  assert.deepEqual(refs[0].memoryV2,{kind:"declaration",id});
});

test("M4 warning propagation reuses the three already verified sessions",async t=>{
  const {x,read}=await pending(t,"merged");
  const groups=t.mock.method(x.sources,"recallGroup"),extra=t.mock.method(x.sources,"read");
  await read();
  assert.equal(groups.mock.callCount(),3);
  assert.equal(extra.mock.callCount(),0);
});
