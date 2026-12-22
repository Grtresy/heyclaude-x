import assert from "node:assert/strict";
import path from "node:path";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {makePdf,makePptx,slideShape} from "../../test/fixtures/documents";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
try {
  const staging=path.join(lab.code,"暂存");
  mkdirSync(staging);
  const pdf=path.join(staging,"评审标准.pdf"), ppt=path.join(staging,"行前 答辩.pptx");
  const standards=makePdf([["RUBRIC-472"]]), slides=makePptx([{shapes:slideShape(["SLIDE-536"])}]);
  writeFileSync(pdf,standards);
  writeFileSync(ppt,slides);
  const page=await lab.launch();
  async function readDocument(session:string,file:string,marker:string){
    const socket=lab.sockets.get(session)!;
    const id="read-"+lab.events.length;
    const data={path:file};
    socket.send(JSON.stringify({type:"permission_request",id,toolUseId:id,tool:"mcp__local__read_file",input:data}));
    const findPermission=()=>lab.events.find(m=>m.type==="permission_response"&&m.id===id);
    for(let i=0;i<100&&!findPermission();i++){
      if(await t("approval-allow").isVisible())await t("approval-allow").click();
      await page.waitForTimeout(30);
    }
    const grant=findPermission();
    assert(grant?.type==="permission_response"&&grant.decision==="allow",JSON.stringify(grant));
    socket.send(JSON.stringify({type:"tool_call",name:"read_file",input:data,id}));
    const result=()=>lab.events.find(m=>m.type==="tool_result"&&m.id===id);
    for(let i=0;i<200&&!result();i++)await page.waitForTimeout(40);
    const reply=result();
    assert(reply?.type==="tool_result"&&!reply.isError&&reply.text.includes(marker),JSON.stringify(reply)?.slice(0,250));
  }
  const t=(id:string)=>page.getByTestId(id);
  const input=t("composer-input");
  const folder=page.getByLabel("工作文件夹",{exact:true});
  const finish=async(session:string)=>{
    lab.sockets.get(session)!.send(JSON.stringify({type:"turn_end",subtype:"success"}));
    await page.waitForFunction(async()=> (await window.heyclaude.getView()).status==="ready");
  };
  const send=async(text:string,active=false)=>{
    lab.mock.onFrame=m=>active&&m.type==="user_message";
    await input.fill(text);
    await input.press("Enter");
    for(let i=0;i<200;i++){
      const v=await page.evaluate(()=>window.heyclaude.getView());
      if(v.meta && v.status===(active?"busy":"ready") && v.items.some(item=>item.kind==="user"&&item.text===text))
        return v.meta;
      await page.waitForTimeout(40);
    }
    throw Error("未进入目标会话");
  };
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  },lab.code);
  await input.waitFor();
  assert.equal(await page.locator(".surface-switch").count(),0);
  await t("projects").click();
  await t("add-project").click();
  await page.getByLabel("项目名称").fill("行前答辩");
  await t("confirm-project").click();
  await t("open-project").click();
  await folder.waitFor();
  assert.equal(await folder.getAttribute("title"),lab.code);
  await lab.app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:0,checkboxChecked:false});});
  await input.fill("先保留这份草稿");
  await input.press("Enter");
  await page.getByText(/未发送，草稿已保留/).first().waitFor();
  assert.equal(await input.inputValue(),"先保留这份草稿");
  assert(!lab.events.some(m=>m.type==="user_message"));
  await lab.app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});});
  const project=await send("查找评审材料",true);
  assert.equal(project.workspace,lab.code);
  assert.ok(project.projectId);
  await readDocument(project.id,pdf,"RUBRIC-472");
  await readDocument(project.id,"暂存/行前 答辩.pptx","SLIDE-536");
  await finish(project.id);
  await t("new-session").click();
  const independent=await send("独立讨论");
  assert(!independent.projectId);
  assert(independent.workspace.startsWith(lab.chatRoot+path.sep));
  await page.getByLabel("在 行前答辩 新建对话").click();
  await folder.click();
  await t("draft-memory").click();
  const off=await send("关闭记忆后继续读取文件",true);
  assert.equal(off.projectId,project.projectId);
  assert.equal(off.workspace,lab.code);
  assert.equal(off.memoryOff,true);
  await readDocument(off.id,pdf,"RUBRIC-472");
  await finish(off.id);
  assert.deepEqual(readFileSync(pdf),standards);
  assert.deepEqual(readFileSync(ppt),slides);
  await input.press(process.platform==="darwin"?"Meta+n":"Control+n");
  await page.locator(".welcome textarea").fill("保留待发内容");
  await folder.click();
  await page.getByText("选择其他文件夹…",{exact:true}).click();
  await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>(".welcome textarea")?.value==="保留待发内容"&&!!document.querySelector(".environment-trigger[title$='code']"));
  await folder.click();
  await page.getByText(/关联项目 · 行前答辩/).waitFor();
  await folder.click();
  const plain=await send("按普通文件夹工作");
  assert.equal(plain.workspace,lab.code);
  assert(!plain.projectId);
  await folder.waitFor({state:"hidden"});
  const location=page.getByLabel("工作位置详情");
  const dialog=page.locator(".location-dialog");
  await location.click();
  assert.equal(await dialog.locator(".location-path").innerText(),lab.code);
  await dialog.getByText("在访达中显示").click();
  await dialog.getByText("换个位置继续…").click();
  const count=lab.events.filter(m=>m.type==="user_message").length;
  await dialog.getByText("新独立空间").click();
  await page.getByLabel("移除会话引用").click();
  assert.equal(await input.inputValue(),"");
  assert.equal(lab.events.filter(m=>m.type==="user_message").length,count);
  const other=await send("移除引用后继续");
  assert.notEqual(other.workspace,plain.workspace);
  assert(!other.projectId);
  await location.click();
  await dialog.getByText("换个位置继续…").click();
  await dialog.getByRole("button",{name:/行前答辩/}).click();
  await page.getByLabel("移除会话引用").waitFor();
  assert.equal(await folder.getAttribute("title"),lab.code);
  assert.equal(lab.events.filter(m=>m.type==="user_message").length,count+1);
  await page.getByLabel("移除会话引用").click();
  await t("new-session").click();
  await folder.filter({hasText:"独立空间"}).waitFor();
  await input.fill("同目录关联后保留");
  await folder.click();
  await page.getByText("选择其他文件夹…",{exact:true}).click();
  await page.locator(".environment-trigger[title$='code']").waitFor();
  await folder.click();
  assert.equal(await input.inputValue(),"同目录关联后保留");
  await page.getByText("关联项目 · 行前答辩",{exact:true}).click();
  await t("project-chip").waitFor();
  await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>(".welcome textarea")?.value==="同目录关联后保留");
  assert.deepEqual(lab.errors,[]);
  console.log("Unified conversation entry points passed");
} catch(e) {
  console.error(lab.errors,await lab.page?.locator("body").innerText().then(s=>s.slice(-550)).catch(()=>""));
  throw e;
} finally {await lab.close();}
