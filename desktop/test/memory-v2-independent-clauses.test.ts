import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { packMemory, Recall } from "../src/main/custom/memory/v2/recall";

async function project(t:TestContext,code=""){
  const x=organizeLab(t);
  const other="吊牌先放在仓库。",task="这批还有六件放在后场。",omitted="暂借明细另行查证。";
  const report=["复查清点时先按组数。","复查清点时不要拆袋。","复查清点有照片可看。","复查清点的共二十件。"+code];
  async function take(quotes:{quote:string;state:string;review?:boolean}[]){
    const chat=x.addTurn(quotes.map(q=>q.quote).join(""));
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(()=>({quotes:quotes.map(q=>({...q,id:"s1"}))}))),"completed");
    assert.equal(await x.run(()=>[]),"completed");
    x.advance(1000);
    return chat.meta.conversationKey!;
  }
  const key=await take([{quote:other,state:"requirement"},{quote:task,state:"observation"},
    {quote:omitted,state:"observation",review:true}]);
  const now=await take(report.map(quote=>({quote,state:"observation"})));
  const read=async(query:string,exclude="other",view?:"events")=>{
    const selection=await new Recall(x.sources,x.full,x.current).select(query,exclude,
      new AbortController().signal,view,undefined,true);
    let n=0;
    const pack=(size:number)=>packMemory(selection,()=>"R"+(++n),view,size);
    // The two records connected to the query, a first fact from the older
    // turn and one independent detail fit. No extra room for duplicate text.
    const {value,refs}=pack(993);
    assert(!JSON.stringify(value).includes(omitted));
    assert.deepEqual(refs.map(r=>r.ref),value.items.map(r=>r.ref));
    return {items:value.items,full:pack(3584).value.items};
  };
  return {read,key,task,report,now,other};
}

test("M4 a second fact can accompany the first when a newer source already supplies several literal excerpts",async t=>{
  const {read,key,task,report,other}=await project(t);
  const query="复查清点的数量？";
  const {items,full}=await read(query);
  assert(full.some(r=>r.excerpt===task));
  assert(items.some(r=>r.kind==="source"&&r.excerpt===report.join("")));
  assert(items.some(r=>r.kind==="event"&&report.includes(r.excerpt)));
  assert(items.some(r=>r.excerpt===other));
  assert(items.some(r=>r.excerpt===task),items.map(i=>i.excerpt).join(" / "));
  assert(!(await read(query,key)).full.some(r=>r.excerpt===task));
  assert(report.every(s=>full.some(r=>r.excerpt===s)));
});

test("M4 identifier matches and explicit timeline results retain their own priority",async t=>{
  const {read,report}=await project(t," E-504。");
  const query="E-504 的复查结果是什么？";
  const {items}=await read(query);
  assert(items.some(i=>i.excerpt===report[3]));
  const events=await read(query,"other","events");
  assert(events.full.length&&events.full.every(r=>r.excerpt.includes("E-504")&&r.kind==="event"));
});

test("M4 preserve a verified route for every source and state before delaying its literal duplicates",async t=>{
  const x=organizeLab(t);
  const first="展台的交接和检查已经安排。",second="请先清点展台。",observation="展台有两层。";
  for(const rows of [[first,"另有一个服务台。"],[second,observation]]){
    x.addTurn(rows.join(""));
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(()=>({quotes:rows.map(quote=>({
      id:"s1",quote,state:quote===second?"requirement":"observation",
    }))}))),"completed");
    assert.equal(await x.run(()=>[]),"completed");
  }
  const selection=await new Recall(x.sources,x.full,x.current).select("展台的交接和检查","other",
    new AbortController().signal,undefined,undefined,true);
  const sources=selection.records.filter(r=>r.link.kind==="source");
  assert.equal(sources.length,2);
  const route=(text:string)=>selection.records.find(r=>r.item.excerpt===text)!;
  const base=[route(first),...sources,route(observation),route(second)];
  const spare=route("另有一个服务台。");
  assert(base.every(Boolean)&&spare);
  const pack=(rows:typeof base,budget=3584)=>{
    let n=0;
    return packMemory({...selection,records:rows},()=>"R"+(++n),undefined,budget);
  };
  const target=pack(base);
  // Simulate pressure from an unrelated valid event after both originals.
  const extra={...spare,at:123,link:{...spare.link,id:"independent"},alsoIn:undefined,
    item:{...spare.item,excerpt:"门口有灯。"}};
  const {value,refs}=pack([...base,extra],Buffer.byteLength(JSON.stringify(target.value)));
  assert(value.partial);
  for(const text of [observation,second]){
    const row=value.items.find(i=>i.kind==="event"&&i.excerpt===text);
    assert(row,text);
    const link=refs.find(r=>r.ref===row.ref)!.memoryV2!;
    const check=new Recall(x.sources,x.full,x.current);
    const basis=await check.select("","other",new AbortController().signal,"basis",link);
    assert.equal(basis.records[0].item.excerpt,second+observation);
  }
  assert(!JSON.stringify(value).includes("alsoIn"));
});
