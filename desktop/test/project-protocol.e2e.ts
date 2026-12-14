/** Real window, preload, main, worker, local server, SDK CLI. Model responses only are scripted. */
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import path from "node:path";
import {makeDocx,wordParagraph} from "../../test/fixtures/documents";
import {startE2EStack} from "./fixtures/e2e-stack";
import {desktopLab} from "./fixtures/desktop-lab";
const stack=await startE2EStack();
const lab=await desktopLab(stack);
try {
  const page=await lab.launch();
  const t=(id:string)=>page.getByTestId(id);
  const view=()=>page.evaluate(()=>window.heyclaude.getView());
  const send=async(text:string)=>{
    const turns=(await view()).items.filter(i=>i.kind==="turn").length;
    await t("composer-input").fill(text);
    await t("composer-input").press("Enter");
    let v=await view();
    for(let i=0;i<400;i++){
      if(v.status==="ready"&&v.items.filter(i=>i.kind==="turn").length>turns&&v.items.findLast(i=>i.kind==="user")?.text===text)break;
      await page.waitForTimeout(50);
      v=await view();
    }
    assert.equal(v.status,"ready");
    assert(v.items.filter(i=>i.kind==="turn").length>turns);
    return {v,user:v.items.findLast(i=>i.kind==="user")!,reply:v.items.findLast(i=>i.kind==="assistant")!.text};
  };
  const line="12 月 3 日，第三站为丙城，当日返回乙城过夜。";
  const doc=path.join(lab.code,"例会纪要.docx");
  writeFileSync(doc,makeDocx(wordParagraph("行程安排")+wordParagraph(line)));
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  },lab.code);
  await t("projects").click();
  await t("add-project").click();
  await page.getByLabel("项目名称").fill("行程筹备");
  await t("confirm-project").click();
  await page.locator(".library-status").getByText("1 份完整",{exact:false}).waitFor();
  const project=(await page.evaluate(()=>window.heyclaude.projects()))[0];
  await page.getByText("范围和权限",{exact:true}).click();
  await t("access-full").click();
  await page.locator('[data-testid="access-full"][aria-pressed="true"]').waitFor();
  await t("open-project-chat").click();
  await t("project-chip").waitFor();
  const prompt="SCENARIO_PROJECT_READ 第三站晚上住哪？";
  const {v,user,reply}=await send(prompt);
  assert.equal(v.meta?.surface,"chat");
  assert.equal(v.meta?.projectId,project.id);
  assert.notEqual(v.meta?.workspace,lab.code);
  assert.equal(user.text,prompt);
  const receipt=user.memoryReceipt;
  assert(receipt?.phase==="received"&&receipt.calls===3);
  assert.match(reply,/scope=chat tools=3 leak=false items=1 kinds=file.*返回乙城过夜/);
  const cited=receipt.refs.find(r=>reply.includes("["+r.ref+"]"));
  assert(cited?.citation&&cited.locator==="第 2 段");
  assert(!JSON.stringify(v.items).includes(line));
  const original=await page.evaluate(({id,ref})=>window.heyclaude.projectRead(id,ref),{id:project.id,ref:cited.citation});
  assert.equal(original.passages[0].text,line);
  assert.equal(v.meta.title,prompt);
  await lab.shot("protocol-receipt");
  console.log("PASS real desktop + SDK. Authorized project, three calls",receipt.bytes,"bytes and citation resolved in Word.");
  await page.evaluate(id=>window.heyclaude.allowProject(id,"local","excerpts"),project.id);
  const limited=await send(prompt);
  assert(limited.user.memoryReceipt?.refs.length&&!limited.user.memoryReceipt.calls);
  assert.match(limited.reply,/read stopped/);
  await page.evaluate(id=>window.heyclaude.allowProject(id,"local","local"),project.id);
  const stopped=await send("SCENARIO_PROJECT_CHECK 第三站晚上住哪？");
  assert(!stopped.user.memoryReceipt?.refs.length);
  assert.match(stopped.reply,/items=0/);
  await t("conversation-memory").click();
  await t("new-private-chat").click();
  await page.locator(".welcome .memory-caption").waitFor();
  const off=await send("SCENARIO_PROJECT_CHECK 住哪？");
  assert(off.v.meta?.memoryOff&&!off.user.memoryReceipt);
  assert.match(off.reply,/scope=chat tools=0 leak=false items=0/);
  const logs=readFileSync(path.join(stack.root,"server-events.log"),"utf8");
  for(const marker of ["例会纪要","第三站","乙城","过夜"])assert(!logs.includes(marker));
  assert.deepEqual(lab.errors,[]);
  console.log("PASS excerpt-only, retraction, new private Chat, no source text in event log");
} catch(e){
  await lab.shot("protocol-error").catch(()=>{});
  console.error(await lab.page.evaluate(async()=>{const v=await window.heyclaude.getView();return {status:v.status,items:v.items.slice(-6),alert:document.querySelector(".toast")?.textContent};}).catch(()=>{}));
  throw e;
}finally{
  await lab.close();
  await stack.stop();
}
