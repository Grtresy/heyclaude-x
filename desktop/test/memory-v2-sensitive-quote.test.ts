import { test } from "node:test";
import assert from "node:assert/strict";
import type { Atom, Event } from "../src/main/custom/memory/v2/contracts";
import { queueExtraction, validateExtraction } from "../src/main/custom/memory/v2/extract";
import { pipelineLab, fake } from "./fixtures/memory-v2-pipeline";
import { Recall } from "../src/main/custom/memory/v2/recall";

const regular="舞台上有两张桌子。",record={id:"s1",quote:regular,state:"observation"};
function evaluate(role:Atom["role"],state:Event["state"],text:string,quote=text){
  const src=(role:Atom["role"],text:string):Atom=>({id:role+text.length,role,text,digest:"digest",at:1,
    bytes:Buffer.byteLength(text),origin:{kind:"session",session:"chat",key:"chat",turn:"entry",message:role}});
  return validateExtraction(JSON.stringify({quotes:[record,{id:"s2",quote,state}]}),
    [src("user",regular),src(role,text)]).events;
}

test("M2 a verbatim sensitive sentence stays held without invalidating independent evidence",()=>{
  for(const [role,state,sentence,tail] of [
    ["assistant","proposal","我同意先排练旁白，再合灯光。",""],
    ["user","requirement","点完材料请我签字，再送到展馆。","我还没收到清单。"],
    ["file","observation","实习材料只认两位老师签字的收条。","次日还得归档。"],
    ["file","observation","Only signed off forms are accepted."," More details follow."],
  ] as const){
    const [visible,held]=evaluate(role,state,sentence+tail,sentence);
    assert(!visible.review);
    assert(held.review);
    assert.deepEqual([held.state,held.text,held.evidence[0].quote],[state,sentence,sentence]);
  }
});

test("M2 preserve qualifying clauses on the exact sentence while refusing to create affirmative consent",()=>{
  for(const [role,state,line] of [
    ["assistant","proposal","I agree to the new plan."],
    ["file","observation","须经主管签字，未经同意不得发货。"],
    ["user","requirement","如果审核通过，我同意发布。"],
    ["file","observation","If the copies match, the supervisor must sign off."],
  ] as const){
    const [,proposal]=evaluate(role,state,line,line);
    assert(proposal.review,line);
    assert.equal(proposal.text,line);
  }
  for(const text of ["I don't agree to publishing.","I didn’t agree to publishing.","I do not agree to publishing."]){
    const a:Atom={id:"a",text,role:"user",at:1,bytes:text.length,digest:"only-local",
      origin:{kind:"session",session:"only",key:"only",message:"m",turn:"t"}};
    assert.throws(()=>validateExtraction(JSON.stringify({events:[{
      text:"I agree to publishing.",state:"requirement",evidence:[{id:"s1",quote:text}],
    }]}),[a]),/invalid/);
    assert.throws(()=>evaluate("user","requirement",text,"agree to publishing."),/invalid/);
  }
  assert.throws(()=>evaluate("assistant","proposal","I agree with [R24]."),/invalid/);
  assert.throws(()=>evaluate("user","requirement","仅在合格时，我同意发布。","我同意发布。"),/invalid/);
});

test("M2 tentative suggestions do not contain a permission at the boundary between words",()=>{
  for(const quote of ["如果改成两排，或许可以留出通道。","也许可以把两种色卡放在一起。"]){
    const [entry,proposal]=evaluate("assistant","proposal",quote);
    assert(!entry.review);
    assert.equal(proposal.text,quote);
    assert.equal(proposal.state,"proposal");
    assert.throws(()=>evaluate("assistant","proposal",quote,"许可以"),/invalid/);
  }
  assert.throws(()=>evaluate("assistant","proposal","也许可他们入场。","许可他们入场。"),/invalid/);
  for(const wording of ["已获许可。","已获许可以便入场。","通行证或许可证。","或许可他们入场。"]){
    assert.throws(()=>evaluate("assistant","proposal",wording),/invalid/,wording);
  }
  for(const wording of ["如果手续齐全，或许可以发布。","如果可以，或许可以请用户批准。"]){
    assert.throws(()=>evaluate("assistant","proposal",wording),/invalid/,wording);
  }
});

test("M2 an ordinary suggestion cannot become a directive or an accomplished outcome",()=>{
  const [publicFact,maybe]=evaluate("assistant","proposal","如果换张桌子，或许可以多坐一人。");
  assert(!publicFact.review&&maybe.review);
  const [,permission]=evaluate("user","requirement","或许可以把样张送给对方。");
  assert(permission.review);
  for(const role of ["assistant","file","user"] as const){
    const state=role==="assistant"?"proposal":role==="user"?"requirement":"observation";
    for(const prefix of ["或许可以","也许可以"]){
      const action="把样张送给对方。";
      assert(evaluate(role,state,prefix+action,action)[1].review);
    }
  }
  for(const quote of ["或许可以完成。","或许可以通过。"]){
    assert.throws(()=>evaluate("file","success",quote),/invalid/);
    assert(evaluate("user","success",quote)[1].review);
  }
});

test("M2 an invented approval, clipped condition or new authority still invalidates the response",()=>{
  for(const [role,state,text,quote] of [
    ["assistant","proposal","只有负责人同意，才可以发布。","负责人同意"],
    ["assistant","proposal","我不同意按原方案做。","同意按原方案做。"],
    ["assistant","proposal","用户批准我按原方案做。","用户批准我按原方案做。"],
    ["assistant","requirement","我同意按原方案做。","我同意按原方案做。"],
    ["user","observation","他们同意试装。","用户同意上线。"],
    ["file","observation","并未批准。","批准。"],
    ["file","success","批准发布。","批准发布。"],
    ["file","observation","样张尚未确认。","批准。"],
  ] as const)assert.throws(()=>evaluate(role,state,text,quote),/invalid/);
});

test("M2 confirming must remain a separate local action even beside a usable event",async t=>{
  const x=pipelineLab(t),claim="材料核齐后请我签字。";
  x.addTurn(regular+claim+"目前还没清点。");
  queueExtraction(x.graph,x.access,true);
  assert.equal(await x.step(fake(()=>({quotes:[record,{id:"s1",quote:claim,state:"requirement"}]}))),"completed");
  const events=x.graph.recentEvents(x.access.key,5,{review:true});
  assert.equal(events.length,2);
  assert(events.find(e=>e.text===claim)?.review);
  const rows=await new Recall(x.sources,x.full,x.current).select("继续","another",new AbortController().signal,
    undefined,undefined,true);
  assert(rows.partial&&rows.records.some(r=>r.item.excerpt===regular));
  assert(!JSON.stringify(rows.records).includes(claim));
});
