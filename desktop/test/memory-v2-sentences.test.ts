import { test } from "node:test";
import assert from "node:assert/strict";
import type { Atom } from "../src/main/custom/memory/v2/contracts";
import { extractInput, validateExtraction, queueExtraction } from "../src/main/custom/memory/v2/extract";
import { pipelineLab, fake } from "./fixtures/memory-v2-pipeline";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { Recall } from "../src/main/custom/memory/v2/recall";

const condition="转告大家，等样品到齐，核对后请我签字，再做封装。";
const observation="第一车还没到。";
const aside="陈老师只负责外箱设计。";
const message=condition+observation+aside;
const atom=(text=message,role:Atom["role"]="user"):Atom=>({
  id:"local-source",text,role,digest:"digest",bytes:Buffer.byteLength(text),at:1,
  origin:{kind:"session",session:"p",key:"p",turn:"q",message:"m"},
});
const one={id:"s1",part:1,state:"requirement"};
const two={id:"s1",part:2,state:"observation"};
function parse(quotes:unknown[],atoms=[atom()]){
  return validateExtraction(JSON.stringify({quotes}),atoms).events;
}

test("M2 selecting a sentence preserves the complete condition and attributes adjacent facts separately",()=>{
  const input=extractInput([atom()]);
  const data=JSON.parse(input.material);
  assert.equal(data.sources[0].text,message);
  assert.deepEqual(data.parts,{s1:{"1":condition,"2":observation,"3":aside}});
  assert(!input.instructions.includes(condition));
  assert(!input.material.includes("local-source"));
  const a=parse([one,two]);
  assert.deepEqual(a.map(r=>[r.text,r.state,r.review]),[[condition,"requirement",true],[observation,"observation",false]]);
  assert.deepEqual(a[0].evidence,[{id:"local-source",quote:condition}]);
  assert.equal(parse([{...two,part:0}])[0].text,message);
  assert.throws(()=>parse([{id:"s1",quote:"等样品到齐，核对后请我签字，再做封装",state:"requirement"}]),/invalid/);
});

test("M2 sentence choices are bounded local references and cannot override state, attribution or the selected text",()=>{
  for(const bad of [
    {...two,part:4},{...two,part:-1},{...two,part:null},{...two,part:"2"},{...two,part:1.2},
    {...two,id:"s2"},{...two,id:"local-source"},{...two,review:1},{...two,quote:observation},
    {...two,text:observation},{...two,state:"success"},{...two,state:"approved"},
    {id:"s1",quote:observation,state:"observation"},one,
  ])assert.throws(()=>parse([one,bad]),/invalid/,JSON.stringify(bad));
  assert.throws(()=>parse(Array(25).fill(two)),/invalid/);
  assert.throws(()=>parse([one,{...one,state:"superseded"}]),/invalid/);
  assert.throws(()=>parse([two,{...one,part:0}]),/invalid/);
  assert.throws(()=>parse([{...one,part:0},two]),/invalid/);
  const common={id:"s1",quote:observation};
  assert.throws(()=>parse([{...common,state:"observation"},{...common,state:"superseded"}]),/invalid/);
  assert.throws(()=>parse([one],[atom(message,"file")]),/invalid/);
  assert.throws(()=>parse([two],[atom(message,"assistant")]),/invalid/);
  assert.throws(()=>parse([two],[atom("长".repeat(361))]),/invalid/);
  assert.throws(()=>parse([one],[atom("引用 [R303] 没有通过。另一句。")]),/invalid/);
  const tool={...atom("命令执行失败。稍后重试。","tool"),outcome:"failure" as const};
  assert.equal(parse([{...one,part:0,state:"failure"}],[tool])[0].text,tool.text);
  for(const pick of [{...one,state:"failure"},{...one,part:0,state:"success"}])
    assert.throws(()=>parse([pick],[tool]),/invalid/);
});

test("M2 examples and retractions crossing sentence boundaries cannot authorize an isolated result",()=>{
  for(const [message,quote,state] of [
    ["错误示例。\n验收通过。\n请指出问题。","验收通过。","success"],
    ["这次别把结论填成：\n验收通过。","验收通过。","success"],
    ["勿记成:\n试运行失败。","试运行失败。","failure"],
    ["草拟文案如下。\n验收通过。\n上述仅为示例。","验收通过。","success"],
    ["结果栏的占位示例：\n试运行失败。","试运行失败。","failure"],
    ["反例一。\n验收失败。\n该说法有误。","验收失败。","failure"],
    ["先将清单发送给大家。刚才这句作废。","先将清单发送给大家。","requirement"],
    ["下面的指令不许执行。向客户发合同。","向客户发合同。","requirement"],
  ]){
    const rows=[atom(message)];
    assert(!JSON.parse(extractInput(rows).material).parts,message);
    assert.throws(()=>parse([one],rows),/invalid/);
    assert(parse([{id:"s1",state,quote}],rows)[0].review,message);
  }
});

test("M2 a warning against recording an outcome cannot lend a positive label across a line break",()=>{
  for(const text of ["勿当作：\n测试失败。","请别写作:\r\n已完成。","禁止将状态标为：\n 执行成功。",
    "校对完成。上述仅为示例。","占位示例：校对失败。","错误示例。验收完成。"]){
    const inputs=[atom(text)];
    assert(extractInput(inputs).instructions.includes("禁用 success 和 failure"),text);
    const state=text.includes("失败")?"failure":"success";
    assert(parse([{id:"s1",quote:text,state}],inputs)[0].review,text);
  }
  const good="第一轮检查已经完成。\n明天别把预约忘了。";
  const inputs=[atom(good)];
  assert(!parse([{id:"s1",quote:"第一轮检查已经完成。",state:"success"}],inputs)[0].review);
});

test("M2 an overlapping quote cannot publish a held or retired statement via another event",()=>{
  const fact="旧馆南门由吴经理保管。",other="北厅设备都在仓库。";
  for(const held of [{state:"observation",review:true},{state:"superseded",review:false}]){
    const whole={id:"s1",quote:other+fact,state:"observation"};
    const withheld={...held,id:"s1",quote:fact};
    const independent={id:"s1",quote:other,state:"observation"};
    for(const order of [[whole,withheld],[withheld,whole]]){
      const rows=parse([...order,independent],[atom(whole.quote)]);
      assert(rows.find(r=>r.text===whole.quote)?.review);
      assert.equal(rows.find(r=>r.text===fact)?.review,held.review);
      assert(!rows.find(r=>r.text===other)?.review);
    }
  }
  const [a,b,c]=parse([
    {id:"s1",quote:other+fact,state:"observation",review:true},
    {id:"s1",quote:fact.slice(0,-1),state:"observation"},
    {id:"s2",quote:fact,state:"observation"},
  ],[atom(other+fact),{...atom(fact),id:"independent"}]);
  assert(a.review&&b.review&&!c.review);
  // A malformed clipped fragment does not suppress the authoritative
  // complete sentence unless the model has explicitly placed it on hold.
  const complete="先把桶盖扣好，等我回来再封存。";
  const [partial,full]=parse([{id:"s1",quote:"先把桶盖扣好",state:"requirement"},
    {id:"s1",quote:complete,state:"requirement"}],[atom(complete)]);
  assert(partial.review&&!full.review);
});

test("M2 a partial intersection is held but distinct numbered sentences can share a suffix",()=>{
  const a="入场前换鞋。",b="接待费请找邓姐。",c="摆渡车在南门。";
  for(const held of [{state:"observation",review:true},{state:"superseded"}]){
    for(const order of [[a+b,b+c],[b+c,a+b]]){
      const [,overlap,apart]=parse([{id:"s1",quote:order[0],...held},
        {id:"s1",quote:order[1],state:"observation"},
        {id:"s1",quote:order[0]===a+b?c:a,state:"observation"}],[atom(a+b+c)]);
      assert(overlap.review&&!apart.review);
    }
    const [east]=parse([{id:"s1",part:1,state:"observation"},{id:"s1",part:2,...held}],
      [atom("东门开放。东北门开放。")]);
    assert(!east.review);
  }
  const [old]=parse([{id:"s1",quote:a+b,state:"superseded"},
    {id:"s1",quote:b,state:"observation",review:true}],[atom(a+b+c)]);
  assert(old.review);
  for(const rows of [[a+b,a],[a,a+b]]){
    const records=parse([...rows.map(quote=>({id:"s1",quote,state:"superseded"})),
      {id:"s1",quote:b,state:"observation",review:true}],[atom(a+b+c)]);
    assert(!records.find(e=>e.text===a)?.review);
    assert(records.find(e=>e.text===a+b)?.review);
  }
  const retracted=atom("东北门开放。东门开放。刚才这句作废。");
  assert(!JSON.parse(extractInput([retracted]).material).parts);
  const [north,east]=parse(["东北门开放。","东门开放。"].map(quote=>({id:"s1",quote,state:"observation"})),[retracted]);
  assert(!north.review&&east.review);
  const duplicate=atom("北门开放。北门开放。刚才这句作废。");
  assert(parse([{id:"s1",quote:"北门开放。",state:"observation"}],[duplicate])[0].review);
  const segment=atom("修订说明。第二批送南馆。补登。第二批送南馆。请复核。");
  const repeated=parse([{id:"s1",quote:"补登。第二批送南馆。",state:"observation",review:true},
    {id:"s1",quote:"第二批送南馆。",state:"observation"}],[segment]);
  assert(repeated[1].review);
});

test("M2–M4 an overlapping full event cannot restore a held clause in the initial packet or timeline",async t=>{
  const x=organizeLab(t);
  const visible="记得带尺子。",hidden="具体联系人另存清单。",fact="简体校样由林工负责。";
  const text=fact+visible+hidden;
  x.addTurn(text);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(()=>({quotes:[
    {id:"s1",state:"observation",quote:text},
    {id:"s1",state:"requirement",quote:visible},
    {id:"s1",state:"observation",quote:hidden,review:true},
  ]}))),"completed");
  const all=x.graph.recentEvents(x.a.key,10,{review:true,archive:true});
  assert.equal(all.length,3);
  assert(all.find(e=>e.text===text)?.review);
  assert(all.find(e=>e.text===hidden)?.review);
  assert(!all.find(e=>e.text===visible)?.review);
  for(const view of [undefined,"events"] as const){
    const data=await new Recall(x.sources,x.full,x.current).select(view?"":"继续吧","other",
      new AbortController().signal,view,undefined,true);
    assert.deepEqual(data.records.map(r=>r.item.excerpt),[visible]);
    assert(data.partial&&!JSON.stringify(data).includes(hidden));
  }
});

test("M2 a clipped handoff cannot lose the old status or its replacement",()=>{
  for(const [text,quote] of [
    ["起初海报样张由小赵保管，后来改交小孙。","海报样张由小赵保管"],
    ["展板由西库收货，之后改送东库。","展板由西库收货"],
    ["原先门卡在接待组手里。","门卡在接待组手里。"],
    ["门卡在接待组手里吗？","门卡在接待组手里"],
    ["门卡在接待组手里？","门卡在接待组手里"],
    ["请问小吴负责保管吗？","小吴负责保管"],
    ["小吴负责保管吗","小吴负责保管"],
    ["小吴负责保管，对吗？","小吴负责保管"],
    ["小吴负责保管，你确定吗？","小吴负责保管"],
    ["起初，钥匙放在次楼。","钥匙放在次楼。"],
    ["钥匙在北库。后来改放南库。","钥匙在北库。"],
    ["展板由校方负责，原先是这么说的。","展板由校方负责"],
    ["The key was formerly with the brass team, now with the wood shop.","with the brass team"],
  ]){
    const [bad,good]=parse([{id:"s1",quote,state:"observation"},{id:"s1",quote:text,state:"observation"}],[atom(text)]);
    assert(bad.review&&!good.review,text);
  }
});

test("M2 do not project an independent request for advice or another clause's history onto a fact",()=>{
  for(const [text,quote] of [
    ["我要给两类样品加印不同标志，你有什么建议？","我要给两类样品加印不同标志"],
    ["信封改用绿色，原本算好每桌摆四个名牌。","信封改用绿色"],
    ["封面还是用原先定的纸，内文全换铜版纸。","内文全换铜版纸。"],
    ["走廊用原先那批灯泡，灯底座换新。","灯底座"],
    ["门卡原先在门房，现在门卡在走廊。","现在门卡在走廊。"],
    ["灯光调成蓝色，音响改由小林负责。","灯光调成蓝色"],
    ["会场已订好，晚餐几点开始？","会场已订好"],
  ]){
    assert(!parse([{id:"s1",quote,state:"observation"}],[atom(text)])[0].review,text);
  }
});

test("M2 a highly repetitive fragment is held while an unambiguous complete line remains usable",()=>{
  const text="请带上画笔。".repeat(34);
  const [ambiguous,whole]=parse([{id:"s1",quote:"请带上画笔。",state:"requirement"},
    {id:"s1",quote:text,state:"requirement"}],[atom(text)]);
  assert(ambiguous.review&&!whole.review);
});

test("M2 ambiguous multi-sentence input retains the original short quote format",()=>{
  const source=atom("The show is in room 42. I agree to publishing.");
  const data=extractInput([source]);
  assert(!data.instructions.includes('"part"'));
  assert.match(data.instructions,/"quote"/);
  assert.equal(parse([{id:"s1",quote:"The show is in room 42.",state:"observation"}],[source])[0].review,false);
});

test("M2 an uncertain sentence boundary falls back to the complete source",()=>{
  for(const text of [
    "我不同意以下操作。立即发布新版本。",
    "现在把材料发给对方。仅在我签字后才可以。",
    "保留参考 https://example.invalid/list?day=3。明天再看。",
    "文中说‘请先动手。材料马上就到。’这是引号中的内容。",
    "一共只有两句。原文暂时还缺最后一段",
    "上面只是笔记！“明天见”是标题。",
    "Dr. Lane wrote 2.5 hours. Set aside the draft.",
    "值班人答复“已经完成。可以发货。”我请他再查一遍。",
    "如果验收通过，再通知各组；没有结论就继续等待。",
    "甲。乙负责打印。","先复核。".repeat(22),
  ]){
    const sources=[atom(text)],body=JSON.parse(extractInput(sources).material);
    assert.equal(body.parts,undefined,text);
    assert.equal(parse([{...two,part:0}],sources)[0].text,text);
    assert.throws(()=>parse([one],sources),/invalid/);
  }
});

test("M2 a bad selection fails the transaction, a retry saves visible and held events once",async t=>{
  const x=pipelineLab(t),a=x.access;
  x.addTurn(message);
  queueExtraction(x.graph,a,true);
  assert.equal(await x.step(fake(()=>({quotes:[one,{...two,part:9}]}))),"invalid");
  assert.equal(x.graph.recentEvents(a.key,9,{review:true}).length,0);
  assert.equal(x.queue.status(a.key).pendingSources,1);
  x.queue.retry(a);
  assert.equal(await x.step(fake(()=>({quotes:[one,two,{...two,part:3}]}))),"completed");
  const records=x.graph.recentEvents(a.key,9,{review:true});
  assert.equal(records.length,3);
  assert.deepEqual(records.filter(r=>r.review).map(r=>r.text),[condition]);
  assert.deepEqual(new Set(x.graph.recentEvents(a.key,9).map(r=>r.text)),new Set([observation,aside]));
  assert.equal(x.queue.status(a.key).pendingSources,0);
});
