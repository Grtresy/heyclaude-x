import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";

const lab = await desktopLab();
try {
  const page = await lab.launch();
  const input = page.getByTestId("composer-input");
  const textIs = (expected:string)=>page.waitForFunction(text => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value===text,expected);
  const profile = (await page.evaluate(()=>window.heyclaude.getSettings())).connections![0];
  await page.getByRole("button",{name:"工作文件夹"}).waitFor();
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开未选目录的草稿",{exact:true}).click();
  await page.locator(".environment-trigger").filter({hasText:"选择文件夹"}).waitFor();
  await input.fill("原来的代码任务");
  const change = (apiBaseUrl:string) => page.evaluate(({c,url})=>window.heyclaude.saveSettings({
    connections:[{...c,apiBaseUrl:url,apiKey:"demo",token:"lab"}],selectedConnectionId:c.id
  }),{c:profile,url:apiBaseUrl});
  await change(profile.apiBaseUrl+"/other");
  await textIs("");
  await input.fill("新的代码任务");
  await change(profile.apiBaseUrl);
  await textIs("原来的代码任务");
  console.log("PASS same ID, distinct endpoints keep separate Code drafts");
  await lab.app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},lab.code);
  await page.getByTestId("mode-menu").click();
  await page.getByTestId("mode-plan").click();
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("选择其他文件夹…",{exact:true}).click();
  await textIs("原来的代码任务");
  assert.match(await page.getByTestId("mode-menu").innerText(),/计划/);
  console.log("PASS first Code directory carries unsent text and chosen mode");

  await page.getByTestId("new-session").click();
  await page.locator(".environment-trigger").filter({hasText:"独立空间"}).waitFor();
  let reject:(()=>void)|undefined;
  lab.mock.onFrame=(m,send)=>{
    if (m.type!=="hello") return false;
    reject=()=>send({type:"error",fatal:true,message:"模拟拒绝连接"});
    return true;
  };
  await input.fill("先前的失败首条");
  await input.press("Enter");
  await page.locator(".session-row").filter({hasText:"先前的失败首条"}).waitFor();
  await page.evaluate(()=>window.heyclaude.showStart());
  for (let n=0;n<50 && !reject;n++) await page.waitForTimeout(50);
  assert(reject);
  reject();
  await page.locator('.session-row[title*="没能开始"]').click();
  await textIs("先前的失败首条");
  await input.fill("修改后保留");
  await page.getByTestId("new-session").click();
  await textIs("");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开草稿",{exact:false}).first().click();
  await textIs("修改后保留");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText(/普通文件夹草稿/).click();
  page.once("dialog",dialog=>dialog.accept());
  await page.locator(".environment-menu").getByTitle(lab.code,{exact:true}).click();
  await textIs("原来的代码任务");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("独立空间",{exact:true}).click();
  await textIs("修改后保留");
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,0);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS background rejection consumed once, reopen edits after switching drafts and modes");
} catch (e) {
  console.error(await lab.page.locator("body").innerText().catch(()=>""));
  throw e;
} finally { await lab.close(); }
