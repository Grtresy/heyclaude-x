// Run from desktop after building. Never opens a user profile or a real network connection.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { desktopLab } from "./fixtures/desktop-lab";
import { makePdf } from "../../test/fixtures/documents";

const lab = await desktopLab();
const tid = (id:string) => lab.page.getByTestId(id);
const input = () => tid("composer-input");
const view = () => lab.page.evaluate(() => window.heyclaude.getView());
const waitFor = async (predicate: () => boolean | Promise<boolean>, reason: string) => {
  for (let i=0; i<120; i++) {
    if (await predicate()) return;
    await lab.page.waitForTimeout(50);
  }
  throw new Error(reason);
};
const users = () => lab.events.filter(e => e.type === "user_message");
async function ask(text:string, active = false) {
  lab.mock.onFrame = m => active && m.type === "user_message";
  const count = users().length;
  await input().fill(text);
  await input().press("Enter");
  await waitFor(async () => users().length > count && (await view()).status === (active ? "busy" : "ready"), "no completed turn");
  return (await view()).meta!;
}
async function tool(name:string, data:object, decision:"allow"|"deny") {
  const {meta} = await view();
  const id = "tool-" + lab.events.length;
  const socket = lab.sockets.get(meta!.id)!;
  const send = (m:object) => socket.send(JSON.stringify(m));
  send({type:"permission_request",id,toolUseId:id,tool:"mcp__local__" + name,input:data});
  const button = tid("approval-" + decision);
  await button.waitFor();
  assert(!await button.evaluate(el => el === el.ownerDocument.activeElement));
  await button.click();
  await waitFor(() => lab.events.some(m => m.type === "permission_response" && m.id === id && m.decision === decision), "no approval response");
  if (decision === "allow") {
    send({type:"tool_call",name,input:data,id});
    await waitFor(() => lab.events.some(m => m.type === "tool_result" && m.id === id && !m.isError), "tool not executed");
  }
}
lab.mock.capabilities = {userImages:true,userMessageIds:true,fork:true};
try {
  const csv = path.join(lab.root,"brief.csv");
  const pdf = path.join(lab.root,"minutes.pdf");
  writeFileSync(csv,"a,b");
  writeFileSync(pdf,makePdf([["Schedule"]]));
  const page = await lab.launch();
  await input().waitFor();
  assert.equal(await page.locator(".surface-switch").count(),0);
  await lab.shot("home");
  assert(!existsSync(lab.chatRoot));
  await tid("mode-menu").click();
  await tid("mode-plan").click();
  await input().fill("未发的行程");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开未选目录的草稿",{exact:true}).click();
  await page.locator(".environment-trigger").filter({hasText:"选择文件夹"}).waitFor();
  assert.equal(await input().inputValue(),"");
  await input().fill("尚未发送的代码任务");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("独立空间",{exact:true}).click();
  await waitFor(async () => await input().inputValue() === "未发的行程", "Chat draft was lost");
  await tid("mode-menu").click();
  assert.equal(await tid("mode-plan").getAttribute("aria-checked"),"true");
  await tid("mode-ask").click();
  console.log("PASS separate drafts, mode and lazy allocation");
  await lab.app.evaluate(({dialog},files) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:files});
  },[csv,pdf]);
  await page.locator(".attach-button").click();
  await tid("attach-files").click();
  await waitFor(async () => (await input().inputValue()).includes("minutes.pdf"), "missing PDF");
  await page.getByLabel("移除副本 brief.csv").click();
  await page.getByLabel("移除副本 brief.csv").waitFor({state:"detached"});
  assert.equal(readFileSync(csv,"utf8"),"a,b");
  assert.doesNotMatch(await input().inputValue(),/brief\.csv/);
  await tid("new-session").click();
  await waitFor(async () => !(await input().inputValue()), "new draft reused text");
  assert.equal(await page.locator(".draft-file").count(),0);
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开草稿",{exact:false}).first().click();
  await waitFor(async () => (await input().inputValue()).includes("minutes.pdf"), "draft not recoverable");
  await page.getByLabel("移除副本 minutes.pdf").waitFor();
  await lab.app.evaluate(({dialog},file) => { dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]}); },csv);
  await page.locator(".attach-button").click();
  await tid("attach-files").click();
  await page.getByLabel("移除副本 brief.csv").waitFor();
  await page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles({
    name:"dot.png", mimeType:"image/png",
    buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
  });
  await page.locator(".composer img").first().waitFor();
  const text = await input().inputValue();
  assert.equal(text.match(/brief\.csv/g)?.length,1);
  lab.mock.refuse = true;
  await input().press("Enter");
  await waitFor(async () => !lab.mock.refuse && await input().inputValue() === text, "failed start should restore draft");
  assert.equal(users().length,0);
  const first = await ask(text,true);
  assert.equal(users().length,1);
  assert.equal(users()[0].content?.length,1);
  assert.equal(first.surface,"chat");
  assert.notEqual(first.workspace,lab.code);
  assert.equal(path.dirname(path.dirname(first.workspace)),lab.chatRoot);
  assert.equal(readFileSync(path.join(first.workspace,"brief.csv"),"utf8"),"a,b");
  assert.equal(readFileSync(csv,"utf8"),"a,b");
  assert.deepEqual(readFileSync(path.join(first.workspace,"minutes.pdf")),readFileSync(pdf));
  console.log("PASS first turn, image and document copies, failed handshake and one retry");
  await tool("write_file",{path:"report.txt",content:"first"},"allow");
  assert.equal(readFileSync(path.join(first.workspace,"report.txt"),"utf8"),"first");
  const dest = path.join(lab.root,"export.txt");
  await lab.app.evaluate(({dialog},file) => { dialog.showSaveDialog = async () => ({canceled:false,filePath:file}); },dest);
  await page.evaluate(id => window.heyclaude.saveFileAs(id,"report.txt"),first.id);
  assert.equal(readFileSync(dest,"utf8"),"first");
  await assert.rejects(page.evaluate(id => window.heyclaude.saveFileAs(id,"report.txt"),first.id));
  await tool("bash",{command:"printf 'approved' > outcome.txt"},"allow");
  assert.equal(readFileSync(path.join(first.workspace,"outcome.txt"),"utf8"),"approved");
  await tool("bash",{command:"printf 'declined' > declined.txt"},"deny");
  assert(!existsSync(path.join(first.workspace,"declined.txt")));
  console.log("PASS local file and shell approvals and explicit rejection");
  await page.evaluate(() => window.heyclaude.saveSettings({maxRunning:1}));
  await tid("new-session").click();
  await page.locator(".environment-trigger").filter({hasText:"独立空间"}).waitFor();
  await input().fill("排队后取回的图文");
  await page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles({
    name:"dot.png",mimeType:"image/png",
    buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
  });
  await page.locator(".composer img").first().waitFor();
  await tid("send").click();
  await page.locator(".queued-turn .link").waitFor();
  assert((await view()).items.some(i => i.kind === "user" && i.text === "排队后取回的图文"));
  await input().fill("仍在编辑的后续内容");
  await page.locator(".queued-turn .link").click();
  await waitFor(async () => (await input().inputValue()).includes("排队后取回的图文"),"cancelled prompt not restored");
  await page.locator(".composer img").first().waitFor();
  assert.equal(users().length,1);
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开草稿",{exact:false}).first().click();
  await waitFor(async () => (await input().inputValue())==="仍在编辑的后续内容","second draft overwritten by queued message");
  console.log("PASS no delivery while queued, image and text restored after cancellation");
  lab.sockets.get(first.id)!.send(JSON.stringify({type:"turn_end",subtype:"success"}));
  await tid("new-session").click();
  await page.locator(".environment-trigger").filter({hasText:"独立空间"}).waitFor();
  const second = await ask("第二条对话",true);
  assert.notEqual(first.workspace,second.workspace);
  await tool("write_file",{path:"report.txt",content:"second"},"allow");
  lab.sockets.get(second.id)!.send(JSON.stringify({type:"turn_end",subtype:"success"}));
  await waitFor(async () => (await view()).status === "ready","second turn did not end");
  assert.equal(readFileSync(path.join(second.workspace,"report.txt"),"utf8"),"second");
  assert.equal(readFileSync(path.join(first.workspace,"report.txt"),"utf8"),"first");
  assert(!existsSync(path.join(lab.code,"report.txt")));
  await assert.rejects(page.evaluate(root => window.heyclaude.newSession(root,"local"),second.workspace));
  await assert.rejects(page.evaluate(([id,file]) => window.heyclaude.readWorkspaceFile(id,file),[second.id,path.join(first.workspace,"report.txt")]));
  assert.equal((await page.evaluate(() => window.heyclaude.getSettings())).lastWorkspace,lab.code);
  await lab.shot("conversation");
  await tid("new-session").click();
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开未选目录的草稿",{exact:true}).click();
  await waitFor(async () => await input().inputValue() === "尚未发送的代码任务","Code draft lost");
  await lab.app.evaluate(({dialog},folder) => { dialog.showOpenDialog = async () => ({canceled:false,filePaths:[folder]}); },lab.code);
  const code = await ask("整理代码");
  assert.equal(code.workspace,lab.code);
  assert.equal(code.surface,"code");
  await page.evaluate(id=>window.heyclaude.openSession(id),second.id);
  await waitFor(async () => (await view()).meta?.id === second.id, "Chat tab lost previous session");
  console.log("PASS separate workspaces, Code compatibility and recent folder");
  await lab.app.close();
  await lab.launch();
  await waitFor(async () => (await view()).meta?.id === second.id,"relaunch lost session");
  const old = await lab.page.evaluate(id => window.heyclaude.readWorkspaceFile(id,"report.txt"),second.id);
  assert.equal(old.content,"second");
  assert.equal(users().length,3);
  renameSync(first.workspace,first.workspace+".old");
  mkdirSync(first.workspace,{mode:0o700});
  await lab.page.evaluate(id => window.heyclaude.openSession(id),first.id);
  await waitFor(async () => (await view()).items.some(i => i.kind === "notice" && /独立目录/.test(i.message)), "no notice on replaced folder");
  assert.equal((await view()).live,false);
  await assert.rejects(lab.page.evaluate(id => window.heyclaude.listWorkspaceFiles(id),first.id));
  assert.deepEqual(lab.errors,[]);
  console.log("PASS cold restart, no duplicate delivery, replaced directory opens history only");
} catch (error) {
  if (lab.page && !lab.page.isClosed()) {
    await lab.shot("failed");
    const state = await view();
    console.error("scope",state.meta?.surface,state.status,state.live,state.items.filter(i=>i.kind==="notice").map(i=>i.message));
    console.error("Synthetic test status", await lab.page.locator("body").innerText().then(s=>s.slice(-420)).catch(() => ""),lab.errors);
  }
  throw error;
} finally { await lab.close(); }
