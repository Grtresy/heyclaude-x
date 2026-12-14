import assert from "node:assert/strict";
import { mkdirSync,readFileSync,writeFileSync } from "node:fs";
import path from "node:path";
import { makeDocx,makePdf,wordParagraph } from "../../test/fixtures/documents";
import { desktopLab } from "./fixtures/desktop-lab";

const lab=await desktopLab();
try {
  const page=await lab.launch();
  const tid=(id:string)=>page.getByTestId(id);
  const input=tid("composer-input");
  const view=()=>page.evaluate(()=>window.heyclaude.getView());
  const users=()=>lab.events.filter(e=>e.type==="user_message");
  const wait=async(fn:()=>Promise<boolean>,msg:string)=>{
    for(let i=0;i<140;i++){ if(await fn().catch(()=>false)) return; await page.waitForTimeout(50); }
    throw new Error(msg);
  };
  const send=async(text:string)=>{
    const n=users().length;
    await input.fill(text);
    await input.press("Enter");
    await wait(async()=>users().length>n&&(await view()).status==="ready","no delivery");
    return (await view()).meta!;
  };
  const create=async(dir:string,title:string)=>{
    await lab.app.evaluate(({dialog},root)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
      dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
    },dir);
    await tid("add-project").click();
    await page.getByLabel("项目名称").fill(title);
    await tid("confirm-project").click();
    await tid("project-library").getByRole("heading",{name:title}).waitFor();
    return (await page.evaluate(()=>window.heyclaude.projects())).find(p=>p.name===title)!;
  };
  const dir=lab.code;
  const other=path.join(lab.root,"second");
  mkdirSync(other);
  writeFileSync(path.join(dir,"01 出行准备.md"),"# 人员安排\nH-01 小组在大厅碰面");
  const note=path.join(dir,"02 会议纪要.docx");
  writeFileSync(note,makeDocx(wordParagraph("分站行程")+wordParagraph("第三站为丙城，当日返回乙城过夜。")));
  writeFileSync(path.join(dir,"03 地点清单.txt"),"北门集合");
  writeFileSync(path.join(dir,"04 活动日程.pdf"),makePdf([["Meeting"],["Workshop"]]));
  writeFileSync(path.join(dir,"05 分享会.pptx"),"manual");
  writeFileSync(path.join(other,"03 地点清单.txt"),"过夜信息与 A 无关");
  await input.fill("未关联项目的草稿");
  await tid("projects").click();
  const project=await create(dir,"海外实践 · 行程筹备");
  const status=page.locator(".library-status");
  await status.getByText("4 份完整",{exact:false}).waitFor();
  await lab.shot("project-sources");
  assert.equal(await tid("source-entry").count(),5);
  const query=page.getByLabel("搜索项目资料");
  await query.fill("过夜");
  await tid("source-entry").filter({hasText:"第 2 段"}).click();
  const preview=tid("source-passage").first();
  assert((await preview.innerText()).includes("返回乙城过夜"));
  await lab.shot("project-reading");
  await preview.getByText("引用到输入框").click();
  await wait(async()=>(await input.inputValue()).includes("返回乙城过夜"),"manual quote");
  assert.match(await input.inputValue(),/^未关联项目的草稿/);
  assert.equal(users().length,0);
  await tid("projects").click();
  await page.getByText("范围和权限",{exact:true}).click();
  await tid("access-full").click();
  await page.locator('[data-testid="access-full"][aria-pressed="true"]').waitFor();
  await lab.shot("project-permissions");
  await tid("open-project-chat").click();
  await tid("project-chip").waitFor();
  await wait(async()=>(await input.inputValue())==="","a new managed workspace has a blank draft");
  await lab.shot("project-chat");
  await input.fill("甲项目草稿");
  await tid("project-chip").click();
  const second=await create(other,"独立的第二项目");
  await tid("open-project-chat").click();
  await tid("project-chip").filter({hasText:second.name}).waitFor();
  await wait(async()=>await input.inputValue()==="","wrong draft");
  await input.fill("乙项目草稿");
  await tid("project-chip").click();
  await page.locator(".library-list").getByText(project.name).click();
  await query.fill("过夜");
  await tid("source-entry").first().click();
  await tid("source-passage").first().waitFor();
  assert.equal(await page.getByText("引用到输入框").count(),0);
  writeFileSync(note,makeDocx(wordParagraph("新版只含行程时间")));
  await page.getByText(/原文已变化或不可访问/).waitFor();
  assert.equal(await tid("source-passage").count(),0);
  await tid("open-project-chat").click();
  await tid("project-chip").filter({hasText:project.name}).waitFor();
  await page.getByLabel("对话范围").click();
  await page.getByText(/^打开草稿/).first().click();
  await wait(async()=>await input.inputValue()==="甲项目草稿","draft was not restored by project");
  const chat=await send("第三站晚上住哪？");
  assert.equal(chat.projectId,project.id);
  assert.equal(chat.surface,"chat");
  assert.notEqual(chat.workspace,dir);
  assert.equal(users().length,1);
  assert(!("contextV1" in users()[0] || "projectReadGrant" in users()[0]));
  assert(!JSON.stringify(lab.events).includes("乙城"));
  console.log("PASS UI create, four formats, manual insertion, draft isolation, stale evidence, legacy Chat");
  const report="整理好的摘要";
  writeFileSync(path.join(chat.workspace,"report.md"),report);
  const dest=path.join(dir,"我的新摘要.md");
  await lab.app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},dest);
  const copy=()=>page.evaluate(([session,p])=>window.heyclaude.copyToProject(session,"report.md",p),[chat.id,project.id]);
  await copy();
  assert.equal(readFileSync(dest,"utf8"),report);
  await assert.rejects(copy());
  await lab.app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},path.join(other,"other.md"));
  await assert.rejects(copy());
  await assert.rejects(page.evaluate(([dir,id])=>window.heyclaude.newSession(dir,"local",undefined,undefined,id),[other,project.id]));
  await tid("project-chip").click();
  await tid("open-project-code").click();
  await tid("surface-code").and(page.locator('[aria-pressed="true"]')).waitFor();
  const code=await send("打开本地项目");
  assert.equal(code.projectId,project.id);
  assert.equal(code.workspace,dir);
  await tid("project-chip").click();
  await query.fill("摘要");
  await tid("source-entry").filter({hasText:"我的新摘要.md"}).waitFor();
  await lab.app.evaluate(({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0];win.setContentSize(800,620);win.webContents.setZoomFactor(1.25);
  });
  await page.emulateMedia({colorScheme:"dark"});
  await page.waitForFunction(()=>window.innerWidth<=650);
  await lab.shot("project-compact",true);
  for(const name of ["close-projects","open-project-chat","open-project-code","source-entry"]) {
    const b=await tid(name).first().boundingBox();
    assert(b && b.x>0 && b.width>=10 && b.x+b.width<=640 && b.y>0 && b.y+b.height<=496,"clipped "+name);
  }
  assert(await page.locator(".library-pane").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await page.keyboard.press("Escape");
  await tid("project-library").waitFor({state:"detached"});
  assert.deepEqual(lab.errors,[]);
  console.log("PASS project Code, no over-write, new source indexed, narrow layout, Escape");
} catch(e) {
  if(lab.page && !lab.page.isClosed()) {
    await lab.shot("project-failure");
    console.error((await lab.page.locator("body").innerText()).slice(-540),lab.errors);
  }
  throw e;
} finally {await lab.close();}
