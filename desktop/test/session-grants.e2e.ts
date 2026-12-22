import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";

async function verify() {
  const lab = await desktopLab();
  try {
    const page = await lab.launch();
    const dock = page.getByTestId("approval-dock-active");
    const command = "printf demo";
    lab.mock.onFrame = (m, send) => {
      if (m.type === "user_message") {
        send({ type: "permission_request", id: "ask", toolUseId: "first", tool: "mcp__local__bash",
          input: { command }, suggestions: [{ type: "addRules", behavior: "allow", destination: "session",
            rules: [{ toolName: "mcp__local__bash", ruleContent: "printf:*" }] }] });
        return true;
      }
      if (m.type === "permission_response" && m.id === "ask" && m.decision === "allow" && m.remember)
        send({ type: "tool_call", name: "bash", id: "first", input: { command } });
      if (m.type === "tool_result" && m.id === "first" && !m.isError)
        send({ type: "tool_call", name: "bash", id: "second", input: { command: "printf next" } });
      if (m.type === "tool_result" && m.id === "second" && !m.isError)
        send({ type: "tool_call", name: "bash", id: "outside", input: { command: "echo outside" } });
      if (m.type === "tool_result" && m.id === "outside") send({ type: "turn_end", subtype: "success" });
      return false;
    };
    await page.evaluate(folder => window.heyclaude.newSession(folder, "local", {
      text: "本机审批测试", mode: "ask", model: "", effort: null,
    }), lab.code);
    await dock.waitFor();
    assert.match(await dock.getByTestId("remember-scope").innerText(), /printf.*不再询问/);
    assert.equal(await dock.evaluate(el => el.contains(document.activeElement)), false);
    await dock.getByTestId("approval-always").click();
    await page.locator('[data-testid="approval-dock-active"][data-tool-id="outside"]').waitFor();
    assert.equal(await dock.getByTestId("approval-always").count(), 0);
    await dock.getByTestId("approval-deny").click();
    await page.waitForFunction(async () => (await window.heyclaude.getView()).status === "ready");
    assert.deepEqual(lab.events.flatMap(m => m.type === "tool_result" ? [[m.id, !!m.isError]] : []),
      [["first", false], ["second", false], ["outside", true]]);
    assert.deepEqual(lab.errors, []);
  } finally { await lab.close(); }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
