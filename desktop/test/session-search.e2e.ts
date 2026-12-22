import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";

const lab = await desktopLab();
try {
  const page = await lab.launch();
  const search = (q: string) => page.evaluate(query => window.heyclaude.searchSessions(query), q);
  const input = page.getByTestId("composer-input");
  await input.fill("正文 Test.[1] 搜索");
  await input.press("Enter");
  await page.waitForFunction(async () => (await window.heyclaude.getView()).items.some(i => i.kind === "turn"));
  const view = await page.evaluate(() => window.heyclaude.getView());
  const { id, title } = view.meta!;
  const messageId = view.items.find(i => i.kind === "user")!.id;
  const reply = view.items.find(i => i.kind === "assistant")!.id;
  await page.locator(`.user-msg[data-message-id="${messageId}"][data-user-turn="${messageId}"]`).waitFor();
  await page.locator(`.assistant-msg[data-message-id="${reply}"]`).waitFor();
  const expected = [{ id, title, messageId, snippet: "正文 Test.[1] 搜索" }];
  assert.deepEqual(await search(" test.[1] "), expected);
  assert.deepEqual(await search("已收到"), [{ id, title, messageId: reply, snippet: "已收到。" }]);
  assert.deepEqual(await page.evaluate(() => Promise.all([
    window.heyclaude.searchSessions("正文"), window.heyclaude.searchSessions("搜索"),
  ])), [[], expected]);
  await page.evaluate(async id => {
    const api = window.heyclaude;
    await api.disconnectSession(id, "local");
    await api.archiveSessions([id], true);
  }, id);
  await page.waitForFunction(async id => (await window.heyclaude.listSessions()).some(m =>
    m.id === id && !m.online && m.archivedAt !== undefined), id);
  assert.deepEqual(await search("正文"), expected);
  await page.evaluate(async () => {
    const api = window.heyclaude;
    const [p] = (await api.getSettings()).connections!;
    await api.saveSettings({connections:[p,{...p,id:"second",name:"第二台",token:"lab",apiKey:"mock"}],selectedConnectionId:"second"});
  });
  assert.deepEqual(await search("正文"), []);
  await page.evaluate(() => window.heyclaude.saveSettings({selectedConnectionId:"local"}));
  assert.deepEqual(await search("正文"), expected);
  const [hit] = await search("已收到");
  assert.equal(hit.messageId, reply);
  await page.evaluate(id => window.heyclaude.openSession(id), hit.id);
  await page.locator(`.assistant-msg[data-message-id="${hit.messageId}"]`).waitFor();
  assert.deepEqual(lab.errors, []);
  console.log("PASS live, superseded, archived and connection-scoped session search");
} finally { await lab.close(); }
