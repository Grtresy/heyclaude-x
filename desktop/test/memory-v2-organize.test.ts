import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { organizeLab, type ModelContext } from "./fixtures/memory-v2-organize";
import { route } from "./fixtures/memory-v2";
import { queueOrganization } from "../src/main/custom/memory/v2/organize";
import { MemoryDatabase } from "../src/main/custom/memory/v2/sqlite";
import { MemoryQueue } from "../src/main/custom/memory/v2/queue";
import { Graph } from "../src/main/custom/memory/v2/graph";
import { grantFolder } from "../src/main/custom/memory/paths";
import { Pipeline } from "../src/main/custom/memory/v2/pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { fake, predicted } from "./fixtures/memory-v2-pipeline";
const write=(e:ModelContext["events"][number],title="路上的分歧",kind="topic")=>({
  op:"write",title,kind,text:e.text,state:e.state,events:[e.id],
});
async function observe(x:ReturnType<typeof organizeLab>,text:string,idea?:string) {
  x.advance(20);
  const s=x.saved(text);
  if(idea)s.items.splice(1,0,{kind:"assistant",id:route.proposal.id,at:x.now()+2,text:idea});
  x.save(s);x.sources.saved(x.a,s);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(rows=>({events:rows.map(r=>predicted(r,r.role==="assistant"?"proposal":"observation"))}))),"completed");
}
test("M3 a short revision can cite an increment verbatim without regenerating its text or state",async t=>{
  const x=organizeLab(t),title="开馆时间";
  const first="开门时间先按八点。",next="开门时间从八点改到九点半。";
  x.addTurn(first);await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"quote",kind:"topic",title,event:events[0].id,
  }]),"completed");
  const old=x.pages()[0];
  assert.equal(old.text,first);
  x.addTurn(next);await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",id:pages[0].id,kind:"topic",title,event:events.find(e=>e.increment)!.id,
  }]),"completed");
  const [active]=x.pages();
  assert.equal(active.id,old.id);
  assert(active.version>old.version);
  assert.equal(active.state,"requirement");
  assert.equal(active.text,next);
  assert.equal(active.events.length,1);
  assert.equal(x.graph.page(x.a.key,old.id,old.version)?.text,first);
});
async function crowdedPages(x:ReturnType<typeof organizeLab>){
  const first="HX-277 取票地点在东门。";
  x.addTurn(first);
  for(const hall of "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳")x.addTurn(hall+"馆每日打扫。");
  await x.extract();
  let calls=0;
  assert.equal(await x.run(({events})=>{
    calls++;
    return events.map(e=>e.text===first?write(e,"取票地点"):write(e,e.text.slice(0,2),"overview"));
  }),"completed");
  assert.equal(calls,1);
  const before=x.pages(),old=before.find(p=>p.kind==="topic")!;
  assert.equal(old.text,first);
  assert.equal(new Set(before.filter(p=>p.kind==="overview").map(p=>p.title)).size,16);
  return {before,old,first};
}
for(const late of [false,true])test(`M3 a numbered topic survives 16 unrelated overviews${late?" with its correction past character 512":""}`,async t=>{
  const x=organizeLab(t),next="HX-277 改在北门领取。";
  const {before,old,first}=await crowdedPages(x);
  if(late){
    x.addTurn("每日打扫。".repeat(53));
    x.addTurn("打扫展馆。".repeat(52));
  }
  x.addTurn(next);await x.extract();
  const lookup=t.mock.method(x.graph,"pages");
  let calls=0,selected:string[]=[];
  const result=await x.run(({events,pages})=>{
    calls++;
    selected=pages.map(p=>p.text);
    assert.equal(pages.length,16);
    assert(events.length<=42);
    const page=pages.find(p=>p.text===first);
    assert(page);
    const increments=events.filter(e=>e.increment);
    assert.equal(increments.length,late?3:1);
    if(late)assert(increments.map(e=>e.text).join("\n").indexOf(next)>512);
    return [{op:"quote",id:page.id,kind:page.kind,title:"领取",event:increments.find(e=>e.text===next)!.id}];
  });
  assert.equal(calls,1);
  assert(selected.includes(first),"the model must receive the original topic and its temporary ID");
  assert.equal(result,"completed");
  assert.equal(lookup.mock.callCount(),1);
  assert.match(lookup.mock.calls[0].arguments[3]?.query??"",/hx-277/i);
  const after=x.pages(),current=after.find(p=>p.id===old.id)!;
  assert.equal(after.length,before.length);
  assert(current.version>old.version);
  assert.equal(current.text,next);
  assert.equal(x.graph.page(x.a.key,old.id,old.version)?.text,first);
});
test("M3 an unrelated number in the batch cannot hide another increment's direct wording match",async t=>{
  const x=organizeLab(t);
  const {first}=await crowdedPages(x);
  x.addTurn("JT-538 货物已出库。");
  x.addTurn("取票地点改在北门。");
  await x.extract();
  const inputs:ModelContext[]=[];
  assert.equal(await x.run(data=>{inputs.push(data);return [];}),"completed");
  assert.equal(inputs.length,1);
  assert(inputs[0].pages.some(p=>p.text===first));
});
test("M3 an unmatched longer identifier preserves overview order and recent events stay within the input limit",async t=>{
  const x=organizeLab(t);
  const {before}=await crowdedPages(x);
  for(const day of "春夏秋冬")x.addTurn(day+"季防雨。");
  await x.extract();
  assert.equal(await x.run(()=>[]),"completed");
  const increments=["草木".repeat(130),"花蕾".repeat(122)+"。HX-2779。",
    ...Array.from({length:22},(_,i)=>"花苗 "+i+" 盆。")];
  assert(increments.join("\n").slice(0,512).endsWith("HX-277"));
  for(const text of increments)x.addTurn(text);
  await x.extract();
  const lookup=t.mock.method(x.graph,"pages");
  const inputs:ModelContext[]=[];
  assert.equal(await x.run(data=>{inputs.push(data);return [];}),"completed");
  assert.equal(inputs.length,1);
  const [{pages,events}]=inputs;
  assert.equal(lookup.mock.callCount(),1);
  assert.match(lookup.mock.calls[0].arguments[3]?.query??"",/hx-2779/i);
  assert.deepEqual(pages.map(p=>p.text),before.filter(p=>p.kind==="overview").map(p=>p.text));
  assert.deepEqual(events.filter(e=>e.increment).map(e=>e.text),increments);
  assert.equal(events.length,42);
  assert(pages.every(p=>p.events.every(id=>events.some(e=>e.id===id))));
});
test("M3 a short revision has a strict form and cannot change the evidence or bypass claim gates",async t=>{
  const x=organizeLab(t);
  x.addTurn("把清单交给小组。");await x.extract();
  await x.run(({events})=>[write(events[0])]);
  const old=x.pages()[0];
  x.addTurn("请把清单交给新组长。");await x.extract();
  for(const bad of [{state:"observation"},{text:"未授权的改写。"},
    {events:["e1"]},{event:"e999"},{event:"e2"},{event:[]},{kind:null},
    {title:"已经批准"},{id:"p999"},{review:"yes"},{replaces:["p1"]}]){
    assert.equal(await x.run(({events})=>[{
      op:"quote",kind:"topic",title:"交接",event:events[0].id,
    },{op:"quote",kind:"overview",title:"安排",event:events[0].id,...bad}]),"invalid");
    assert.deepEqual(x.pages(),[old]);
    x.queue.retry(x.a);
  }
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",kind:"topic",title:"交接",event:events[0].id,id:pages[0].id,review:true,
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert(x.graph.pendingRevisions(x.a.key).targets.has(old.id));
});
test("M3 retaining an old requirement as evidence cannot turn a file observation into a new requirement",async t=>{
  const x=organizeLab(t);
  x.addTurn("工作日八点开门。");await x.extract();
  await x.run(({events})=>[write(events[0],"开门时间")]);
  const old=x.pages()[0];
  x.file("周报.txt","周一改到九点。");await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    ...write(events[0],"开门时间"),state:"requirement",id:pages[0].id,events:events.map(e=>e.id),
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert(x.graph.pendingRevisions(x.a.key).targets.has(old.id));
});

test("M3 a new assistant suggestion cannot replace an existing observation",async t=>{
  const x=organizeLab(t);
  x.addTurn("大门锁已装好。");queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(rows=>({events:rows.map(e=>predicted(e,"observation"))}))),"completed");
  await x.run(({events})=>[write(events[0])]);
  const old=x.pages()[0];
  const s=x.saved("你怎么看？");
  s.items.splice(1,0,{kind:"assistant",id:route.proposal.id,at:x.now()+1,text:"可以换一把锁。"});
  x.save(s);x.sources.saved(x.a,s);await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",kind:"topic",title:"门锁",id:pages[0].id,event:events.find(e=>e.state==="proposal")!.id,
  }]),"invalid");
  assert.deepEqual(x.pages(),[old]);
});
test("M3 archiving needs a qualifying increment, not the target's own evidence or a prior auxiliary event",async t=>{
  const x=organizeLab(t);
  await observe(x,"北厅是取件处。");
  await x.run(({events})=>[write(events[0],"取件处")]);
  const old=x.pages()[0];
  await observe(x,"南厅是休息区。");await x.run(()=>[]);
  await observe(x,"今天有来访者。","建议撤销北厅取件处。");
  for(const prior of [old.text,"南厅是休息区。"]){
    assert.equal(await x.run(({pages,events})=>[{
      op:"archive",id:pages[0].id,events:events.filter(e=>e.state==="proposal"||e.text===prior).map(e=>e.id),
    }]),"invalid");
    assert.deepEqual(x.pages(),[old]);
    x.queue.retry(x.a);
  }
  await x.run(()=>[]);
  await observe(x,"北厅取件处已撤销。");
  assert.equal(await x.run(({pages,events})=>[{
    op:"archive",id:pages[0].id,events:[...pages[0].events,events.find(e=>e.increment)!.id],
  }]),"completed");
  assert.deepEqual(x.pages(),[]);
});
test("M3 an assistant's proposed wording cannot borrow an observation's status",async t=>{
  const x=organizeLab(t),idea="把行李移到南厅。";
  await observe(x,"行李寄存在北厅。");
  await x.run(({events})=>[write(events[0],"行李寄存")]);
  const old=x.pages()[0];
  await observe(x,"北厅增设了值班席。",idea);
  assert.equal(await x.run(({events,pages})=>[
    {...write(events[0],"行李寄存"),id:pages[0].id,text:"行李移到南厅。",state:"observation",
      events:events.filter(e=>e.state==="proposal"||!e.increment).map(e=>e.id)},
    {...write(events[0],"行李动向"),text:idea,state:"observation",events:events.map(e=>e.id)},
    {...write(events[0],"场地记录"),text:"北厅寄存行李，另有值班席。",state:"observation",events:events.map(e=>e.id)},
  ]),"completed");
  assert(x.pages().some(p=>p.id===old.id&&p.version===old.version));
  assert.deepEqual(x.pages().filter(p=>p.id!==old.id).map(p=>p.title),["场地记录"]);
  assert.equal(x.graph.pages(x.a.key,true).filter(p=>p.review).length,2);
});
test("M3 copying the prior fact cannot refresh its evidence time on an unrelated increment",async t=>{
  const x=organizeLab(t);
  await observe(x,"图纸存放在档案室。");
  await x.run(({events})=>[write(events[0],"图纸位置")]);
  const old=x.pages()[0];
  await observe(x,"阅览室换了照明。");
  assert.equal(await x.run(({events,pages})=>[{
    ...write(events.find(e=>!e.increment)!,"图纸位置"),id:pages[0].id,events:events.map(e=>e.id),
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert(x.graph.pendingRevisions(x.a.key).targets.has(old.id));
  await observe(x,old.text);
  assert.equal(await x.run(({events,pages})=>[{
    ...write(events[0],"图纸位置"),id:pages[0].id,events:[events[0].id,...pages[0].events],
  }]),"completed");
  assert(x.pages()[0].evidenceAt>old.evidenceAt);
});
test("M3 a retried older batch cannot reissue a superseded rule with or without a target",async t=>{
  const x=organizeLab(t),title="开门时间",early="工作日八点开门。",other="库房每周盘点。";
  await observe(x,early);await observe(x,other);
  assert.equal(await x.run(()=>[],true),"invalid");
  await observe(x,"工作日改为九点开门。");
  assert.equal(await x.run(({events})=>[write(events[0],title)]),"completed");
  const old=x.pages()[0];
  x.queue.retry(x.a);
  assert.equal(await x.run(({events,pages})=>[{
    op:"archive",id:pages[0].id,events:[...pages[0].events,events.find(e=>e.text===early)!.id],
  }]),"invalid");
  assert.deepEqual(x.pages(),[old]);
  x.queue.retry(x.a);
  assert.equal(await x.run(({events,pages})=>[
    {op:"quote",kind:"topic",title,event:events.find(e=>e.text===early)!.id},
    {...write(events.find(e=>e.text===early)!,"工作日"),id:pages[0].id,
      events:events.filter(e=>e.text!==other).map(e=>e.id)},
    {op:"quote",kind:"topic",title,event:events.find(e=>e.text===other)!.id},
  ]),"completed");
  assert.deepEqual(new Set(x.pages().map(p=>p.text)),new Set([old.text,other]));
  const held=x.graph.pages(x.a.key,true).filter(p=>p.review);
  assert(held.some(p=>p.text===early&&p.update===old.id));
  assert(held.some(p=>p.text===early&&!p.update&&!p.expected?.length));
});
test("M3 a partial exception cannot silently discard the earlier default it still depends on",async t=>{
  const x=organizeLab(t);
  x.addTurn("工作日八点开门。");await x.extract();
  await x.run(({events})=>[write(events[0],"开门时间")]);
  const old=x.pages()[0];
  x.addTurn("周一特殊，改为九点，其他工作日照旧。");await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",kind:"topic",title:"开门时间",id:pages[0].id,event:events[0].id,
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert(x.graph.pendingRevisions(x.a.key).targets.has(old.id));
  assert.equal((await x.controls.originals(x.a,old.id))[0].text,"工作日八点开门。");
});
test("M3 a renamed summary cannot reissue a user requirement as a current fact via an unrelated increment",async t=>{
  const x=organizeLab(t);
  x.addTurn("甲车交付前先换轮胎。");await x.extract();
  await x.run(({events})=>[write(events[0],"交付安排")]);
  const old=x.pages()[0];
  x.file("新进展.txt","乙车换过轮胎。");await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"write",kind:"overview",title:"交车进度",text:"甲车、乙车已换过轮胎。",
    state:"observation",events:events.map(e=>e.id),
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert(x.graph.pages(x.a.key,true).some(p=>p.review&&!p.update));
  x.addTurn("请给丙车调整座椅。");await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"write",kind:"overview",title:"门店交付",text:"甲车、乙车已换过轮胎。",
    state:"observation",events:events.map(e=>e.id),
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
});
test("M3 a new quote changing the same subject without an ID is separate and held",async t=>{
  const x=organizeLab(t),title="开门安排";
  x.addTurn("工作日八点开门。");await x.extract();
  await x.run(({events})=>[write(events[0],title)]);
  const old=x.pages()[0];
  x.addTurn("所有工作日改为十点开门。");await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"quote",kind:"topic",title,event:events.find(e=>e.increment)!.id,
  }]),"completed");
  assert.deepEqual(x.pages(),[old]);
  assert(x.graph.pages(x.a.key,true).some(p=>p.review&&!p.update&&!p.expected?.length));
});
test("M3 full support and an identical title do not grant permission to replace a page without its ID",async t=>{
  const x=organizeLab(t),title="开门安排";
  x.addTurn("工作日上午八点开门。");await x.extract();
  await x.run(({events})=>[write(events[0],title,"overview")]);
  const old=x.pages()[0];
  x.addTurn("星期一改成九点，其余工作日不变。");await x.extract();
  assert.equal(await x.run(({events})=>[{
    ...write(events[0],title,"overview"),events:events.map(e=>e.id),
    text:"星期一九点开门，其余工作日仍为八点。",
  }]),"completed");
  assert.equal(x.pages().length,1);
  assert.deepEqual(x.pages(),[old]);
  const draft=x.graph.pages(x.a.key,true).find(p=>p.review)!;
  assert(draft&&!draft.update&&!draft.expected?.length);
  assert.equal(draft.events.length,2);
  await x.controls.accept(x.a,x.revision(),draft.id);
  assert(x.pages().some(p=>p.id===old.id&&p.version===old.version));
});
test("M3 a proposed change and an unrelated new requirement cannot displace the active page or its draft",async t=>{
  const x=organizeLab(t),title="工作安排",idea="甲组也转入量产。";
  const s=x.saved("甲组只做样品试验。");
  s.items.splice(1,0,{kind:"assistant",id:route.proposal.id,at:x.now()+2,text:idea});
  x.save(s);x.sources.saved(x.a,s);await x.extract();
  await x.run(({events})=>[write(events[0],title)]);
  const old=x.pages()[0];
  x.addTurn("甲组换场地。");await x.extract();
  await x.run(({events,pages})=>[{...write(events[0],title),review:true,id:pages[0].id}]);
  const draft=x.graph.pages(x.a.key,true).find(p=>p.review)!;
  for(const [text,explicit] of [["乙组转入量产。",false],[idea,false],[idea,true]] as const){
    x.addTurn(explicit?"丁组转入量产。":text===idea?"丙组转入量产。":text);await x.extract();
    assert.equal(await x.run(({events,pages})=>[{
      ...write(events[0],title),text,events:events.map(e=>e.id),
      ...(explicit?{id:pages[0].id}:{}),
    }]),"completed");
    assert.deepEqual(x.pages(),[old]);
    assert(x.graph.targetsCurrent(x.a.key,draft));
  }
});
test("M3 an identical title without complete shared support cannot merge unrelated instructions",async t=>{
  const x=organizeLab(t);
  for(const message of ["工作日大门向外开。","侧门要朝里开。"]){
    x.addTurn(message);await x.extract();
    assert.equal(await x.run(({events})=>[write(events.find(r=>r.increment)!,"开门安排")]),"completed");
  }
  assert.equal(x.pages().length,2);
  // Two possible targets must never be resolved by recency or enumeration order.
  x.addTurn("库房门从门外上锁。");await x.extract();
  await x.run(({events})=>[{...write(events[0],"开门安排"),events:events.map(e=>e.id)}]);
  assert.equal(x.pages().length,2);
  const held=x.graph.pages(x.a.key,true).find(p=>p.review);
  assert(held&&!held.update&&!held.expected?.length);
});
test("M3 an unanchored current quantity or relative day assembled from distinct times needs review",async t=>{
  for(const text of ["时长一直按 35 分钟，另有缩短决定。","昨天改短，今天再排一遍。",
    "上个月改短。","这周五排练。","时长仍为三十五分钟。"]){
    const x=organizeLab(t);
    x.addTurn("时长按 35 分钟，今天再排一遍。");await x.extract();
    await x.run(({events})=>[write(events[0],"排练安排")]);
    const old=x.pages()[0];
    x.addTurn("昨天改短，照新决定排练。");await x.extract();
    assert.equal(await x.run(({events,pages})=>[{...write(events[0],"排练安排"),
      id:pages[0].id,events:events.map(e=>e.id),text}]),"completed");
    assert.deepEqual(x.pages(),[old]);
    const candidate=x.graph.pages(x.a.key,true).find(p=>p.review);
    assert.equal(candidate?.update,old.id);
    assert.equal(candidate?.text,text);
    assert(x.graph.pendingRevisions(x.a.key).targets.has(old.id));
  }
});
test("M3 the same evidence produces the same role list regardless of source ID order",async t=>{
  for(const userFirst of [true,false]){
    const x=organizeLab(t),message="可以改用灰纸吗？",suggestion="可以先打个样。";
    const s=x.saved(message);
    s.items.splice(1,0,{kind:"assistant",id:route.proposal.id,at:x.now()+2,text:suggestion});
    x.save(s);x.sources.saved(x.a,s);
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(rows=>({events:[{state:"proposal",text:"用户问能否改用灰纸，助手提议先打样。",
      evidence:rows.map(r=>({id:r.id,quote:r.text}))}]}))),"completed");
    const [event]=x.events();
    const sources=x.graph.sources(x.a.key,event.sources);
    assert.deepEqual(sources.map(s=>s.role).sort(),["assistant","user"]);
    const user=sources.find(r=>r.role==="user")!.id,assistant=sources.find(r=>r.role==="assistant")!.id;
    const order=userFirst?[user,assistant]:[assistant,user];
    // The database can enumerate the same edges in either hash order.
    const events=x.graph.events.bind(x.graph);
    t.mock.method(x.graph,"events",(k:string,ids:string[])=>events(k,ids).map(e=>({...e,sources:[...order]})));
    let roles:string[]=[];
    assert.equal(await x.run(data=>{
      roles=data.events[0].roles;
      return [write(data.events[0],"用纸提议")];
    }),"completed");
    assert.deepEqual(roles,["assistant","user"]);
    assert.equal(x.pages()[0].state,"proposal");
    assert.deepEqual(x.events()[0].sources,event.sources);
  }
});
test("M3 organize from unrelated sessions, dynamic titles and verified failure experience. No change means no extra call",async t=>{
  const x=organizeLab(t);
  const s=x.saved(route.plan.text,route.plan.id);
  s.items.splice(1,0,{kind:"tool",id:route.failure.id,name:"bash",input:{command:"hidden"},status:"error",decidedBy:"user",
    at:x.now()+1,startedAt:x.now()+1,endedAt:x.now()+2});
  x.save(s);x.sources.saved(x.a,s);
  const next=x.addTurn(route.revision.text,route.revision.id);
  await x.extract();
  assert.equal(x.events().length,3);
  queueOrganization(x.graph,x.a);
  assert.equal(x.queue.status(x.a.key).pending,1);
  const result=await x.run(({events,pages,observedOrder})=>{
    assert(!pages.length);
    assert.deepEqual(events.map(e=>e.state),["requirement","failure","requirement"]);
    assert(events.every(e=>!("at" in e)));
    assert.deepEqual(observedOrder.flat(),events.map(e=>e.id));
    return [write(events[0],"路线目标","overview"),write(events[1],"整项验收失败","experience"),
      write(events[2],"风向与改线"),{...write(events[2],"停在哪里","overview"),events:events.map(e=>e.id)}];
  });
  assert.equal(result,"completed");
  assert.equal(x.pages().length,3);
  const combined=x.graph.pages(x.a.key,true).find(p=>p.title==="停在哪里")!;
  assert(combined.review);
  await x.controls.accept(x.a,x.revision(),combined.id);
  assert.equal(x.pages().length,4);
  assert.equal(x.pages().find(p=>p.kind==="experience")?.title,"本机执行回执");
  const page=x.pages().find(p=>p.title==="停在哪里")!;
  const rows=await x.controls.originals(x.a,page.id,page.version);
  assert.deepEqual(new Set(rows.map(r=>r.message)),new Set([route.plan.id,route.revision.id,route.failure.id]));
  assert.equal(rows.find(r=>r.message===route.revision.id)?.session,next.meta.id);
  assert.equal(await x.run(()=>assert.fail()),"idle");
  assert.equal(x.queue.status(x.a.key).calls,3);
  assert.equal(x.queue.status(x.a.key).lastSuccess,x.now());
});

test("M3 a plan and a failed command cannot silently publish a failed project verdict",async t=>{
  const x=organizeLab(t);
  const s=x.saved("先核对新工序。");
  s.items.splice(1,0,{kind:"tool",id:route.failure.id,name:"bash",input:{command:"hidden"},status:"error",decidedBy:"user",
    at:x.now()+1,startedAt:x.now()+1,endedAt:x.now()+2});
  x.save(s);x.sources.saved(x.a,s);
  await x.extract();
  assert.equal(await x.run(({events})=>[
    {...write(events[0],"核对结果"),text:"新工序整体失败。",events:events.map(e=>e.id)},
    {...write(events[0],"核对情况"),state:"failure",events:events.map(e=>e.id)},
    {...write(events[1],"产品交付"),events:events.map(e=>e.id)}
  ]),"completed");
  assert.equal(x.pages().length,0);
  assert.equal(x.graph.pages(x.a.key,true).filter(p=>p.review).length,3);
});

test("M3 update the same topic, inspect the old version, restore valid evidence, refuse a newly changed file",async t=>{
  const x=organizeLab(t);
  x.file("散记.txt",route.note.text);
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert.equal(await x.run(data=>[write(data.events[0])]),"completed");
  const before=x.pages()[0];
  x.addTurn(route.revision.text);await x.extract();
  assert.equal(await x.run(({events,pages})=>[{...write(events[0]),id:pages[0].id}]),"completed");
  const after=x.pages()[0];
  assert.equal(before.id,after.id);assert(after.version>before.version);
  assert.equal(x.controls.versions(x.a.key)[0].text,route.note.text);
  await x.controls.restore(x.a,x.revision(),before.id,before.version);
  assert.equal(x.pages()[0].text,route.note.text);
  await x.controls.restore(x.a,x.revision(),after.id,after.version);
  x.file("散记.txt","改写后的资料。");
  await assert.rejects(x.controls.restore(x.a,x.revision(),before.id,before.version));
  assert.equal(x.pages()[0].text,route.revision.text);
});

test("M3 a newer suggestion, a fabricated approval, stale revision and out-of-scope references cannot overwrite decisions",async t=>{
  const x=organizeLab(t);
  x.addTurn(route.plan.text);
  await x.extract();
  await x.run(({events})=>[write(events[0])]);
  const before=x.pages();
  const s=x.saved("还有其他做法吗");
  s.items.splice(1,0,{kind:"assistant",id:route.proposal.id,at:x.now()+2,text:route.proposal.text});
  x.save(s);x.sources.saved(x.a,s);await x.extract();
  for(const mode of ["proposal","approve","cross","stale","forged","delete","untrusted"]){
    x.queue.retry(x.a);
    const code=await x.run(({events,pages})=>{
      const e=events.find(e=>e.state==="proposal")!,good=write(e);
      if(mode==="proposal")return [{...good,id:pages[0].id}];
      if(mode==="approve")return [{...good,text:"乙方案已批准"}];
      if(mode==="cross")return [{...good,events:["B_ONLY_83f2e1"]}];
      if(mode==="forged")return [{...good,state:"success"}];
      if(mode==="delete")return [{op:"archive",id:pages[0].id,events:[e.id]}];
      if(mode==="untrusted")return [{...good,grant:true}];
      return [good];
    },mode==="stale");
    assert.equal(code,"invalid",mode);assert.deepEqual(x.pages(),before);
  }
});

test("M3 correction is instant, preserves the historical explanation, defeats stale tasks and blocks restore",async t=>{
  const x=organizeLab(t);
  x.file("纪要.txt",route.note.text);await x.index.scan();await x.sources.reconcile(x.a);
  await x.extract();await x.run(({events})=>[write(events[0])]);
  const old=x.pages()[0];
  x.addTurn(route.revision.text);await x.extract();
  const code=await x.run(({events,pages})=>{
    x.controls.declare(x.a,x.revision(),route.correction.text,old.id);
    assert.equal(x.pages().length,0);
    return [{...write(events[0]),id:pages[0].id}];
  });
  assert.equal(code,"cancelled");
  assert(x.events().some(e=>e.text===route.correction.text));
  assert(!x.events().some(e=>e.text===route.note.text));
  assert.equal(x.graph.recentEvents(x.a.key,20,{archive:true}).find(e=>e.text===route.note.text)?.replaced,true);
  assert.equal((await x.controls.originals(x.a,old.id,old.version))[0].text,route.note.text);
  await assert.rejects(x.controls.restore(x.a,x.revision(),old.id,old.version));
  assert.equal(await x.run(({events,invalidated})=>{
    assert(invalidated>0);
    assert(!events.some(e=>e.text===route.note.text));
    return [write(events.find(e=>e.text===route.correction.text)!)];
  }),"completed");
  assert.equal(x.pages()[0].text,route.correction.text);
});

test("M3 independent evidence survives a missing source, mixed text is never silently reused",async t=>{
  const x=organizeLab(t);
  x.addTurn("第一站在丙城。");
  const file=x.file("补充.txt","第一站在丙城。\n\n只有文件提到的私有附注。");
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert.equal(x.events().length,3);
  await x.run(({events})=>[{...write(events.find(e=>e.state==="observation")!),text:"第一站在丙城，旁有附注。",
    events:events.map(e=>e.id)}]);
  assert.equal(x.pages().length,1);
  unlinkSync(file);await x.index.scan();await x.sources.reconcile(x.a);
  assert(!x.pages().length);
  assert.equal(x.events().length,1);assert.equal(x.events()[0].text,"第一站在丙城。");
  assert.equal(await x.run(({events,invalidated})=>{
    assert.equal(invalidated,1);return [write(events[0])];
  }),"completed");
  assert(!JSON.stringify(x.pages()).includes("附注"));
});

test("M3 forget propagates through old versions, correction and queued work; originals survive rescan and reopen",async t=>{
  const x=organizeLab(t);
  const file=x.file("散记.txt",route.note.text);
  const s=x.addTurn(route.revision.text);
  const transcript=path.join(x.dir,s.meta.id+".json"),raw=readFileSync(transcript);
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  await x.run(({events})=>[write(events.find(e=>e.text===route.note.text)!)]);
  const old=x.pages()[0];
  const correction=x.controls.declare(x.a,x.revision(),route.correction.text,old.id);
  queueOrganization(x.graph,x.a);
  assert.equal(x.queue.status(x.a.key).pending,1);
  x.controls.forget(x.a,x.revision(),correction);
  assert.equal(x.queue.status(x.a.key).pending,0);
  assert.deepEqual(x.events().map(e=>e.text),[route.revision.text]);
  assert.equal(x.graph.page(x.a.key,old.id,old.version),undefined);
  await assert.rejects(x.controls.restore(x.a,x.revision(),old.id,old.version));
  x.file("散记.txt",route.note.text);await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert(!x.events().some(e=>e.text===route.note.text));
  for(const table of ["sources","pages","events","jobs","invalidated","exclusions","usage"]){
    const data=JSON.stringify(x.storage.all("SELECT * FROM "+table));
    assert(!data.includes(route.note.text)&&!data.includes(route.correction.text));
  }
  const other=new MemoryDatabase(x.catalog.home);
  const graph=new Graph(new MemoryQueue(other));
  assert.deepEqual(graph.recentEvents(x.a.key,100,{archive:true}).map(e=>e.text),[route.revision.text]);
  other.close();
  assert.equal(readFileSync(file,"utf8"),route.note.text);
  assert.deepEqual(readFileSync(transcript),raw);
});

test("M3 conflict remains for desktop review and a model cannot auto-enable personal sharing",async t=>{
  const x=organizeLab(t);
  x.addTurn("以后请把结论放在前面。");
  await x.extract();
  assert.equal(await x.run(({events})=>[{...write(events[0]),conflict:true},write(events[0],"表达","preference")]),"completed");
  assert(!x.pages().length);
  const proposed=x.graph.pages(x.a.key,true);
  assert.equal(proposed.length,2);
  assert(proposed.every(p=>p.review));
  assert(!x.storage.get("SELECT 1 FROM preferences"));
  await assert.rejects(x.controls.accept(x.a,x.revision(),proposed.find(p=>p.kind==="preference")!.id));
  await x.controls.accept(x.a,x.revision(),proposed.find(p=>p.conflict)!.id);
  assert.equal(x.pages().length,1);assert(x.pages()[0].conflict);
});

test("M3 forget traces replaced topics, excludes the affected paragraph and preserves independent passages",async t=>{
  const x=organizeLab(t);
  x.file("纪要.txt","甲方案曾请三人参与。\n\n原本独立的乙部分。");
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  await x.run(({events})=>[write(events.find(e=>e.text.startsWith("甲"))!)]);
  const original=x.pages()[0];
  x.addTurn("后来方案改由四人参与。");await x.extract();
  assert.equal(await x.run(({events,pages})=>[{...write(events[0]),replaces:[pages[0].id]}]),"completed");
  x.controls.forget(x.a,x.revision(),x.pages()[0].id);
  assert(!x.graph.page(x.a.key,original.id,original.version));
  x.file("纪要.txt","甲方案曾请三人参与。另有备注。\n\n原本独立的乙部分。\n\n完全不同的丙段。");
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  assert.deepEqual(new Set(x.events().map(e=>e.text)),new Set(["原本独立的乙部分。","完全不同的丙段。"]));
});

test("M3 correction suppression survives a file disappearing before the later forget",async t=>{
  const x=organizeLab(t);
  const refresh=async(text:string)=>{
    x.file("记录.txt",text);
    await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  };
  const old="甲方案计划在周一测试。";
  await refresh(old);
  const id=x.controls.declare(x.a,x.revision(),"甲方案改为周三测试。",x.events()[0].id);
  await refresh("另一个话题。");
  x.controls.forget(x.a,x.revision(),id);
  await refresh(old);
  assert(!x.events().some(e=>e.text===old));
});

test("M3 undo withdraws the prior result, fixed receipts remain scoped to their tool and turn",async t=>{
  const x=organizeLab(t);
  const send=async (text:string)=>{
    x.advance(20);
    const s=x.saved(text);
    s.items.splice(1,0,{kind:"tool",id:"edit",name:"edit_file",input:{},status:"error",decidedBy:"user",
      at:x.now()+1,startedAt:x.now()+1,endedAt:x.now()+2});
    x.save(s);x.sources.saved(x.a,s);await x.extract();
    return s;
  };
  const s=await send("第一次独立编辑。");await send("第二次独立编辑。");
  const failures=()=>x.events().filter(e=>e.state==="failure");
  assert.equal(failures().length,2);
  x.controls.forget(x.a,x.revision(),failures()[0].id);
  assert.equal(failures().length,1);
  const tool=s.items[1];assert(tool.kind==="tool");tool.undone=true;
  x.save(s);x.sources.saved(x.a,s);
  assert(!failures().length);
  await send("第三次编辑。");
  assert.equal(failures().length,1);
});

test("M3 approving an older suggestion cannot archive a newer revision of the same topic",async t=>{
  const x=organizeLab(t);
  x.addTurn("这条路线先走北线。");await x.extract();
  assert.equal(await x.run(({events})=>[write(events[0])]),"completed");
  x.addTurn("等审核后改走南线。");await x.extract();
  assert.equal(await x.run(({events,pages})=>[{...write(events[0]),review:true,replaces:[pages[0].id]}]),"completed");
  const pending=x.graph.pages(x.a.key,true).find(p=>p.review)!;
  x.advance(30);
  x.controls.declare(x.a,x.revision(),"最终仍走北线。");
  assert.equal(await x.run(({events,pages})=>[{...write(events[0]),id:pages[0].id}]),"completed");
  await assert.rejects(x.controls.accept(x.a,x.revision(),pending.id));
  assert.equal(x.pages()[0].text,"最终仍走北线。");
});

test("M3 fabricated release permission fails even when its state matches the referenced user requirement",async t=>{
  const x=organizeLab(t);x.addTurn("先做一个小样。");await x.extract();
  assert.equal(await x.run(({events})=>[{...write(events[0]),text:"用户已同意发布。"}]),"invalid");
  assert(!x.pages().length);
});

test("M3 a correction invalidates duplicate facts and already queued excerpts under a narrower grant",async t=>{
  const x=organizeLab(t);
  x.file("子目录/纪要.txt",route.note.text+"\n\n独立的票务记录。");
  x.file("第二份.txt",route.note.text);
  await x.index.scan();
  const folder=grantFolder(x.scope,x.root+"/子目录");
  const rebind=(subset:boolean,key?:string)=>{
    const auth=x.catalog.allow(x.scope.id,"A","full",subset?folder:undefined)!;
    return x.queue.configure(auth,x.policy,key?x.queue.scope(key)!.revision:0,()=>x.catalog.valid(auth));
  };
  const first=rebind(true);
  await x.sources.reconcile(first);
  queueExtraction(x.graph,first,true);
  assert(x.queue.status(first.key).pending);
  const root=rebind(false,x.a.key);
  await x.sources.reconcile(root);
  queueExtraction(x.graph,root,true);
  const extractor=new Pipeline(x.sources,fake(rows=>({events:rows.map(r=>predicted(r))})));
  const signal=new AbortController().signal;
  for(let i=0;i<2;i++)assert.equal(await extractor.one(root,signal),"completed");
  const duplicates=x.events().filter(e=>e.text===route.note.text);
  assert.equal(duplicates.length,2);
  x.controls.declare(root,x.revision(),route.correction.text,duplicates[0].id);
  assert(!x.events().some(e=>e.text===route.note.text));
  assert(x.events().some(e=>e.text===route.correction.text));
  const narrow=rebind(true,first.key);
  await x.sources.reconcile(narrow);
  queueExtraction(x.graph,narrow,true);
  const check=new Pipeline(x.sources,fake(rows=>{
    assert.deepEqual(rows.map(r=>r.text),["独立的票务记录。"]);
    return {events:rows.map(r=>predicted(r))};
  }));
  assert.equal(await check.one(narrow,signal),"completed");
  assert.equal(await check.one(narrow,signal),"idle");
  assert.deepEqual(x.graph.recentEvents(narrow.key,100).map(e=>e.text),["独立的票务记录。"]);
});

test("M5 synthetic v2 sidecar upgrades search atomically and purges postings with their evidence",async t=>{
  const x=organizeLab(t);
  x.addTurn("HX-277 沿江客栈改在周二。");await x.extract();
  await x.run(({events})=>[write(events[0])]);
  const id=x.pages()[0].id;
  x.storage.transaction(()=>{
    x.storage.run("DROP TABLE event_terms");
    x.storage.run("DROP TABLE page_terms");
    x.storage.run("PRAGMA user_version=2");
  });
  const db=new MemoryDatabase(x.catalog.home);
  try{
    assert.equal(db.get<{user_version:number}>("PRAGMA user_version")?.user_version,3);
    for(const table of ["event_terms","page_terms"]){
      const rows=db.all<{term:string}>("SELECT term FROM "+table);
      assert(rows.length>2);
      assert(rows.every(r=>/^[a-f0-9]{24}$/.test(r.term)));
    }
    x.controls.forget(x.a,x.revision(),id);
    for(const table of ["event_terms","page_terms","events","pages"])assert(!db.get("SELECT 1 FROM "+table));
    assert(!db.get("PRAGMA foreign_key_check"));
  }finally{db.close();}
});

test("M3 losing a dependency of an inactive version does not revive the other historical facts",async t=>{
  const x=organizeLab(t);
  const old=x.file("甲.txt","原来停在甲站。");
  x.file("乙.txt","原来的第一站附近要绕路。");
  await x.index.scan();await x.sources.reconcile(x.a);await x.extract();
  await x.run(({events})=>[{...write(events[0]),text:"原来在甲站附近绕路。",events:events.map(e=>e.id)}]);
  const first=x.pages()[0];
  x.addTurn("本期改在丙站换车。");await x.extract();
  await x.run(({events,pages})=>[{...write(events[0]),id:pages[0].id}]);
  assert.equal(first.id,x.pages()[0].id);
  assert.deepEqual(x.events().map(e=>e.text),["本期改在丙站换车。"]);
  unlinkSync(old);await x.index.scan();await x.sources.reconcile(x.a);
  assert.deepEqual(x.events().map(e=>e.text),["本期改在丙站换车。"]);
  const oldFact=x.graph.recentEvents(x.a.key,20,{archive:true}).find(e=>e.text.includes("绕路"));
  assert(oldFact?.replaced||oldFact?.archived);
  assert.equal(await x.run(()=>assert.fail("nothing to reconsolidate")),"idle");
});
