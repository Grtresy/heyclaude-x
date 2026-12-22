import {openIndexedProject} from "./fixtures/indexed-project";
/** Compiled Electron, actual preload, worker, two WebSockets, SDK, private HOME and a scripted loopback provider. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {draftScope} from "../src/shared/types";
import type { MemoryView } from "../src/shared/memory-v2";
import { route } from "./fixtures/memory-v2";
import { desktopLab } from "./fixtures/desktop-lab";
import { startE2EStack } from "./fixtures/e2e-stack";

const stack=await startE2EStack();
const lab=await desktopLab(stack);
const id=(key:string)=>lab.page.getByTestId(key);
let project="";
const get=()=>lab.page.evaluate(()=>window.heyclaude.getView());
const memory=()=>lab.page.evaluate(p=>window.heyclaude.memoryV2("local",p),project);
const wait=async(check:(v:MemoryView)=>boolean)=>{
  let last:MemoryView|undefined;
  for(let i=0;i<240;i++){
    try {last=await memory();if(check(last))return last;}catch{ /* a new event may have replaced the view */ }
    await lab.page.waitForTimeout(100);
  }
  throw new Error("Memory view did not reach the expected state "+JSON.stringify({status:last?.status,kinds:last?.rows.map(r=>r.kind)}));
};
const setup=async(keepSettings=false)=>{
  await lab.launch(keepSettings);lab.page.setDefaultTimeout(10_000);
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  },lab.code);
};
const grant=async()=>{
  await lab.page.getByTestId("settings-tab").click();
  await id("access-full").click();
  await lab.page.locator('[data-testid="access-full"][aria-pressed="true"]').waitFor();
};
const openMemory=async()=>{
  await id("project-chip").click();
  await id("settings-tab").click();
  await id("longterm-panel").waitFor();
};
const type=async(text:string)=>{
  await id("composer-input").fill(text);
  await id("composer-input").press("Enter");
};
const fresh=async(text:string)=>{
  const before=(await get()).meta?.id;
  await lab.page.evaluate(async({project,text})=>{
    const api=window.heyclaude;
    await api.startChat(await api.prepareChat("local",project,undefined,true),crypto.randomUUID(),{text,mode:"ask",effort:null,model:""});
  },{project,text});
  for(let i=0;i<360;i++){
    const view=await get();
    const user=view.items.findLast(item=>item.kind==="user");
    if(view.status==="ready"&&view.meta?.id!==before&&user?.text===text&&view.items.some(i=>i.kind==="turn")){
      assert.equal(view.meta?.projectId,project);
      assert.equal(user.memoryReceipt?.phase,"received",user.memoryReceipt?.reason??"no receipt");
      const answer=view.items.findLast(i=>i.kind==="assistant")?.text??"";
      assert(!answer.includes(route.marker));
      return {id:view.meta!.id,answer,receipt:user.memoryReceipt!};
    }
    await lab.page.waitForTimeout(80);
  }
  throw new Error("Isolated Chat failed to finish");
};
try{
  const file=path.join(lab.code,"纪要.txt");
  writeFileSync(file,route.note.text);
  await setup();
  await id("projects").click();await openIndexedProject(lab.page,route.name);
  await lab.page.locator(".library-status").getByText("1 份完整",{exact:false}).waitFor();
  const [p]=await lab.page.evaluate(()=>window.heyclaude.projects());
  assert(p&&!p.semantic&&!p.rerank&&p.access==="local");
  project=p.id;
  await id("longterm-tab").click();await id("lt-access").waitFor();
  assert(!(await memory()).active);
  await id("lt-access").click();await grant();
  await id("close-projects").click();
  const old=await fresh("较早的安排是先去丙城，留出一天。");
  assert(!old.receipt.memoryV2);
  const costs=lab.page.getByTestId("session-cost").getByRole("button");
  await costs.click();await id("session-cache-rate").waitFor();await costs.click();
  await openMemory();
  for(const key of ["read","contribute","share"])await id("lt-"+key).check();
  await id("lt-model").fill("claude-sonnet-4-6");
  await id("lt-quota").fill("20");
  await id("lt-save").click();await id("lt-settings").waitFor();
  assert.equal((await memory()).rows.length,0);
  await id("lt-settings").click();await id("lt-cache").waitFor();
  await id("lt-preferences").click();
  await id("lt-preference-text").fill("默认用简体中文回答。");
  await id("lt-consent").check();await id("lt-promote").click();await id("lt-preference").waitFor();
  await id("lt-history").click();await id("lt-preview").click();
  await id("lt-history-session").waitFor();
  assert.equal(await id("lt-history-session").count(),1);
  await id("lt-history-session").check();await id("lt-import").click();await id("lt-batch").waitFor();
  assert((await memory()).batches[0].total>0);
  await id("lt-undo-batch").click();await wait(v=>!v.batches.length);
  assert.equal((await memory()).status.calls,0);
  console.log("PASS independent V2 consent, global statement, opt-in historical preview, selective enrollment and withdrawal");
  await id("open-project").click();
  await id("project-library").waitFor({state:"detached"});
  await lab.page.locator(".welcome").getByTestId("composer-input").waitFor();
  assert(!(await get()).meta);
  await type("请记住：路线出发前先看天气。");
  await wait(v=>v.rows.some(r=>r.kind==="declaration"));
  assert(!(await get()).meta,"local command must not open an SDK session");
  await fresh(route.revision.text);await wait(v=>v.rows.some(r=>r.kind==="recent"&&r.text===route.revision.text));
  const recent=await fresh("继续吧");
  assert.match(recent.answer,/recent · 甲先放一放/);
  assert.match(recent.answer,/简体中文/);assert(!recent.answer.includes("留出一天"));
  assert.equal((await wait(v=>v.rows.some(r=>r.kind==="recent"))).status.calls,0);
  await id("memory-v2-count").last().waitFor();
  await lab.page.locator('[data-testid="citation"][title="长期记忆 · 用户声明"]').first().click();
  await id("memory-originals").locator("pre").filter({hasText:"路线出发前先看天气"}).first().waitFor();
  await lab.page.getByLabel("关闭依据").click();
  console.log("PASS empty Chat, local-only declaration, immediate recent work and verified citation");
  await openMemory();await id("lt-settings").click();
  await id("lt-background").check();await id("lt-save").click();
  await wait(v=>v.policy.background);await id("longterm-tab").click();await id("lt-run").click();
  const settled=await wait(v=>v.rows.some(r=>r.kind==="overview"&&r.text===route.revision.text)&&
    v.rows.some(r=>r.kind==="topic")&&v.status.pending===0&&!!v.status.lastSuccess);
  assert(settled.status.calls>=3&&settled.status.input>0&&settled.status.output>0);
  await id("lt-row").first().waitFor();
  await id("lt-query").fill("天气");await id("lt-query").press("Enter");
  await id("lt-clear-search").waitFor();
  assert((await id("lt-row").count())>0);
  assert((await id("lt-row").allTextContents()).every(s=>s.includes("天气")));
  await id("lt-clear-search").click();
  await id("lt-row").filter({hasText:"甲先放一放"}).first().waitFor();
  assert.equal((await memory()).status.calls,settled.status.calls);
  await lab.shot("v2-records");
  await lab.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(800,640));
  await lab.page.waitForTimeout(200);
  assert(await id("longterm-panel").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await lab.shot("v2-narrow");
  await lab.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1180,810));
  await id("close-projects").click();
  await type("暂停后台整理");
  await wait(v=>v.policy.paused);
  const organized=await fresh("继续吧");
  assert.match(organized.answer,/overview · 甲先放一放/);assert(organized.answer.includes(route.note.text));
  const trace=await fresh("查阅近期依据");
  const lookupFrames=await lab.page.evaluate(([session,turn])=>window.heyclaude.memoryReplay(session,turn),[trace.id,trace.receipt.id]);
  assert.equal(lookupFrames.filter(f=>f.kind==="ack"&&f.body.stage==="lookup"&&f.body.matched===true).length,2);
  assert.equal(trace.receipt.calls,2);assert(trace.receipt.refs.some(r=>r.memoryV2?.kind==="source"));
  assert.match(trace.answer,/source · /);
  console.log("PASS SDK extraction and consolidation, dynamic page, metering, pause, recent events and original read");
  const before=(await get()).items.filter(i=>i.kind==="user").length;
  // Both overview rows use the same generated title. A literal must not silently select either.
  assert.equal(settled.rows.filter(r=>r.title==="最近的路线决定").length,2);
  await type("更正：最近的路线决定 为通过的只有第一个样例。");
  await id("longterm-panel").waitFor();
  assert.equal((await memory()).status.corrections,0);
  await id("close-projects").click();
  assert.equal(await id("composer-input").inputValue(),"更正：最近的路线决定 为通过的只有第一个样例。");
  const source=trace.receipt.refs.find(r=>r.memoryV2?.kind==="source")!;
  await type("查看 ["+source.ref+"] 的依据");
  await id("memory-original").first().waitFor();
  await lab.page.getByLabel("关闭依据").click();
  await id("close-projects").click();
  const page=settled.rows.find(r=>r.kind==="overview"&&r.text===route.revision.text)!;
  const target=trace.receipt.refs.find(r=>r.memoryV2?.id===page.id);
  assert(target&&target.memoryV2?.version===page.version);
  await type("更正 ["+target.ref+"] 为"+route.correction.text);
  const corrected=await wait(v=>v.rows.some(r=>r.kind==="declaration"&&r.text===route.correction.text));
  assert.equal((await get()).items.filter(i=>i.kind==="user").length,before);
  assert.equal(corrected.status.corrections,1);
  const {calls,input,output,costUSD,lastDurationMs,lastWaitMs,retries,corrections}=corrected.status;
  console.log("Scripted provider metrics",JSON.stringify({
    calls,input,output,costUSD,lastDurationMs,lastWaitMs,retries,corrections,
  }));
  await type("忘掉：第一个样例");
  await wait(v=>!v.rows.some(r=>r.text===route.correction.text));
  const removed=await fresh("继续吧");
  assert(!removed.answer.includes("第一个样例"));
  await openMemory();await id("lt-preferences").click();await id("lt-remove-preference").click();
  await wait(v=>!v.preferences.length);
  await id("lt-settings").click();await id("lt-stop").click();await wait(v=>!v.policy.background);
  await id("close-projects").click();
  assert.equal(readFileSync(file,"utf8"),route.note.text);
  assert.deepEqual(lab.errors,[]);
  await lab.app.close();await setup();
  assert(!(await memory()).authorized);
  const all=await lab.page.evaluate(()=>window.heyclaude.projects());
  assert.equal(all[0].access,"local");
  await lab.page.evaluate(async p=>window.heyclaude.allowProject(p,"local","full"),project);
  const inactive=await memory();assert(!inactive.active&&!inactive.rows.length);
  const restored=await lab.page.evaluate(({p,v})=>window.heyclaude.memoryV2Change("local",p,v.revision,{op:"settings",value:v.policy}),
    {p:project,v:inactive});
  assert(restored.active&&!restored.policy.background&&!restored.preferences.length);
  assert(!JSON.stringify(restored).includes("第一个样例"));assert(restored.rows.some(r=>r.text===route.note.text));
  assert.equal(readFileSync(file,"utf8"),route.note.text);assert.deepEqual(lab.errors,[]);
  await lab.page.evaluate(p=>window.heyclaude.allowProject(p,"local","full",false,true),project);
  const persistent=await memory();
  assert(persistent.authorized&&persistent.persistent&&!persistent.active);
  await lab.page.evaluate(({p,v})=>window.heyclaude.memoryV2Change("local",p,v.revision,
    {op:"settings",value:{...v.policy,share:false,read:true,contribute:true}}),{p:project,v:persistent});
  await lab.app.close();await setup(true);
  const again=await memory();
  assert(again.persistent&&again.active&&again.policy.read&&again.policy.contribute&&!again.policy.share);
  const current=(await lab.page.evaluate(()=>window.heyclaude.getSettings())).connections![0];
  await lab.page.evaluate(({dir,scope,project})=>window.heyclaude.newSession(dir,"local",{text:"继续项目",mode:"ask",model:"",effort:null},scope,project),
    {dir:lab.code,scope:draftScope(current),project});
  async function verifyCode(before?:string){
    let v=await get();
    for(let n=0;n<250;n++){
      if(v.meta?.surface==="code"&&v.meta.id!==before&&v.status==="ready"&&v.items.some(i=>i.kind==="turn"))break;
      await lab.page.waitForTimeout(100);
      v=await get();
    }
    assert.equal(v.meta?.projectId,project);
    const user=v.items.findLast(i=>i.kind==="user");
    assert.equal(user?.memoryReceipt?.phase,"received");
    assert(user?.memoryReceipt?.memoryV2?.count);
    const frames=await lab.page.evaluate(([id,turn])=>window.heyclaude.memoryReplay(id,turn),[v.meta!.id,user.id]);
    assert(frames.some(f=>f.kind==="send"&&f.body.context));
    assert(frames.some(f=>f.kind==="ack"&&f.body.delivery==="delivered"));
    assert(frames.some(f=>f.kind==="ack"&&f.body.matched===true));
    if(before)assert(user.memoryReceipt.refs.every(row=>row.memoryV2&&!row.citation));
    return v.meta?.id;
  }
  const firstCode=await verifyCode();
  await id("project-chip").click();
  await id("open-project").click();
  await lab.page.locator(".welcome [data-testid=composer-input]").first().waitFor();
  await id("project-chip").waitFor();
  await type("介绍一下对这个项目的了解，纯靠记忆");

  assert.notEqual(await verifyCode(firstCode),firstCode);
  const active=await fresh("本项目今后按蓝色标注");
  assert.match(active.answer,/saved/);
  await wait(v=>v.rows.some(r=>r.kind==="declaration"&&r.text==="本项目今后按蓝色标注"));
  console.log("PASS confirmed project action and verified lookup receipts");
  console.log("PASS exact root and New Code both deliver project memory after cold restart");
  await lab.page.evaluate(p=>window.heyclaude.allowProject(p,"local","local"),project);
  await lab.app.close();await setup(true);
  assert(!(await memory()).authorized);
  const raw=readFileSync(path.join(lab.userData,"servers","local","logs","agent.jsonl"),"utf8");
  const logs=raw.trim().split("\n").map(line=>JSON.parse(line));
  const delivered=logs.filter(row=>row.event==="delivery"&&row.outcome==="received"&&row.memories>0);
  assert(delivered.length&&delivered.some(r=>logs.some(t=>t.turn===r.turn&&t.event==="turn")));
  assert(logs.some(r=>r.event==="model_end"&&r.outcome==="success"));
  assert(!raw.includes(lab.code)&&!raw.includes("介绍一下对这个项目的了解"));
  console.log("PASS agent events correlate received memory with completed turns and background calls");
  console.log("PASS persistent consent, cold restart, revocation, cache panels");
  console.log("PASS commands, stop, forget, restart, reauthorization and preserved source bytes. Mock only.");
}catch(error){
  console.error("isolated page diagnostics",lab.errors,await lab.page?.locator('[role="alert"]').allTextContents().catch(()=>[]));
  if(lab.page)await lab.shot("v2-problem").catch(()=>{});
  throw error;
}finally{
  await lab.close();await stack.stop();
}
