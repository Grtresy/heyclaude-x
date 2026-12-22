import assert from "node:assert/strict";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
try {
  const page=await lab.launch();
  const task=await page.evaluate(workspace=>window.heyclaude.saveTask({
    title:"测试纪要",prompt:"只在原连接核对",workspace,mode:"ask",enabled:true,
    schedule:{type:"once",at:Date.now()+3600_000},
  }),lab.code);
  const state=()=>page.evaluate(async()=>(await window.heyclaude.listTasks()).tasks[0]);
  const profile=await page.evaluate(async()=>(await window.heyclaude.getSettings()).connections![0]);
  await page.evaluate(c=>window.heyclaude.saveSettings({connections:[{...c,name:"仅改名称"}]}),profile);
  assert((await state()).enabled);
  await page.evaluate(apiBaseUrl=>window.heyclaude.saveSettings({apiBaseUrl}),profile.apiBaseUrl+"/second");
  const paused=await state();
  assert(!paused.enabled&&paused.reviewDestination);
  assert(!("destination" in paused));
  await assert.rejects(page.evaluate(id=>window.heyclaude.runTaskNow(id),task.id),/连接已变化/);
  await page.getByTestId("account-trigger").click();
  await page.getByRole("menuitem", { name: "定时任务" }).click();
  const row=page.locator(".task-row");
  await row.getByText(/目标连接已变化/).waitFor();
  assert(await row.getByLabel("立即运行").isDisabled());
  const response=(accept:boolean)=>lab.app.evaluate(({dialog},ok)=>{
    dialog.showMessageBox=async()=>({response:ok?1:0,checkboxChecked:false});
  },accept);
  await response(false);
  await row.locator(".switch").click();
  await page.getByText(/任务仍处于暂停状态/).waitFor();
  assert(!(await state()).enabled);
  await lab.shot("schedule-review");
  await response(true);
  await row.locator(".switch").click();
  await page.getByText(/目标连接已变化/).waitFor({state:"hidden"});
  assert((await state()).enabled);
  assert(!lab.events.some(e=>e.type==="user_message"));
  assert.deepEqual(lab.errors,[]);
  console.log("PASS metadata-only rename, same-id API change, paused, manual run denied, reject, rebind. No task started.");
} catch(e){
  console.error(await lab.page.locator("body").innerText().catch(()=>""));
  throw e;
} finally {await lab.close();}
