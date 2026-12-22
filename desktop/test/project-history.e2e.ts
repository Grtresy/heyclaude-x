import assert from "node:assert/strict";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
try {
  const hellos:Array<{model?:string}>=[];
  lab.mock.onFrame=m=>{if(m.type==="hello")hellos.push({model:m.model});return false;};
  const page=await lab.launch();
  const t=(id:string)=>page.getByTestId(id);
  const send=async(text:string)=>{
    await t("composer-input").fill(text);
    await t("composer-input").press("Enter");
    await page.waitForFunction(async text=>{
      const view=await window.heyclaude.getView();
      return view.status==="ready"&&view.items.some(i=>i.kind==="user"&&i.text===text)&&view.items.at(-1)?.kind==="turn";
    },text);
    return page.evaluate(()=>window.heyclaude.getView());
  };
  await lab.app.evaluate(({dialog})=>{
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  });
  await page.evaluate(()=>window.heyclaude.saveSettings({model:"selected-model",mode:"auto"}));
  await page.reload();
  await t("composer-input").waitFor();
  const first=await send("当时改回乙城是因为次日有早会。");
  assert(first.meta?.memoryIdentity);
  assert(first.items.some(i=>i.kind==="user"&&i.memorySource));
  await page.getByRole("button",{name:"设置",exact:true}).click();
  await page.getByRole("tab",{name:"记忆"}).click();
  await t("use-history").check();
  await t("include-history").click();
  await page.getByText("已纳入 2 条",{exact:false}).waitFor();
  await lab.shot("history-settings");
  await page.keyboard.press("Escape");
  await t("conversation-memory").click();
  await t("conversation-memory-panel").waitFor();
  await t("disable-memory").click();
  await page.waitForFunction(async()=>!!(await window.heyclaude.getView()).meta?.memoryOff);
  assert.equal((await page.evaluate(()=>window.heyclaude.memoryHistory())).entries.length,0);
  const second=await send("之后的私人笔记");
  assert(second.items.some(i=>i.kind==="user"&&i.text==="之后的私人笔记"&&!i.memorySource));
  await t("conversation-memory").click();
  await t("conversation-memory-panel").waitFor();
  await t("new-private-chat").click();
  await page.locator(".welcome .memory-caption").waitFor();
  await lab.shot("private-draft");
  const third=await send("新会话不检索");
  assert(third.meta?.memoryOff&&third.meta.id!==first.meta.id&&!third.meta.projectId);
  assert.notEqual(third.meta.workspace,first.meta.workspace);
  assert.equal(hellos.at(-1)?.model,hellos[0]?.model);
  assert.equal(hellos.at(-1)?.model,"selected-model");
  assert.equal(third.aux?.mode,"auto");
  assert(!third.items.some(i=>i.kind==="user"&&i.memorySource));
  assert((await page.evaluate(()=>window.heyclaude.memoryHistory())).entries.length===0);
  const frames=lab.events.filter(e=>e.type==="user_message");
  assert.equal(frames.length,3);
  assert(!JSON.stringify(frames.slice(1)).includes("早会"));
  await t("new-session").click();
  await page.getByRole("button",{name:"工作文件夹",exact:true}).click();
  await t("draft-memory").click();
  await page.locator(".welcome .memory-caption").waitFor();
  const fourth=await send("来自菜单");
  assert(fourth.meta?.memoryOff);
  console.log("PASS selected user + final reply, disable, historical exclusion, new independent no-memory chat, draft menu");
} catch(e) {
  await lab.shot("history-error").catch(()=>{});
  console.error(await lab.page.evaluate(async()=>({entries:await window.heyclaude.memoryHistory(),view:(await window.heyclaude.getView()).items.map(i=>i.kind)})).catch(()=>{}));
  throw e;
} finally {await lab.close();}
