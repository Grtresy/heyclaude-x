import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake, predicted } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { packMemory, Recall } from "../src/main/custom/memory/v2/recall";

async function noisyProject(t:TestContext,publish=false){
  const x=organizeLab(t);
  const unrelated="清样已经装订。",fact="第一排的麦克风移到了门边。",hidden="麦克风的领取凭据尚待核对。";
  const discussion=x.saved(unrelated+fact+hidden);
  const proposal="我会把纸条贴在椅背上。";
  discussion.items.splice(1,0,{kind:"assistant",id:randomUUID(),at:discussion.meta.createdAt+1,text:proposal});
  x.save(discussion);
  x.sources.saved(x.a,discussion);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(([user,assistant])=>({events:[
    predicted(user,"requirement",unrelated),predicted(user,"observation",fact),
    {...predicted(user,"observation",hidden),review:true},predicted(assistant,"proposal"),
  ]}))),"completed");
  assert.equal(await x.run(({events})=>publish?[fact,proposal].map((text,i)=>({
    op:"quote",kind:"topic",title:i?"纸条":"话筒",event:events.find(e=>e.text===text)!.id,
  })):[]),"completed");
  if(publish)assert.equal(x.pages().filter(p=>p.kind==="topic").length,2);
  x.advance(1000);
  x.addTurn("各处的盆栽照原计划摆。");
  await x.extract();
  assert.equal(await x.run(({events})=>[..."甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥东西"].map(label=>({
    op:"write",kind:"overview",title:label+"区",text:label+"区的盆栽照原计划摆。",state:"requirement",
    events:[events.find(e=>e.increment)!.id],
  }))),"completed");
  const read=async (question:string,exclude="other")=>{
    const selection=await new Recall(x.sources,x.full,x.current).select(question,exclude,
      new AbortController().signal,undefined,undefined,true);
    let n=0;
    const {value,refs}=packMemory(selection,()=>"R"+(++n),undefined,625);
    assert(value.partial);
    assert(!JSON.stringify(value).includes(hidden));
    assert.deepEqual(refs.map(r=>r.ref),value.items.map(r=>r.ref));
    return value.items;
  };
  return {read,discussion,fact,proposal,x};
}

test("M4 a published exact quote keeps the event's direct hit ahead of unrelated overviews",async t=>{
  const {read,discussion,fact,x}=await noisyProject(t,true);
  const query="麦克风在哪里？";
  const rows=await read(query);
  const hits=rows.filter(i=>i.excerpt===fact);
  assert.equal(hits.length,1);
  assert.equal(hits[0].kind,"topic");
  assert.equal(hits[0].role,undefined); // A sentence from a longer turn is not a verbatim page of that entire message.
  assert(hits[0].title.includes("原文有省略"));
  assert(rows.some(i=>i.kind==="overview"));
  assert(!(await read(query,discussion.meta.conversationKey!)).some(i=>i.excerpt===fact));
  x.off.add(discussion.meta.conversationKey!);
  assert(!(await read(query)).some(i=>i.excerpt===fact));
});

test("M4 a quoted proposal keeps its speaker match before the verification limit",async t=>{
  const {read,discussion,proposal}=await noisyProject(t,true);
  const query="你之前建议怎么做？";
  const rows=await read(query);
  assert.equal(rows.filter(i=>i.excerpt===proposal).length,1);
  assert(rows.some(i=>i.excerpt===proposal&&i.kind==="topic"&&i.role==="assistant"&&i.state==="proposal"));
  assert(!(await read(query,discussion.meta.conversationKey!)).some(i=>i.excerpt===proposal));
  assert(!(await read("盆栽摆好了吗？")).some(i=>i.excerpt===proposal));
});

test("M4 matching an assistant cannot promote the same wording from a newer user event",async t=>{
  const {read,discussion,proposal,x}=await noisyProject(t,true);
  x.addTurn(proposal);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(([user])=>({events:[predicted(user,"proposal")]}))),"completed");
  assert.equal(await x.run(({events})=>[{
    op:"quote",kind:"topic",title:"椅背",event:events.find(e=>e.increment)!.id,
  }]),"completed");
  assert.equal(x.pages().filter(p=>p.text===proposal).length,2);
  const query="你之前建议怎么做？";
  const hits=(await read(query)).filter(i=>i.excerpt===proposal);
  assert.deepEqual(hits.map(i=>[i.title,i.role]),[["纸条","assistant"]]);
  assert(!(await read(query,discussion.meta.conversationKey!)).some(i=>i.excerpt===proposal));
});

test("M4 a promoted quote retains its version and only a verified pending revision warns it",async t=>{
  const {read,discussion,fact,x}=await noisyProject(t,true);
  const prior=x.pages().find(p=>p.text===fact)!;
  const newer="话筒现在移到了舞台侧面。",draft="仅供复核的场地";
  const update=x.addTurn(newer);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(([user])=>({events:[predicted(user)]}))),"completed");
  assert.equal(await x.run(({events,pages})=>[{
    op:"quote",id:pages.find(p=>p.text===fact)!.id,kind:"topic",title:draft,review:true,
    event:events.find(e=>e.increment)!.id,
  }]),"completed");
  const query="麦克风在哪里？";
  const selected=await new Recall(x.sources,x.full,x.current).select(query,"other",
    new AbortController().signal,undefined,undefined,true);
  const hit=selected.records.find(r=>r.item.excerpt===fact)!;
  assert.deepEqual(hit.link,{kind:"topic",id:prior.id,version:prior.version});
  assert.equal(hit.item.asOf,new Date(discussion.meta.createdAt).toISOString());
  const rows=await read(query);
  assert.equal(rows.filter(i=>i.excerpt===fact).length,1);
  assert(rows.some(i=>i.excerpt===fact&&i.title.includes("待复核")));
  assert(rows.some(i=>i.excerpt===newer&&i.kind==="event"));
  assert(!JSON.stringify(rows).includes(draft));
  const current=await read(query,update.meta.conversationKey!);
  assert(current.some(i=>i.excerpt===fact));
  assert(!current.some(i=>i.title.includes("待复核")||i.excerpt===newer));
});

test("M4 keep the relevant verified sentence before a crowded set of summaries without exposing its held sibling",async t=>{
  const {read,discussion,fact}=await noisyProject(t);
  const query="第一排的麦克风在哪里？";
  const rows=await read(query);
  assert(rows.some(i=>i.excerpt===fact&&i.kind==="event"&&i.role==="user"&&i.title.includes("原文有省略")));
  assert(rows.some(i=>i.kind==="overview"));
  assert(!(await read(query,discussion.meta.conversationKey!)).some(i=>i.excerpt===fact));
});

test("M4 a question about an earlier assistant proposal can find that role among user summaries",async t=>{
  const {read,discussion,proposal}=await noisyProject(t);
  const query="你之前建议怎么做？";
  const rows=await read(query);
  assert(rows.some(i=>i.excerpt===proposal&&i.role==="assistant"&&i.state==="proposal"));
  assert(!(await read(query,discussion.meta.conversationKey!)).some(i=>i.excerpt===proposal));
  assert(!(await read("盆栽摆好了吗？")).some(i=>i.excerpt===proposal));
});

test("M4 a directly matching instruction can point to another accepted sentence through a shared subject",async t=>{
  const x=organizeLab(t);
  const earlier="巡场那天由田老师看管车棚。",later="交班以后先联系车棚的值守人。";
  const other="记得把展板装好。",held="电话簿还在复查。";
  const session=x.addTurn(other+earlier+held);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(([r])=>({events:[
    predicted(r,"requirement",other),predicted(r,"observation",earlier),
    {...predicted(r,"observation",held),review:true},
  ]}))),"completed");
  assert.equal(await x.run(()=>[]),"completed");
  x.addTurn(later);await x.extract();
  assert.equal(await x.run(({events})=>[..."甲乙丙丁戊己庚辛"].map(label=>({
    op:"write",kind:"overview",title:label+"组",text:label+"组交班以后先联系值守人。",
    state:"requirement",events:[events.find(e=>e.increment)!.id],
  }))),"completed");
  const read=async (exclude="other")=>{
    const d=await new Recall(x.sources,x.full,x.current).select("交班以后联系谁？",exclude,
      new AbortController().signal,undefined,undefined,true);
    let n=0;
    return packMemory(d,()=>"R"+(++n),undefined,675).value;
  };
  const packet=await read();
  assert(packet.items.some(i=>i.excerpt===later));
  assert(packet.items.some(i=>i.excerpt===earlier&&i.role==="user"&&i.kind==="event"));
  assert(!JSON.stringify(packet).includes(held));
  assert(!JSON.stringify(await read(session.meta.conversationKey!)).includes(earlier));
});
