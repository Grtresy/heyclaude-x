// The real packaged renderer and preload, a fresh private desktop profile and a loopback-only mock.
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { WebSocketServer, type WebSocket } from "ws";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClientMsg } from "../../../src/protocol";

export async function desktopLab(stack?:Pick<import("./e2e-stack").E2EStack,"serverUrl"|"mockUrl"|"token">) {
  if(stack&&(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(stack.serverUrl)||!/^http:\/\/127\.0\.0\.1:\d+$/.test(stack.mockUrl)))throw Error("loopback only");
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-desktop-lab-")));
  const home = path.join(root, "home"), userData = path.join(root, "userData"), code = path.join(root, "code");
  for (const dir of [home, userData, code]) mkdirSync(dir, { mode: 0o700 });
  const server = new WebSocketServer({ host:"127.0.0.1", port:0 });
  await once(server, "listening");
  const url = stack?.serverUrl??("ws://127.0.0.1:" + (server.address() as {port:number}).port);
  const token=stack?.token??"lab";
  const profile = { id:"local", name:"本机演示", testLoopback:true, kind:"direct", authMode:"api-key",
    serverUrl:url, apiBaseUrl:stack?.mockUrl??url.replace("ws:", "http:") };
  writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ selectedConnectionId:profile.id, connections:[profile], mode:"ask", lastWorkspace:code }));
  let app: ElectronApplication;
  let page: Page;
  let sequence = 0;
  const errors: string[] = [];
  const events: ClientMsg[] = [];
  const sockets = new Map<string, WebSocket>();
  const mock = {
    refuse: false,
    capabilities: {} as Record<string,boolean>,
    onFrame: (_message: ClientMsg, _send: (m: object) => void) => false,
  };
  server.on("connection", socket => {
    const send = (frame: object) => socket.send(JSON.stringify(frame));
    socket.on("message", bytes => {
      const m = JSON.parse(bytes.toString()) as ClientMsg;
      if (m.type !== "hello") events.push(m);
      if (mock.onFrame(m, send)) return;
      if (m.type === "hello") {
        if (mock.refuse) {
          mock.refuse = false;
          send({ type: "error", fatal: true, message: "测试握手失败" });
          socket.close(4005, "test");
          return;
        }
        const id = m.resumeTranscript?.sessionId ?? "lab-session-" + ++sequence;
        sockets.set(id, socket);
        send({ type: "ready", sessionId:id, model:"Sonnet", secret:"fixture", nativeAuto:false, capabilities:mock.capabilities,
          resumed:m.resumeTranscript ? "transcript" : false });
      } else if (m.type === "transcript_info") send({ type:"transcript_info", sessionId:m.sessionId, available:true });
      else if (m.type === "close_session") socket.close();
      else if (m.type === "user_message") {
        send({ type:"text_delta", text:"已收到。" });
        send({ type:"turn_end", subtype:"success" });
      }
    });
  });
  const shots = process.env.HC_SHOTS_DIR;
  return {
    root, code, userData, mock, events, sockets, errors, get page() { return page; }, get app() { return app; },
    async launch() {
      const env: Record<string,string> = { HOME:home, USERPROFILE:home, HEYCLAUDE_USER_DATA:userData, HEYCLAUDE_TEST_LOOPBACK:"1",
        HEYCLAUDE_TEST_SECRETS:"memory", HEYCLAUDE_TEST_RESUME_URL:url, HEYCLAUDE_TEST_RESUME_TOKEN:token };
      for (const key of ["PATH", "LANG", "TMPDIR", "SHELL", "DISPLAY", "XAUTHORITY", "SystemRoot", "TEMP", "TMP"]) {
        if (process.env[key]) env[key] = process.env[key]!;
      }
      app = await _electron.launch({ executablePath:createRequire(import.meta.url)("electron"),
        args:[path.resolve("."), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])], env, timeout:20_000 });
      page = await app.firstWindow({timeout:15_000});
      page.setDefaultTimeout(6_000);
      page.on("pageerror", e => errors.push(e.message));
      await page.waitForFunction(() => !!window.heyclaude);
      await page.evaluate(async p => window.heyclaude.saveSettings({ connections: [{...p, testLoopback:true, kind:"direct", authMode:"api-key", apiKey:"mock-api-key", token:p.token}], selectedConnectionId:p.id }),{...profile,token});
      return page;
    },
    async shot(name:string,native=false) {
      if(!shots) return;
      mkdirSync(shots,{recursive:true});
      const file=path.join(shots,name+".png");
      if(native) {
        const png=await app.evaluate(async({BrowserWindow})=>{
          const image=await BrowserWindow.getAllWindows()[0].webContents.capturePage();
          return image.toPNG().toString("base64");
        });
        writeFileSync(file,Buffer.from(png,"base64"));
      } else await page.screenshot({scale:"css",path:file});
    },
    async close() {
      await app?.close().catch(() => {});
      for (const s of server.clients) s.terminate();
      server.close();
      rmSync(root,{recursive:true,force:true});
    }
  };
}
