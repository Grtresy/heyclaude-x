import assert from "node:assert/strict";
import {existsSync,mkdirSync,writeFileSync} from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";
import {startE2EStack} from "./fixtures/e2e-stack";
import {draftScope} from "../src/shared/types";

const stack=await startE2EStack();
const lab=await desktopLab(stack);
try {
  const page=await lab.launch();
  const id=(s:string)=>page.getByTestId(s);
  writeFileSync(path.join(lab.code,"private-note.md"),"本机测试内容");

  // Simulate an existing installation before adding the new workspace.
  const legacy=path.join(lab.root,"legacy");
  mkdirSync(legacy);
  writeFileSync(path.join(legacy,"original.md"),"原项目保留的记录");
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
  },legacy);
  await lab.app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});});
  const old=await page.evaluate(async()=>{
    const api=window.heyclaude;
    const pick=await api.pickProject();
    const id=await api.createProject(pick!.ticket,"原项目",["md"]);
    await api.allowProject(id,"local","full",false,true);
    return id;
  });
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
  },lab.code);
  await id("projects").click();
  await id("add-project").click();
  await page.getByLabel("项目名称").fill("无索引项目");
  assert.equal(await page.locator(".library-form input[type=checkbox]").count(),0);
  await id("confirm-project").click();
  await id("brief-panel").waitFor();
  const p=(await page.evaluate(()=>window.heyclaude.projects())).find(p=>p.name==="无索引项目")!;
  assert.deepEqual(p.formats,[]);
  assert.equal(p.enabled,true);
  assert.equal(p.access,"local");
  assert.doesNotMatch(await id("project-library").innerText(),/刷新索引|语义模型|本机测试内容|正在索引/);
  await id("longterm-tab").click();
  await id("lt-access").click();
  assert.equal(await id("enable-vector").count(),0);
  assert.equal(await id("folder-grant").count(),0);
  await page.getByLabel(/选择按需阅读时长期授权/).check();
  await id("access-full").click();
  await page.locator('[data-testid="access-full"][aria-pressed="true"]').waitFor();
  await id("longterm-tab").click();
  await page.getByText("在「设置」中确认启用").click();
  await id("lt-read").check();
  await id("lt-contribute").check();
  await id("lt-save").click();
  await id("lt-cache").waitFor();
  await id("longterm-tab").click();
  await id("lt-status").waitFor();
  await id("open-project").click();
  await id("project-chip").filter({hasText:p.name}).waitFor();
  const marker="出发前先看天气。";
  await id("composer-input").fill("请记住："+marker);
  await id("composer-input").press("Enter");
  await page.waitForFunction(async ({id,marker})=>(await window.heyclaude.memoryV2("local",id)).rows
    .some(r=>r.kind==="declaration"&&r.text.includes(marker)),{id:p.id,marker});
  await lab.app.close();
  const next=await lab.launch(true);
  const memory=await next.evaluate(id=>window.heyclaude.memoryV2("local",id),p.id);
  assert(memory.active&&memory.persistent&&memory.rows.some(r=>r.text.includes(marker)));
  await lab.app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});});
  const current=(await next.evaluate(()=>window.heyclaude.getSettings())).connections![0];
  await next.evaluate(({dir,scope,project})=>window.heyclaude.newSession(dir,"local",
    {text:"继续项目",mode:"ask",model:"",effort:null},scope,project),{dir:lab.code,scope:draftScope(current),project:p.id});
  const get=()=>next.evaluate(()=>window.heyclaude.getView());
  let view=await get();
  for(let attempt=0;attempt<250;attempt++){
    if(view.meta?.projectId===p.id&&view.status==="ready"&&view.items.some(i=>i.kind==="turn"))break;
    await next.waitForTimeout(100);
    view=await get();
  }
  assert(view.items.some(i=>i.kind==="turn"));
  const receipt=view.items.findLast(i=>i.kind==="user")?.memoryReceipt;
  assert.equal(view.meta?.projectId,p.id);
  assert.equal(receipt?.phase,"received");
  assert(receipt?.memoryV2?.count);
  assert(receipt.refs.every(r=>!r.citation));
  assert(!existsSync(path.join(lab.userData,"project-memory",p.id+".sqlite")));
  const legacyRecord=await next.evaluate(async id=>{
    const api=window.heyclaude;
    return {project:(await api.projects()).find(p=>p.id===id),result:await api.projectSearch(id,"原项目")};
  },old);
  assert.equal(legacyRecord.project?.persistent,true);
  assert.deepEqual(legacyRecord.project?.formats,["md"]);
  assert.equal(legacyRecord.result.matches[0]?.text,"原项目保留的记录");
  assert.deepEqual(lab.errors,[]);
  console.log("PASS unindexed workspace, persistent declaration and verified memory receipt after restart");
}finally{await lab.close();await stack.stop();}
