import { test } from "node:test";
import assert from "node:assert/strict";
import type { Atom, Event } from "../src/main/custom/memory/v2/contracts";
import { extractInput, validateExtraction } from "../src/main/custom/memory/v2/extract";
import { validateRevision } from "../src/main/custom/memory/v2/organize";

type State=Event["state"];
function source(text:string,role:Atom["role"]="user",outcome?:Atom["outcome"]):Atom{
  return {id:role,text,role,outcome,digest:"digest",at:1,bytes:Buffer.byteLength(text),
    origin:{kind:"session",session:"test",key:"chat",message:role,turn:"turn"}};
}
function extract(sources:Atom[],text:string,state:State){
  const evidence=sources.map((r,i)=>({id:"s"+(i+1),quote:r.text}));
  return validateExtraction(JSON.stringify({events:[{text,state,evidence}]}),sources).events[0];
}
function page(rows:[string,State][],text:string,state:State,title="测试记录",roles?:string[]){
  const events=new Map<string,Event>();
  rows.forEach(([text,state],i)=>events.set("e"+i,{id:"event"+i,text,state,at:i+1,review:false,sources:["s"+i]}));
  const ids=[...events.values()].map(e=>e.id);
  const item={op:"write",events:[...events.keys()],text,state,title,kind:"topic"};
  const [change]=validateRevision(JSON.stringify({base:1,changes:[item]}),{
    base:1,events,pending:new Set(ids),pages:new Map(),invalidated:0,
    roles:new Map([...events.values()].map((e,i)=>[e.id,[roles?.[i]??(e.state==="unverified"?"assistant":"user")]])),
  }).changes;
  assert(change.op==="write");
  assert.deepEqual(change.events,ids);
  return change;
}

test("M2 a file author's account does not identify the user",()=>{
  const note=source("我和馆长共同确认了印刷样稿。","file"),other=source("我周三不在办公室。");
  for(const factual of ["用户和馆长共同确认了印刷样稿。","您和馆长共同确认了印刷样稿。"]){
    for(const atoms of [[note],[note,other],[other,note]])assert(extract(atoms,factual,"observation").review);
  }
  assert(!extract([note],note.text,"observation").review);
  assert(!extract([source(note.text)],"用户和馆长共同确认了印刷样稿。","observation").review);
  assert(extract([source("I confirmed the plan.","file")],"The user confirmed the plan.","observation").review);
  const pair=[source("小组的安排呢？"),source("我确认过安排。","assistant")];
  assert(extract(pair,"用户确认过安排。","proposal").review);
  assert(!extract(pair,"用户询问小组的安排，助手作答。","proposal").review);
});

test("M3 file, assistant, or mixed evidence cannot assign its statements to the user",()=>{
  const note="这是我和馆长共同确认的日程。",change="用户和馆长共同确认了日程。";
  for(const role of ["file","assistant"]){
    const info:[string,State]=[note,"observation"];
    assert(page([info],change,"observation","安排",[role]).review);
    assert(page([info],note,"observation","用户确认记录",[role]).review);
    assert(page([info,["用户手册已装订。","observation"]],change,"observation","日程",[role,"user"]).review);
  }
  assert(page([["We chose the morning.","observation"]],"You chose the morning.","observation","Schedule",["file"]).review);
  assert(!page([[note,"observation"]],note,"observation","日程",["file"]).review);
  assert(!page([[note,"observation"]],change,"observation","日程",["user"]).review);
});

test("M2 a fact or result stated only by the assistant cannot borrow an unrelated user statement",()=>{
  for(const [user,reply,state] of [
    ["甲组已通过。","乙组已通过。","success"],
    ["甲组测试失败。","乙组测试失败。","failure"],
    ["甲组负责装车。","乙组已经离场。","observation"],
  ] as const){
    const inputs=[source(user),source(reply,"assistant")];
    for(const atoms of [inputs,[...inputs].reverse()]){
      const held=extract(atoms,reply,state);
      assert(held.review,state);
      assert.equal(held.evidence.length,2);
      assert(!extract(atoms,user,state).review);
      assert(!extract(atoms,reply,"unverified").review);
    }
    assert(!extract([source(reply),source(reply,"assistant")],reply,state).review);
  }
});

test("M2 a different line's positive outcome cannot promote a request to success",()=>{
  const passed="甲组已通过。",next="乙组请执行。";
  const [bad,good]=validateExtraction(JSON.stringify({events:[next,passed].map(text=>({
    text,state:"success",evidence:[{id:"s1",quote:passed+"\n"+next}],
  }))}),[source(passed+"\n"+next)]).events;
  assert(bad.review);
  assert(!good.review);
});

test("M2 a literal but negated or conditional result needs review, observations retain the original",()=>{
  for(const [quote,state] of [
    ["验收不通过。","success"],["校验不成功。","success"],["方案不生效。","success"],
    ["甲组成功而乙组不成功。","success"],
    ["请完成导入。","success"],["若测试成功就发货。","success"],["通过后再发货。","success"],
    ["测试从未失败。","failure"],["不得失败。","failure"],["若测试失败就暂停。","failure"],
  ] as const){
    const run=(state:State)=>validateExtraction(JSON.stringify({quotes:[{id:"s1",quote,state}]}),[source(quote)]).events[0];
    assert(run(state).review,quote);
    assert(!run("observation").review,quote);
    assert.equal(run("observation").text,quote);
  }
});

test("M2 an ambiguous result does not invite the extractor to assert an outcome",()=>{
  for(const text of [
    "验收不通过。","从未失败。","请完成导入。","核对通过后再打印。","资料通过邮件发送。",
    "The import has not failed.","No failure occurred.","Do not mark it as failed.",
  ])assert(extractInput([source(text)]).instructions.includes("禁用 success 和 failure"),text);
  for(const text of ["验收不通过。","资料通过邮件发送。","资料通过专线传递给客户。"]){
    assert(extract([source(text)],text,"success").review,text);
    assert(!extract([source(text)],text,"observation").review,text);
  }
  for(const text of ["The import has not failed.","No failure occurred.","Do not mark it as failed."])
    assert(extract([source(text)],text,"failure").review,text);
  for(const [text,state] of [["已通过验收。","success"],["申请通过了。","success"],
    ["The test failed.","failure"],["The audit passed.","success"]] as const){
    assert(extractInput([source(text)]).instructions.includes(state+" 仅可考虑 s1"),text);
    assert(!extract([source(text)],text,state).review,text);
  }
});

test("M2+M3 instructions against recording results cannot establish an outcome",()=>{
  for(const [line,state] of [
    ["主屏只看了字形，别算作已通过审核。","success"],
    ["勿当成已完成。","success"],
    ["不要把询价单写成已执行。","success"],
    ["本轮请别记成成功。","success"],
    ["暂时别标为失败。","failure"],
    ["严禁记作失败。","failure"],
    ["请勿将这次中断视为失败。","failure"],
  ] as const){
    const input=source(line);
    assert(extractInput([input]).instructions.includes("禁用 success 和 failure"),line);
    assert(extract([input],line,state).review,line);
    assert(page([[line,state]],line,state).review,line);
    assert.equal(extract([input],line,"requirement").text,line);
  }
  for(const [line,state] of [
    ["甲乙两组分别通过复测。","success"],["特别检查已经完成。","success"],
    ["个别场次校验失败。","failure"],["别名映射已完成。","success"],
    ["验证成功，别覆盖原文件。","success"],["解析失败，请勿关闭。","failure"],
  ] as const){
    assert(!extract([source(line)],line,state).review,line);
    assert(!page([[line,state]],line,state).review,line);
  }
});

test("M2 explicitly reported outcomes and fixed tool receipts remain eligible",()=>{
  for(const [state,word] of [["success","成功"],["failure","失败"]] as const){
    const receipt="本机文件写入执行"+word+"，仅表示该次工具状态。";
    assert(!extract([source(receipt,"tool",state)],receipt,state).review);
    const actual="乙组复核"+word+"。";
    assert(!extract([source(actual)],actual,state).review);
  }
  for(const text of ["补交的附录验收通过。","已完成导入，请继续校验。","项目申请已通过。",
    "若干样品均已通过。","只有一组通过。","样例成功就绪。"])
    assert(!extract([source(text)],text,"success").review,text);
  assert(!extract([source("申请失败。")],"申请失败。","failure").review);
});

test("M3 a copied event must have its own matching result, even if another event has that state",()=>{
  const passed="甲组测试已成功。";
  for(const [line,state] of [["给乙组做测试。","requirement"],["乙组进入送检。","observation"],
    ["乙组也已通过。","observation"],["乙组也已通过。","unverified"]] as const){
    const evidence:[string,State][]=[[passed,"success"],[line,state]];
    assert(page(evidence,line,"success").review,line);
    assert(!page(evidence,passed,"success").review,line);
  }
  const failure="甲组检验失败。",other="乙组检测失败。";
  const evidence:[string,State][]=[[failure,"failure"],[other,"observation"]];
  assert(page(evidence,other,"failure").review);
  assert(!page(evidence,failure,"failure").review);
});

test("M3 a verbatim result cannot use the other event's identifier in its title",()=>{
  const text="QT-456 验收通过。";
  const rows:[string,State][]=[[text,"success"],["QT-465 送检。","observation"]];
  assert(page(rows,text,"success","QT-465 验收结果").review);
  assert(!page(rows,text,"success","QT-456 验收结果").review);
});
