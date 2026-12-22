import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { desktopLab } from "./fixtures/desktop-lab";

const lab = await desktopLab();
try {
  await lab.launch();
  const rows = () => lab.page.locator("#sidebar-projects .project-pin");
  const toggle = () => lab.page.locator(".project-list-toggle");
  async function add(n: number) {
    const dir = path.join(lab.root,"project-"+n);
    mkdirSync(dir);
    await lab.app.evaluate(({dialog},folder)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
      dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
    },dir);
    await lab.page.evaluate(async i=>{
      const api=window.heyclaude;
      const pick=await api.pickProject();
      return api.createProject(pick!.ticket,"测试项目 "+i);
    },n);
  }
  for(let i=1;i<=4;i++) await add(i);
  await rows().nth(3).waitFor();
  assert.equal(await toggle().count(),0);
  for(let i=5;i<=7;i++) await add(i);
  await lab.page.getByText("展开全部 7 个项目",{exact:true}).waitFor();
  assert.equal(await rows().count(),4);
  await toggle().click();
  assert.equal(await rows().count(),7);
  assert.equal(await toggle().innerText(),"收起");
  assert(await lab.page.locator("#sidebar-projects").evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight+1));
  await lab.app.close();
  await lab.launch(true);
  await rows().nth(6).waitFor();
  assert.equal(await toggle().getAttribute("aria-expanded"),"true");
  await toggle().click();
  assert.equal(await rows().count(),4);
  await lab.app.close();
  await lab.launch(true);
  await toggle().waitFor();
  assert.equal(await rows().count(),4);
  assert.equal(await toggle().getAttribute("aria-expanded"),"false");
  await toggle().click();
  const last=rows().last().locator("button").first();
  const name=await last.innerText();
  await last.click();
  await lab.page.getByTestId("project-library").getByText(name,{exact:true}).first().waitFor();
  await lab.page.getByTestId("close-projects").click();
  // Keep real session history for a project that will be removed while the menu is open.
  const input=lab.page.getByTestId("composer-input");
  await rows().first().locator("button").last().click();
  await lab.page.getByTestId("project-chip").waitFor();
  await lab.app.evaluate(({dialog})=>{
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  });
  await input.fill("归档后移除项目");
  await input.press("Enter");
  await lab.page.waitForFunction(async()=>{
    const view=await window.heyclaude.getView();
    return !!view.meta && view.status==="ready" && view.items.some(i=>i.kind==="turn");
  });
  const session=await lab.page.evaluate(async()=> (await window.heyclaude.getView()).meta!);
  assert(session.projectId);
  const archived=await lab.page.evaluate(id=>window.heyclaude.archiveSessions([id],true),session.id);
  assert.equal(archived.changed,1);
  await lab.page.getByTestId("new-session").click();
  await lab.page.locator(".environment-trigger").filter({hasText:"不选文件夹"}).waitFor();
  await input.fill("切换项目保留草稿");
  await lab.page.getByTestId("location-trigger").click();
  const entries=lab.page.getByTestId("environment-project");
  assert.deepEqual(await entries.locator("span").allTextContents(),await rows().locator("span").allTextContents());
  await lab.page.getByText("选择其他文件夹…",{exact:true}).waitFor();
  await lab.page.evaluate(id=>window.heyclaude.configureProject(id,"remove"),session.projectId);
  await entries.nth(6).waitFor({state:"detached"});
  assert.equal(await entries.count(),6);
  const menu=lab.page.getByTestId("location-menu");
  await lab.shot("project-picker");
  assert.equal(await menu.getByTitle(session.workspace,{exact:true}).count(),0);
  // Check the complete list, including any unlabelled folder buttons before the project rows.
  assert.deepEqual(await menu.locator(":scope > button[title]").evaluateAll(nodes=>nodes.map(n=>n.getAttribute("title"))),
    await rows().locator("button:first-child").evaluateAll(nodes=>nodes.map(n=>n.getAttribute("title"))));
  assert.deepEqual(await entries.locator("span").allTextContents(),await rows().locator("span").allTextContents());
  assert.equal(await input.inputValue(),"切换项目保留草稿");
  await entries.last().click();
  await lab.page.getByTestId("project-chip").filter({hasText:name}).waitFor();
  await lab.page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>(".welcome textarea")?.value==="切换项目保留草稿");
  await lab.app.evaluate(({dialog},folder)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
  },lab.code);
  const trigger=lab.page.getByTestId("location-trigger");
  await trigger.click();
  await menu.getByText("选择其他文件夹…",{exact:true}).click();
  await trigger.filter({hasText:"文件夹：code"}).waitFor();
  await input.fill("普通文件夹里的草稿");
  await trigger.click();
  await menu.getByTestId("location-none").click();
  await trigger.filter({hasText:"不选文件夹"}).waitFor();
  await trigger.click();
  const folderDraft=menu.getByTitle(lab.code,{exact:true});
  await menu.getByText(/普通文件夹草稿/).waitFor();
  assert.equal(await folderDraft.isVisible(),false);
  await menu.getByText(/普通文件夹草稿/).click();
  await folderDraft.click();
  await trigger.filter({hasText:"文件夹：code"}).waitFor();
  assert.equal(await input.inputValue(),"普通文件夹里的草稿");
  assert.deepEqual(lab.errors,[]);
  console.log("PASS sidebar persistence, archived project removal, picker order, project and ordinary folder drafts");
} finally { await lab.close(); }
