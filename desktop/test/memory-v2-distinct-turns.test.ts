import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake, predicted } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { packMemory, Recall } from "../src/main/custom/memory/v2/recall";

function project(t:TestContext){
  const x=organizeLab(t),signal=new AbortController().signal;
  const extract=async(quote:string,state:"proposal"|"observation"|"requirement"="observation")=>{
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(rows=>({events:[predicted(rows.at(-1)!,state,quote)]}))),"completed");
    return x.events()[0];
  };
  const read=async(query:string,budget=3584,expand=true,exclude="outside")=>{
    const recall=new Recall(x.sources,x.full,x.current);
    const selection=await recall.select(query,exclude,signal,undefined,undefined,expand);
    let n=0;
    const {value,refs}=packMemory(selection,()=>"R"+(++n),undefined,budget);
    assert.deepEqual(refs.map(r=>r.ref),value.items.map(r=>r.ref));
    return {items:value.items,partial:value.partial,refs,recall,selection};
  };
  return {...x,signal,extract,read};
}

test("M4 equal sentences on separate days retain both qualifiers, dates and basis links",async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2040-02-29T23:59:59.000Z"));
  const x=project(t),quote="托盘放在西楼。";
  const bodies=[quote+"仅作临时样品用。",quote+"备用的那只在东楼。"];
  const dates:string[]=[];
  for(const body of bodies){
    dates.push(new Date(x.addTurn(body).meta.createdAt).toISOString());
    await x.extract(quote);
    assert.equal(await x.run(()=>[]),"completed");
    x.advance(2000);
  }
  const {items,refs,recall}=await x.read("托盘");
  assert.deepEqual(new Set(items.filter(i=>i.kind==="source").map(i=>i.excerpt)),new Set(bodies));
  assert.deepEqual(new Set(items.filter(i=>i.kind==="event").map(i=>i.asOf)),new Set(dates));
  for(const [i,item] of items.entries())if(item.kind==="event"){
    const basis=await recall.select("","outside",x.signal,"basis",refs[i].memoryV2);
    assert.equal(basis.records[0].item.excerpt,bodies[dates.indexOf(item.asOf!)]);
  }
  const timeline=await recall.select("托盘","outside",x.signal,"events");
  assert.deepEqual(timeline.records.map(r=>r.item.asOf),dates.toReversed());
  const dated=await x.read("2月29日的记录里写了什么？",300);
  assert.equal(dated.items[0].asOf,dates[0]);
  assert(!dated.items.some(i=>i.kind==="source"));
});

test("M4 equal proposals keep each speaker but collapse page and event for the very same quote",async t=>{
  const x=project(t),text="建议在椅背贴上纸条。";
  const first=x.saved("请说个方案。");
  first.items.splice(1,0,{kind:"assistant",id:randomUUID(),at:first.meta.createdAt+1,text});
  x.save(first);x.sources.saved(x.a,first);
  let latest="";
  for(const title of ["纸条","椅背"]){
    if(title==="椅背")latest=x.addTurn(text).meta.conversationKey!;
    await x.extract(text,"proposal");
    assert.equal(await x.run(({events})=>[{
      op:"quote",kind:"topic",title,event:events.find(e=>e.increment)!.id,
    }]),"completed");
  }
  const {items}=await x.read("纸条");
  assert.deepEqual(items.map(i=>[i.kind,i.role]).sort(),[["topic","assistant"],["topic","user"]]);
  x.off.add(first.meta.conversationKey!);
  const other=await x.read("纸条");
  assert(other.partial);
  assert.deepEqual(other.items.map(i=>i.role),["user"]);
  x.off.clear();
  x.off.add(latest);
  const fallback=await x.read("纸条");
  assert(fallback.partial);
  assert.deepEqual(fallback.items.map(i=>i.role),["assistant"]);
});

test("M4 matching role, wording and timestamp in a different chat cannot stand in for an original",async t=>{
  const x=project(t),quote="托盘放在西楼。",body=quote+"仅作临时样品用。";
  const at=x.now()+1;
  for(const excerpt of [body,quote]){
    const chat=x.saved(body,undefined,at);
    x.save(chat);x.sources.saved(x.a,chat);
    await x.extract(excerpt);
    assert.equal(await x.run(()=>[]),"completed");
  }
  const source=x.events().find(e=>e.text===quote)!.sources[0];
  const {items,refs}=await x.read("托盘");
  const index=items.findIndex(i=>i.kind==="source"&&i.excerpt===body);
  assert(index>=0);
  assert.deepEqual(refs[index].memoryV2,{kind:"source",id:source});
  assert.equal(items.filter(i=>i.kind==="source").length,1);
});

test("M4 a matching independent overview cannot replace the actual increment of a verified revision",async t=>{
  const x=project(t),before="托盘放在西楼。",after="托盘放在东楼。";
  for(const [kind,text] of [["topic",before],["overview",after]]){
    x.addTurn(text);
    await x.extract(text);
    assert.equal(await x.run(({events})=>[{
      op:"quote",kind,title:kind==="topic"?"托盘":"存放",event:events.find(e=>e.increment)!.id,
    }]),"completed");
  }
  const original=x.pages().find(p=>p.kind==="topic")!;
  const chat=x.addTurn(after);
  const latest=await x.extract(after);
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",id:pages.find(p=>p.kind==="topic")!.id,kind:"topic",title:"内部草稿",
    review:true,event:events.find(e=>e.increment)!.id,
  }]),"completed");
  for(const expand of [true,false]){
    const {items,refs}=await x.read("继续吧",expand?500:3584,expand);
    const warning=refs.findIndex(r=>r.memoryV2?.id===original.id);
    assert(warning>=0&&items[warning].title.includes("有修订待复核"));
    assert.equal(refs[warning+1]?.memoryV2?.id,latest.id);
    assert.equal(items[warning+1]?.asOf,new Date(chat.meta.createdAt).toISOString());
    assert(!JSON.stringify(items).includes("内部草稿"));
  }
  const limited=await x.read("继续吧",290);
  assert(limited.partial&&limited.items[0].title.includes("新记录未附"));
  const current=await x.read("继续吧",3584,true,chat.meta.conversationKey!);
  assert(!current.items.some(i=>i.title.includes("待复核")));
  assert(!current.refs.some(r=>r.memoryV2?.id===latest.id));
});

test("M4 repeated observations cannot crowd out a handoff or a different state before either cutoff",async t=>{
  const x=project(t),text="托盘放在西楼。",next="移交前请核对清单。";
  x.addTurn(text);
  const task=await x.extract(text,"requirement");
  assert.equal(await x.run(()=>[]),"completed");
  for(let i=0;i<24;i++){
    x.addTurn(text);
    await x.extract(text);
  }
  assert.equal(await x.run(()=>[]),"completed");
  x.addTurn(next);
  const pending=await x.extract(next,"requirement");
  for(const expand of [false,true]){
    const {items,refs,partial,selection}=await x.read("托盘",640,expand);
    assert(partial);
    assert(selection.records.some(r=>r.link.id===task.id));
    assert(refs.some(r=>r.memoryV2?.id===pending.id));
    assert(refs.some(r=>r.memoryV2?.id===task.id));
    assert(items.some(i=>i.excerpt===text&&i.state==="observation"));
  }
});

const dateOnly="2月29日的记录里写了什么？",dateWithTopic="2月29日的记录里，托盘放在哪？";
for(const [name,query,held] of [
  ["date only",dateOnly,""],["date and subject",dateWithTopic,""],["held sibling",dateOnly,"底款还要复查。"],
])test("M4 a dated quote keeps its versioned basis ahead of the next day's identical overview: "+name,async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2040-02-29T23:59:59.000Z"));
  const x=project(t),text="托盘放在西楼。";
  for(const kind of ["topic","overview"]){
    const hidden=kind==="topic"?held:"";
    x.addTurn(text+hidden);
    if(hidden){
      queueExtraction(x.graph,x.a,true);
      assert.equal(await x.step(fake(([r])=>({events:[
        predicted(r,"observation",text),{...predicted(r,"observation",held),review:true},
      ]}))),"completed");
    }else await x.extract(text);
    assert.equal(await x.run(({events})=>[{
      op:"quote",kind,title:"托盘",event:events.find(e=>e.increment)!.id,
    }]),"completed");
    x.advance(2000);
  }
  const page=x.pages().find(p=>p.kind==="topic")!;
  const {items,refs,partial}=await x.read(query,300);
  assert.equal(items[0].asOf,new Date(page.evidenceAt).toISOString());
  assert.deepEqual(refs[0].memoryV2,{kind:"topic",id:page.id,version:page.version});
  if(held){
    assert(partial&&items[0].title.includes("原文有省略"));
    assert(!JSON.stringify(items).includes(held));
  }
});

test("M4 distinct annotations on repeated observations leave room for a longer instruction and a handoff",async t=>{
  const x=project(t),text="托盘放在西楼。",next="移交前请核对清单。";
  x.addTurn(text+"补".repeat(270));
  const task=await x.extract(text,"requirement");
  assert.equal(await x.run(()=>[]),"completed");
  for(const note of "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳"){
    x.addTurn(text+note+"组附注。"+(note==="甲"?"转交单 DH-8422。":""));
    await x.extract(text);
  }
  assert.equal(await x.run(()=>[]),"completed");
  x.addTurn(next);
  const pending=await x.extract(next,"requirement");
  for(const budget of [3584,640]){
    const {items,refs,partial}=await x.read("托盘",budget);
    assert(partial);
    assert(refs.some(r=>r.memoryV2?.id===task.id));
    assert(refs.some(r=>r.memoryV2?.id===pending.id));
    assert(items.some(i=>i.state==="observation"&&i.excerpt===text));
    if(budget===3584)assert(items.some(i=>i.kind==="source"&&i.excerpt.includes("组附注")));
  }
  const focus=await x.read("甲组附注",640);
  assert(focus.items.some(i=>i.kind==="source"&&i.excerpt.includes("甲组附注")));
  const exact=await x.read("转交单 DH-8422",600);
  assert(exact.items.some(i=>i.kind==="source"&&i.excerpt.includes("DH-8422")));
});

test("M4 repeated two-chat observations cannot monopolize the 24 original reads",async t=>{
  const x=project(t),text="托盘放在西楼。";
  x.addTurn(text+"补".repeat(270));
  const task=await x.extract(text,"requirement");
  assert.equal(await x.run(()=>[]),"completed");
  for(let i=0;i<12;i++){
    x.addTurn(text);
    x.addTurn(text);
    // Exercise multi-origin event support via one synthetic lease.
    const ids=x.storage.all<{id:string}>("SELECT id FROM sources WHERE k=? AND processed=0",x.a.key);
    assert.equal(ids.length,2);
    x.queue.enqueue(x.a,"extract",ids.map(r=>r.id));
    assert.equal(await x.step(fake(rows=>({events:[{
      text,state:"observation",evidence:rows.map(r=>({id:r.id,quote:r.text})),
    }]}))),"completed");
    assert.equal(await x.run(()=>[]),"completed");
  }
  const reads=t.mock.method(x.sources,"recallGroup");
  const {items,refs,partial,selection}=await x.read("托盘",640,false);
  assert(partial&&reads.mock.callCount()<=24);
  assert(selection.records.some(r=>r.link.id===task.id));
  assert(refs.some(r=>r.memoryV2?.id===task.id));
  assert(items.some(i=>i.state==="observation"&&!i.role&&!i.asOf));
});

test("M4 a same-day mention cannot take precedence over a stronger independent subject",async t=>{
  t.mock.method(Date,"now",()=>Date.parse("2040-02-29T23:59:59.000Z"));
  const x=project(t),weak="托盘放在西楼。",strong="手工剪纸的托盘需要贴蓝色标签。";
  for(const text of [weak,weak,strong]){
    x.addTurn(text);
    await x.extract(text);
    assert.equal(await x.run(()=>[]),"completed");
    x.advance(2000);
  }
  const {items}=await x.read("2月29日的记录里，手工剪纸的托盘需要贴什么标签？",300);
  assert.deepEqual(items.map(i=>i.excerpt),[strong]);
});
