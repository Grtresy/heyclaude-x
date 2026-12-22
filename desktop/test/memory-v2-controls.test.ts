import assert from "node:assert/strict";
import { test } from "node:test";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { Recall } from "../src/main/custom/memory/v2/recall";
import { pageRows } from "../src/main/custom/memory/v2/view";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake } from "./fixtures/memory-v2-pipeline";

test("M4 desktop distinguishes pending and timeline-only events from a page's evidence dates",async t=>{
  const x=organizeLab(t);
  const inspect=async()=>(await pageRows(x.controls,x.a,x.revision())).rows;
  x.addTurn("早班从东门进。");await x.extract();
  const [first]=await inspect();
  assert.equal(first.organization,"pending");
  assert.equal(await x.run(()=>[]),"completed");
  assert.equal((await inspect())[0].organization,"timeline");
  x.advance(90_000);
  x.addTurn("晚班从南门进。");await x.extract();
  const earlier=(await inspect()).map(e=>e.at);
  assert.equal(await x.run(({events})=>[{op:"write",kind:"topic",title:"班次",
    text:"早班从东门进。晚班从南门进。",state:"requirement",events:events.map(e=>e.id)}]),"completed");
  const displayed=await inspect();
  assert.deepEqual(displayed.find(r=>r.kind==="topic")?.basisTime,
    {first:Math.min(...earlier),last:Math.max(...earlier),kind:"recorded"});
  assert.equal(displayed.filter(r=>r.kind==="event"&&r.organization===undefined).length,2);
  assert(Math.max(...earlier)>Math.min(...earlier));
});

test("M4 file evidence shows observation time only while the original is still verified",async t=>{
  const x=organizeLab(t);
  x.file("章程.txt","等门厅油漆干了再开放。");
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert.equal(await x.run(({events})=>[{op:"quote",kind:"topic",title:"门厅",event:events[0].id}]),"completed");
  const inspect=async()=>(await pageRows(x.controls,x.a,x.revision())).rows;
  const before=await inspect();
  assert.equal(before.length,2);
  assert(before.every(row=>row.basisTime?.kind==="observed"));
  x.file("章程.txt","改从南门进。");
  assert.deepEqual(await inspect(),[]);
});

for(const action of ["correct","forget"] as const)test("M3 "+action+" reopens only events losing their last live page",async t=>{
  const x=organizeLab(t);
  const prior="门口保留旧站牌。",removed="班车从西门发车。",revised="班车从东门发车。";
  const alone="保留接待台。",covered="行李寄存在前厅。";
  x.addTurn(prior);x.addTurn(removed);await x.extract();
  assert.equal(await x.run(({events})=>[
    {op:"write",kind:"overview",title:"接驳",state:"requirement",text:prior+removed,events:events.map(e=>e.id)},
  ]),"completed");
  x.addTurn(alone);x.addTurn(covered);await x.extract();
  assert.equal(await x.run(({events,pages})=>{
    const id=(text:string)=>events.find(e=>e.text===text)!.id;
    const mixed={op:"write",state:"requirement",events:[id(alone),id(removed)]};
    return [
      {...mixed,kind:"overview",id:pages[0].id,title:"接驳",text:alone+removed+covered,events:[...mixed.events,id(covered)]},
      {...mixed,kind:"topic",title:"接待",text:alone+removed},
      {op:"quote",kind:"topic",title:"行李",event:id(covered)},
    ];
  }),"completed");
  assert.equal(x.pages().length,3);
  assert(!x.events().some(e=>e.text===prior));
  const target=x.events().find(e=>e.text===removed)!.id;
  if(action==="correct")x.controls.declare(x.a,x.revision(),revised,target);
  else x.controls.forget(x.a,x.revision(),target);
  const pending=action==="correct"?[alone,revised]:[alone];
  assert.deepEqual(x.pages().map(p=>p.text),[covered]);
  assert.deepEqual(new Set(x.events().map(e=>e.text)),new Set([...pending,covered]));
  assert.deepEqual(new Set(x.graph.recentEvents(x.a.key,10,{pending:true}).map(e=>e.text)),new Set(pending));
  const recalled=await new Recall(x.sources,x.full,x.current).select("继续","",new AbortController().signal);
  assert.deepEqual(new Set(recalled.records.map(r=>r.item.excerpt)),new Set([...pending,covered]));
  const increments:string[]=[];
  assert.equal(await x.run(({events})=>events.filter(e=>e.increment).map(e=>{
    increments.push(e.text);
    return {op:"quote",title:e.text,kind:"topic",event:e.id};
  })),"completed");
  assert.deepEqual(new Set(increments),new Set(pending));
  assert.equal(x.queue.status(x.a.key).pendingEvents,0);
});

test("M3 correcting a mixed page cannot reintroduce same-source, held or private material",async t=>{
  const x=organizeLab(t);
  const first="集合在北门。",sibling="取票在北门。",held="草案仍需核对。",secret="内场座位在后排。",next="改在南门集合。";
  x.addTurn(first+sibling);x.addTurn(held);const privateChat=x.addTurn(secret);
  queueExtraction(x.graph,x.a,true);
  for(let i=0;i<3;i++)assert.equal(await x.step(fake(([r])=>({
    quotes:(r.text===first+sibling?[first,sibling]:[r.text]).map(quote=>({
      id:r.id,quote,state:"requirement",review:quote===held,
    })),
  }))),"completed");
  assert.equal(await x.run(({events})=>[
    {op:"write",kind:"overview",title:"行程",text:first+sibling+secret,state:"requirement",events:events.map(e=>e.id)},
    {op:"quote",kind:"topic",title:"草稿",event:events.find(e=>e.text===first)!.id,review:true},
  ]),"completed");
  assert.equal(x.pages().length,1);
  x.off.add(privateChat.meta.conversationKey!);
  x.controls.declare(x.a,x.revision(),next,x.events().find(e=>e.text===first)!.id);
  const recalled=await new Recall(x.sources,x.full,x.current).select("继续","",new AbortController().signal,undefined,undefined,true);
  assert.deepEqual(recalled.records.map(r=>r.item.excerpt),[next]);
  assert(!x.graph.pages(x.a.key,true).length);
  assert(x.graph.recentEvents(x.a.key,10,{review:true}).find(e=>e.text===held)?.review);
  assert(x.graph.recentEvents(x.a.key,10,{archive:true}).find(e=>e.text===sibling)?.replaced);
});

test("M3 an empty revision after a correction keeps the independently supported timeline entry",async t=>{
  const x=organizeLab(t);
  const keep="午餐在二楼。",change="会议在一楼。",next="会议改在三楼。";
  x.addTurn(keep);x.addTurn(change);await x.extract();
  assert.equal(await x.run(({events})=>[
    {op:"write",kind:"overview",title:"会务",text:keep+change,state:"requirement",events:events.map(e=>e.id)},
    {op:"write",kind:"topic",title:"会务草案",text:keep+change,state:"requirement",events:events.map(e=>e.id),review:true},
  ]),"completed");
  const correction=x.controls.declare(x.a,x.revision(),next,x.events().find(e=>e.text===change)!.id);
  assert.equal(await x.run(()=>[]),"completed");
  assert.deepEqual(new Set(x.events().map(e=>e.text)),new Set([keep,next]));
  x.controls.forget(x.a,x.revision(),correction);
  assert.deepEqual(x.events().map(e=>e.text),[keep]);
});

test("M3 releasing earlier evidence is local to its old versions and never revives a later archived event",async t=>{
  const x=organizeLab(t);
  const keep="先去甲站。",prior="途中在乙站休息。",change="再去丙站。",next="改去丁站。";
  x.addTurn(keep);x.addTurn(prior);await x.extract();
  const update=async(text:string,include:boolean)=>x.run(({events,pages})=>[
    {op:"write",kind:"topic",id:pages[0]?.id,title:"路线",text:include?keep+text:text,state:"requirement",
      events:events.filter(e=>e.text===text||include&&e.text===keep).map(e=>e.id)},
  ]);
  assert.equal(await update(prior,true),"completed");
  const old=x.pages()[0];
  x.addTurn(change);await x.extract();
  assert.equal(await update(change,true),"completed");
  const mixed=x.pages()[0],keptId=x.events().find(e=>e.text===keep)!.id;
  x.controls.declare(x.a,x.revision(),next,x.events().find(e=>e.text===change)!.id);
  // No local provenance flag in a version read, a desktop row or a model input.
  for(const p of [old,mixed])assert.deepEqual(x.graph.page(x.a.key,p.id,p.version),p);
  const view=await pageRows(x.controls,x.a,x.revision());
  assert(!JSON.stringify(view).includes("_released"));
  assert.equal(await x.run(input=>{
    assert(!JSON.stringify(input).includes("_released"));
    return [];
  }),"completed");
  assert.deepEqual(new Set(x.events().map(e=>e.text)),new Set([keep,next]));
  const extra="沿河边步行。",last="全程改乘地铁。";
  x.addTurn(extra);await x.extract();assert.equal(await update(extra,true),"completed");
  const other=x.events().find(e=>e.text===extra)!.id;
  x.addTurn(last);await x.extract();assert.equal(await update(last,false),"completed");
  assert(x.graph.events(x.a.key,[keptId])[0].archived);
  x.controls.forget(x.a,x.revision(),other);
  assert(!x.events().some(e=>e.text===keep||e.text===prior));
  assert(x.graph.events(x.a.key,[keptId])[0].replaced);
});
