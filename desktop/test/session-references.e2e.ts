import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { desktopLab } from "./fixtures/desktop-lab";
import { sessionLink } from "../src/shared/session-links";

const lab = await desktopLab();
lab.mock.capabilities = { sessionRead: true, userMessageIds: true };
lab.mock.onFrame = (m,send) => {
  if (m.type === "user_message") send({type:"user_message_status",id:m.id,state:"delivered"});
  return false;
};
try {
  const page = await lab.launch();
  const tid = (id: string) => page.getByTestId(id);
  const input = tid("composer-input");
  const view = () => page.evaluate(() => window.heyclaude.getView());
  async function wait(predicate: () => boolean | Promise<boolean>, label: string) {
    for (let i=0; i<120; i++) {
      if (await predicate()) return;
      await page.waitForTimeout(50);
    }
    throw Error(label);
  }
  await input.fill("来源测试文字");
  await input.press("Enter");
  await wait(async () => (await view()).items.some(i => i.kind === "turn"), "source");
  const source = (await view()).meta!;
  const link = sessionLink(source.id, "local");
  for (const kind of ["link", "markdown", "directory"]) {
    await page.locator(".session-entry.active .session-menu-toggle").click();
    await tid("copy-session").click();
    await tid("copy-" + kind).click();
    await tid("copy-session").waitFor({ state: "hidden" });
    await wait(() => {
      const file = readdirSync(lab.userData, { recursive: true, encoding: "utf8" }).find(p => p.endsWith("file-actions.jsonl"));
      if (!file) return false;
      const last = JSON.parse(readFileSync(path.join(lab.userData, file), "utf8").trim().split("\n").at(-1)!);
      return kind === "markdown" ? last.path.includes("来源测试文字") : last.path === (kind === "link" ? link : source.workspace);
    }, "copy " + kind);
  }
  await tid("new-session").click();
  await input.fill("参考这个会话");
  const paste = () => input.evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, link);
  await paste();
  await page.getByLabel("移除会话引用").click();
  assert.equal(await input.inputValue(), "参考这个会话");
  await page.evaluate(id=>window.heyclaude.openSession(id),source.id);
  await lab.app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});},lab.code);
  await page.getByLabel("工作位置详情").click();
  await page.getByText("换个位置继续…",{exact:true}).click();
  await page.locator(".location-dialog").getByText("选择文件夹…").click();
  await page.getByLabel("移除会话引用").waitFor();
  assert.equal(lab.events.filter(m=>m.type==="user_message").length,1);
  await input.fill("参考这个会话");
  await page.locator(".session-reference").filter({ hasText: "来源测试文字" }).waitFor();
  await page.evaluate(async id => {
    await window.heyclaude.disconnectSession(id, "local");
    await window.heyclaude.archiveSessions([id], true);
  }, source.id);
  await wait(async () => (await page.evaluate(() => window.heyclaude.listSessions()))
    .some(s => s.id === source.id && !s.online && s.archivedAt !== undefined), "offline archive");
  lab.mock.onFrame = (m,send) => {
    if (m.type !== "user_message") return false;
    send({type:"user_message_status",id:m.id,state:"delivered"});
    return true;
  };
  await input.press("Enter");
  await wait(async () => (await view()).status === "busy", "target");
  const target = (await view()).meta!;
  assert.equal(target.workspace,lab.code);
  assert.notEqual(source.id,target.id);
  const socket = lab.sockets.get(target.id)!;
  socket.send(JSON.stringify({ type:"tool_call", id:"read", name:"read_session", input:{link} }));
  await wait(() => lab.events.some(m => m.type === "tool_result" && m.id === "read"), "read");
  const result = lab.events.find(m => m.type === "tool_result" && m.id === "read");
  assert(result?.type === "tool_result" && !result.isError && result.text.includes("来源测试文字"), JSON.stringify(result));
  socket.send(JSON.stringify({type:"turn_end", subtype:"success"}));
  await wait(async () => (await view()).status === "ready", "turn complete");
  assert.ok((await page.evaluate(() => window.heyclaude.listSessions())).some(s => s.id === source.id && !s.online));
  await page.locator(".session-reference button").first().click();
  await wait(async () => (await view()).meta?.id === source.id, "navigation");
  assert.deepEqual(lab.errors, []);
  console.log("PASS copy, paste, remove, first message, read and jump");
} finally { await lab.close(); }
