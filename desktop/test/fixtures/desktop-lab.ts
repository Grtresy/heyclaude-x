// The real packaged renderer and preload, a fresh private desktop profile and a loopback-only mock.
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { WebSocketServer, type WebSocket } from "ws";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import os from "node:os";
import {projectTemp} from "./project-temp";
import path from "node:path";
import type { ClientMsg } from "../../../src/protocol";

export async function desktopLab(stack?:Pick<import("./e2e-stack").E2EStack,"serverUrl"|"mockUrl"|"token">,build=path.resolve(".")) {
  if(stack&&(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(stack.serverUrl)||!/^http:\/\/127\.0\.0\.1:\d+$/.test(stack.mockUrl)))throw Error("loopback only");
  const packaged=process.env.HC_TEST_BUNDLE;
  let executablePath:string=createRequire(import.meta.url)("electron");
  if(packaged){
    assert.equal(process.platform,"darwin");
    const base=realpathSync(os.tmpdir());
    const bundle=realpathSync(packaged);
    assert.match(path.relative(base,bundle),/^hc-fork-[a-zA-Z0-9]{6}\/test bundle\/(heyClaude(?: X)?)-darwin-arm64\/\1\.app$/);
    const identifier=execFileSync("/usr/bin/plutil",["-extract","CFBundleIdentifier","raw","-o","-",path.join(bundle,"Contents/Info.plist")],{encoding:"utf8"}).trim();
    assert.equal(identifier,"local.hc.forklab");
    executablePath=path.join(bundle,"Contents/MacOS",path.basename(bundle,".app"));
    assert.equal(realpathSync(executablePath),executablePath);
  }
  const root = realpathSync(mkdtempSync(path.join(projectTemp(), "hc-desktop-lab-")));
  const home = path.join(root, "home"), userData = path.join(root, "userData"), code = path.join(root, "code");
  for (const dir of [home, userData, code]) mkdirSync(dir, { mode: 0o700 });
  if(packaged){
    assert(!stack,"Packaged tests use local features only");
    mkdirSync(path.join(home,"bin"),{mode:0o700});
    writeFileSync(path.join(home,"bin","ssh"),"#!/bin/sh\nexit 99\n",{mode:0o700});
  }
  const server = new WebSocketServer({ host:"127.0.0.1", port:0 });
  await once(server, "listening");
  const url = stack?.serverUrl??("ws://127.0.0.1:" + (server.address() as {port:number}).port);
  const token=stack?.token??"lab";
  const profile = { id:"local", name:"本机演示", testLoopback:true, kind:"direct", authMode:"api-key",
    serverUrl:url, apiBaseUrl:stack?.mockUrl??url.replace("ws:", "http:") };
  writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ selectedConnectionId:profile.id, connections:[packaged?
    {id:profile.id,name:profile.name,kind:"ssh",host:"offline.invalid",isolation:"container",authMode:"claude-login"}:profile], mode:"ask", lastWorkspace:code }));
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
    root, code, userData, chatRoot:userData+(packaged?"-Chat":"-Chat-dev"), mock, events, sockets, errors, get page() { return page; }, get app() { return app; },
    async launch(keepSettings=false) {
      const env: Record<string,string> = { HOME:home, USERPROFILE:home, HEYCLAUDE_USER_DATA:userData, HEYCLAUDE_TEST_LOOPBACK:"1",
        HEYCLAUDE_TEST_SECRETS:"memory", HEYCLAUDE_TEST_RESUME_URL:url, HEYCLAUDE_TEST_RESUME_TOKEN:token };
      for (const key of ["HEYCLAUDE_TEST_WINDOW", "PATH", "LANG", "TMPDIR", "SHELL", "DISPLAY", "XAUTHORITY", "SystemRoot", "TEMP", "TMP"]) {
        if (process.env[key]) env[key] = process.env[key]!;
      }
      if(packaged)Object.assign(env,{SHELL:"/bin/sh",ZDOTDIR:home,PATH:path.join(home,"bin")+":/usr/bin:/bin"});
      app = await _electron.launch({ executablePath,
        args:[...(packaged?[]:[build]), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])], env, timeout:20_000 });
      assert.deepEqual(await app.evaluate(({app})=>[app.isPackaged,app.getPath("userData")]),[!!packaged,userData]);
      page = await app.firstWindow({timeout:15_000});
      page.setDefaultTimeout(6_000);
      page.on("pageerror", e => errors.push(e.message));
      await page.waitForFunction(() => !!window.heyclaude);
      if(!packaged&&!keepSettings)await page.evaluate(async p => window.heyclaude.saveSettings({ connections: [{...p, testLoopback:true, kind:"direct", authMode:"api-key", apiKey:"mock-api-key", token:p.token}], selectedConnectionId:p.id }),{...profile,token});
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
