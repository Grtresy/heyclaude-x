import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake, predicted } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { packMemory, Recall } from "../src/main/custom/memory/v2/recall";

const at="2040-02-29T23:59:59.990Z",fact="昨天小鹭把托盘送到西楼。",held="底款还要复查。";
async function crowded(t:TestContext,quote=fact){
  t.mock.method(Date,"now",()=>Date.parse(at)-10000);
  const x=organizeLab(t);
  const unrelated="下次请用格纸。";
  const chat=x.saved(unrelated+fact+held,undefined,Date.parse(at));
  x.save(chat);
  x.sources.saved(x.a,chat);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(([r])=>({events:[
    predicted(r,"requirement",unrelated),predicted(r,"observation",quote),
    {...predicted(r,"observation",held),review:true},
  ]}))),"completed");
  assert.equal(await x.run(()=>[]),"completed");
  x.advance(Date.parse(at)+500-x.now());
  x.addTurn("每组各领一盆海棠。");
  await x.extract();
  assert.equal(await x.run(({events})=>[..."甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥东西"].map(label=>({
    op:"write",kind:"overview",title:label+"组",text:label+"组领花一盆。",state:"requirement",
    events:[events.find(e=>e.increment)!.id],
  }))),"completed");
  const read=async(query:string,{exclude="other",expand=true,budget=560}={})=>{
    const selection=await new Recall(x.sources,x.full,x.current).select(query,exclude,new AbortController().signal,
      undefined,undefined,expand);
    let n=0;
    const packet=packMemory(selection,()=>"R"+(++n),undefined,budget);
    assert(!JSON.stringify(selection).includes(held));
    assert.deepEqual(packet.refs.map(r=>r.ref),packet.value.items.map(i=>i.ref));
    return packet.value;
  };
  return {x,chat,read};
}

test("M4 rank a verified UTC user sentence before a crowded cutoff without expanding the held message",async t=>{
  const {read}=await crowded(t);
  for(const query of ["2月29日的记录里写了什么？","我在2040年2月29日说过什么？","翻一下 2040-02-29 的聊天记录。",
    "二月的内容中，2 月 29 日那次我记下了什么？","2040-02-29 当天我们说了什么？"]){
    const packet=await read(query);
    const row=packet.items.find(r=>r.excerpt===fact);
    assert(row&&row.kind==="event"&&row.state==="observation"&&row.role==="user",JSON.stringify(packet));
    assert.equal(row.asOf,at);
    assert(row.title.includes("原文有省略")&&packet.partial);
    assert(packet.items.some(r=>r.kind==="overview"));
    assert(!packet.items.some(r=>r.kind==="source"));
  }
});

test("M4 date ranking respects the year, UTC midnight, single-date intent and subject boundaries",async t=>{
  const {read}=await crowded(t);
  for(const query of ["2036年2月29日的记录","2040-03-01 的记录","2039年2月29日说了什么？",
    "40年2月29日的记录","去年2月29日的记录","12月29日的记录","2月290日的记录","12040-02-29 的记录",
    "2040-02-29 与 2040-03-01 的记录","2月29日的记录中查 AB-562","2月29日的台灯有多高？",
    "批次 X_2040-02-29 的记录","编号 2040-02-29 的记录","2月29日的记录仪在哪里？",
    "2月29日的发言稿要打印吗？","2月29日去看仓库","2月29日海棠移栽记录","2月29日那次比赛的记录"]){
    assert(!(await read(query)).items.some(r=>r.excerpt===fact),query);
  }
  const strong=await read("2月29日的记录里，海棠每组各领几盆？",{budget:305});
  assert(strong.items.some(r=>r.excerpt.includes("海棠")),JSON.stringify(strong));
});

test("M4 no calendar expansion for a restricted, current, disabled or changed chat",async t=>{
  const {x,chat,read}=await crowded(t);
  const query="2月29日的原话是什么？",key=chat.meta.conversationKey!;
  assert((await read(query)).items.some(r=>r.excerpt===fact));
  assert(!(await read(query,{expand:false})).items.some(r=>r.excerpt===fact));
  assert(!(await read(query,{exclude:key})).items.some(r=>r.excerpt===fact));
  x.off.add(key);
  assert(!(await read(query)).items.some(r=>r.excerpt===fact));
  x.off.clear();
  chat.items[0].at=Date.parse(at)-1000;
  x.save(chat);
  assert(!(await read(query)).items.some(r=>r.excerpt===fact));
});

test("M4 the date cannot promote a clipped phrase after rechecking the original",async t=>{
  const clipped="小鹭把托盘送到西楼";
  const {read,x}=await crowded(t,clipped);
  assert(x.events().some(r=>r.text===clipped));
  assert(!(await read("2月29日的记录")).items.some(r=>r.excerpt===clipped));
});

test("M4 a dated question preserves pending work and a verified revision warning ahead of a calendar match",async t=>{
  const {x,read}=await crowded(t);
  const update="另配一辆小车。",draft="园艺车暂定交给植物组。";
  const query="2月29日的原话是什么？";
  x.addTurn(update);
  await x.extract();
  const pending=await read(query,{budget:290});
  assert(pending.items.some(r=>r.excerpt===update),JSON.stringify(pending));
  assert.equal(await x.run(({events,pages})=>[{
    op:"write",id:pages[0].id,kind:"overview",title:pages[0].title,text:draft,state:"requirement",
    events:[events.find(e=>e.increment)!.id],review:true,
  }]),"completed");
  const revised=await read(query,{budget:520});
  assert(!JSON.stringify(revised).includes(draft));
  assert(revised.items.some(r=>r.title.includes("修订待复核")),JSON.stringify(revised));
  assert(revised.items.some(r=>r.excerpt===update),JSON.stringify(revised));
});

test("M4 an assistant reply, file, declaration and merged page on the next day do not date the user message",async t=>{
  const midnight=Date.parse("2040-03-01T00:00:00Z");
  let now=midnight-10;
  t.mock.method(Date,"now",()=>now);
  const x=organizeLab(t);
  const text="请沿用旧目录。";
  const chat=x.saved(text,undefined,midnight-1);
  chat.items.splice(1,0,{kind:"assistant",id:randomUUID(),at:midnight,text:"建议先装订。"});
  x.save(chat);
  x.sources.saved(x.a,chat);
  now+=20;
  x.advance(20);
  x.file("清单.txt","书架还有余位。");
  await x.index.scan();
  await x.sources.reconcile(x.a);
  await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"write",kind:"topic",title:"装订安排",text,state:"requirement",events:events.map(e=>e.id),
  }]),"completed");
  const page=x.pages()[0];
  assert(page&&page.evidenceAt>=midnight&&page.events.length===3);
  x.controls.declare(x.a,x.revision(),"暂存于木柜。");
  const read=async(date:string)=>(await new Recall(x.sources,x.full,x.current).select(date+"的记录",
    "elsewhere",new AbortController().signal,undefined,undefined,true)).records.map(r=>r.item);
  const rows=await read("2040-03-01");
  assert.deepEqual(rows,await read("2040-03-02"));
  assert(rows.some(i=>i.kind==="topic"&&!i.asOf));
  assert(rows.some(i=>i.role==="file"&&!i.asOf));
  for(const role of ["assistant","declaration"])assert(rows.some(i=>i.role===role&&i.asOf?.startsWith("2040-03-01")));
});
