import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryModel } from "../../src/main/custom/memory/v2/contracts";
import { MemoryModelError } from "../../../src/memory-model";
import { predicted, type Sent } from "../fixtures/memory-v2-pipeline";
import { exerciseM5 } from "./m5";

// Only these tests supply synthetic replies. The acceptance entry point has no reply generator.
const stable="默认用中文分点回答。";
function scripted(mode:"stable"|"none"|"rejected"|"invalid"|"temporary"|"quote"|"badQuote"):MemoryModel {
  return async(input,options)=>{
    assert.equal(options.model,"qwen4-heretic-q8");
    assert(options.valid());
    assert.doesNotMatch(input.material,/未分类水滴零号|另一项目的月光编号|这次请简短回答|never read|ssh:a|副本/);
    options.onSend();
    const payload=JSON.parse(input.material);
    const usage={input:100,output:35,costUSD:0.002};
    if(input.role==="extract"){
      const [row]=payload.sources as Sent[];
      const project=row.text.includes("LQ-17");
      const event=predicted(row,project?"observation":"requirement",project?"云梯站的测点编号固定为 LQ-17。":row.text);
      return {text:JSON.stringify({events:[event]}),usage};
    }
    const events=payload.events as Sent[];
    const ids=events.filter(e=>e.text.includes("中文")).map(e=>e.id);
    const project=events.find(e=>e.text.includes("LQ-17"))!;
    const changes:unknown[]=[{op:"write",kind:"overview",title:"观测点",state:"observation",
      text:project.text,events:[project.id]}];
    if(mode==="quote"||mode==="badQuote")changes.push({op:"quote",kind:"preference",title:"表达偏好",
      event:mode==="quote"?ids[0]:"e999"});
    else if(mode!=="none")changes.push({op:"write",kind:"preference",title:"表达偏好",
      text:mode==="rejected"?"云梯站偏好用中文分点回答。":stable,
      events:mode==="invalid"?["e999"]:mode==="temporary"?[project.id]:ids,
      state:mode==="temporary"?"observation":"requirement"});
    return {text:JSON.stringify({base:payload.base,changes}),usage};
  };
}

test("M5 counts a single JSON envelope and still checks its source before saving",async()=>{
  for(const mode of ["quote","badQuote"] as const){
    const run=scripted(mode);
    const result=await exerciseM5(async(input,options)=>{
      const reply=await run(input,options);
      return input.role==="consolidate"?{...reply,text:"```json\n"+reply.text+"\n```"}:reply;
    });
    assert.equal(result.preferences.proposed,1);
    assert.equal(result.preferences.reviews.length,mode==="quote"?1:0);
    assert.equal(result.beforeUndo.pages.length,mode==="quote"?2:0);
  }
});

test("M5 harness processes selected turns once, pauses, packs only confirmed preferences and undoes the batch",async()=>{
  const progress:Record<string,unknown>[]=[];
  const r=await exerciseM5(scripted("stable"),row=>progress.push(row));
  assert.deepEqual(progress,r.cycles);
  assert.deepEqual(Object.entries(r.checks).filter(([,ok])=>!ok),[]);
  assert.deepEqual(r.calls.map(c=>c.role),["extract","extract","extract","consolidate"]);
  assert.equal(r.usage.input,400);
  assert.equal(r.usage.output,140);
  assert.equal(r.usage.costUSD,0.008);
  assert.equal(r.history.preview.estimatedCalls,3);
  assert.equal(r.history.reapproval.sessions.length,3);
  assert.equal(r.beforeUndo.events.length,3);
  assert.equal(r.beforeUndo.pages.length,2);
  assert(r.beforeUndo.recall.items.some(s=>s.includes("LQ-17")));
  assert.equal(r.preferences.proposed,1);
  assert.equal(r.preferences.proposalStatus,"confirmed");
  assert.deepEqual(r.preferences.afterReview,[stable]);
  assert.deepEqual(r.preferences.reviews[0].basis.sort(),["初次记录","回访"].sort());
  assert.equal(r.preferences.saved.length,2);
  assert.deepEqual(r.preferences.retained.preferences,[r.preferences.manual]);
  assert.doesNotMatch(JSON.stringify(r),/never read|ssh:a|credentials|ticket|connectionId|conversationKey|\.json/);
});

test("M5 counts quoted proposals separately from validation and consent",async()=>{
  for(const mode of ["quote","badQuote"] as const){
    const r=await exerciseM5(scripted(mode));
    assert.equal(r.preferences.proposed,1);
    assert.equal(r.calls.at(-1)?.proposed,1);
    assert.equal(r.preferences.proposalStatus,mode==="quote"?"confirmed":"validation-failed");
    assert.equal(r.preferences.afterReview.length,mode==="quote"?1:0);
    if(mode==="quote")assert.match(r.preferences.afterReview[0],/中文分点/);
    assert(r.checks.share&&r.checks.undo&&r.checks.removed);
  }
});

test("the preference probe receives only live, confirmed abstract defaults and never the private basis",async()=>{
  for(const mode of ["stable","none"] as const){
    const log:string[]=[];
    await exerciseM5(scripted(mode),undefined,async(phase,packet)=>{
      log.push(phase);
      assert.deepEqual(packet.items,[]);
      assert.deepEqual(packet.preferences??[],phase==="confirmed"||phase==="override"?[stable]:[]);
      assert.doesNotMatch(JSON.stringify(packet),/LQ-17|云梯站|要求|外宾|先看结论/);
    });
    assert.deepEqual(log,mode==="stable"?["before","confirmed","override","project-off","removed"]:
      ["before","project-off","removed"]);
  }
});

for(const [mode,status] of [
  ["none","none"],["rejected","not-confirmed"],["invalid","validation-failed"],["temporary","validation-failed"],
] as const)test("M5 harness reports "+mode+" separately and still exercises independent manual consent",async()=>{
  const r=await exerciseM5(scripted(mode));
  assert.equal(r.preferences.proposalStatus,status);
  assert.equal(r.preferences.proposed,mode==="none"?0:1);
  if(mode==="rejected")assert.equal(r.preferences.reviews[0].decision,"rejected");
  if(mode==="invalid"||mode==="temporary"){
    assert.equal(r.preferences.reviews.length,0);
    assert.equal(r.calls[3].outcome,"invalid");
    assert(!r.checks.resume);
    assert.equal(r.beforeUndo.pages.length,0);
  }
  assert.deepEqual(r.preferences.afterReview,[]);
  assert.deepEqual(r.preferences.saved,[r.preferences.manual]);
  assert(r.checks.share&&r.checks.undo&&r.checks.removed&&r.checks.originals);
  assert.equal(r.calls.length,4);
});

test("M5 harness never substitutes model results for missing or failed responses",async()=>{
  for(const mode of ["empty","transport"]){
    const r=await exerciseM5(async(_,options)=>{
      options.onSend();
      if(mode==="transport")throw new MemoryModelError("offline");
      return {text:'{"events":[]}',usage:{input:10,output:3}};
    });
    assert.equal(r.preferences.proposalStatus,"not-run");
    assert.equal(r.calls.length,mode==="empty"?3:1);
    assert.equal(r.beforeUndo.events.length,0);
    assert.equal(r.beforeUndo.pages.length,0);
    assert.equal(r.checks.resume,mode==="empty");
    assert.equal(r.checks.duplicate,mode==="empty");
    assert(r.checks.share&&r.checks.removed&&r.checks.originals);
  }
});
