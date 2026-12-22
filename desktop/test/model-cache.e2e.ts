import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";

async function verify() {
  const lab = await desktopLab();
  try {
    const page = await lab.launch();
    const read = () => lab.page.evaluate(() => window.heyclaude.availableModels("local"));
    assert.deepEqual(await read(), { models: [] });
    lab.mock.capabilities.setModel = true;
    await page.evaluate(folder => window.heyclaude.newSession(folder, "local", {
      text: "模型列表测试", mode: "ask", model: "", effort: null,
    }), lab.code);
    await page.waitForFunction(async () => (await window.heyclaude.getView()).status === "ready");
    const models = [{ id: "demo-model", name: "Demo" }];
    assert.equal(lab.sockets.size, 1);
    for (const socket of lab.sockets.values())
      socket.send(JSON.stringify({ type: "model_state", model: "demo-model", effort: null, models }));
    await page.waitForFunction(async () => (await window.heyclaude.availableModels("local")).updatedAt);
    const saved = await read();
    assert.deepEqual(saved.models, models);
    await lab.app.close();
    await lab.launch(true);
    assert.deepEqual(await read(), saved);
    assert.deepEqual(lab.errors, []);
  } finally { await lab.close(); }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
