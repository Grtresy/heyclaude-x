// Real desktop, server and SDK with only loopback model responses.
import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";
import { startE2EStack } from "./fixtures/e2e-stack";
import { sessionLink } from "../src/shared/session-links";

const stack = await startE2EStack();
try {
  const lab = await desktopLab(stack);
  try {
    const page = await lab.launch();
    const view = () => page.evaluate(() => window.heyclaude.getView());
    async function waitReply(text: string) {
      for (let i=0;i<600;i++) {
        const v = await view();
        const start = v.items.findLastIndex(item => item.kind === "user" && item.text.startsWith(text));
        if (v.meta && start >= 0 && v.status === "ready" && v.items.slice(start).some(i => i.kind === "turn"))
          return v.items.slice(start).findLast(i => i.kind === "assistant")?.text;
        await page.waitForTimeout(50);
      }
      throw Error("SDK reply timed out");
    }
    async function ask(text: string) {
      await page.getByTestId("composer-input").fill(text);
      await page.getByTestId("composer-input").press("Enter");
      return waitReply(text);
    }
    await ask("source-only-7831");
    const source = (await view()).meta!;
    const link = sessionLink(source.id, "local");
    await page.getByTestId("new-session").click();
    await ask("target setup");
    await page.getByTestId("composer-input").fill("SCENARIO_SESSION_REFERENCE");
    await page.getByTestId("composer-input").evaluate((el, link) => {
      const data = new DataTransfer();
      data.setData("text/plain", link);
      el.dispatchEvent(new ClipboardEvent("paste", {clipboardData:data,bubbles:true,cancelable:true}));
    },link);
    await page.getByLabel("移除会话引用").waitFor();
    await page.getByTestId("composer-input").press("Enter");
    assert.equal(await waitReply("SCENARIO_SESSION_REFERENCE"),"reference-ok");
    assert.equal(await ask("SCENARIO_SESSION_REFERENCE plain\n"+link),"reference-denied");
    const sender = (await view()).meta!.id;
    await page.evaluate(id => window.heyclaude.disconnectSession(id, "local"),source.id);
    const online = () => page.evaluate(async id => (await window.heyclaude.listSessions()).find(m => m.id === id)?.online,source.id);
    assert.ok(!await online());
    const input = page.getByTestId("composer-input");
    await input.fill("SCENARIO_WAKE_PEER 给这个对话发你好");
    await input.evaluate((el, link) => {
      const data = new DataTransfer();
      data.setData("text/plain",link);
      el.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
    },link);
    await page.getByLabel("移除会话引用").waitFor();
    await input.press("Enter");
    const approve = page.getByTestId("approval-allow").last();
    await approve.waitFor({timeout:15000});
    assert.ok(!await online(),"cannot wake before approval");
    await approve.click();
    assert.match(await waitReply("SCENARIO_WAKE_PEER") ?? "",/已恢复.*已(投递|排队)/);
    assert.equal((await view()).meta!.id,sender);
    assert.ok(await online());
    await page.evaluate(id => window.heyclaude.openSession(id),source.id);
    const target = await view();
    assert.equal(target.meta!.id,source.id);
    assert.equal(target.items.filter(i=>i.kind==="event"&&i.source==="session"&&i.text.endsWith("你好-7831")).length,1);
    console.log("PASS offline original resumed after approval, sender kept focus, one delivery");
    assert.deepEqual(lab.errors,[]);
    console.log("PASS SDK read via desktop reply and denial on plain link next turn");
  } finally { await lab.close(); }
} finally { await stack.stop(); }
