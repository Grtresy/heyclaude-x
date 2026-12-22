import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const lab = await desktopLab();
const dir = path.join(lab.userData,"servers","local","sessions");
mkdirSync(dir, {recursive:true});
for (const [i,title] of ["海外实践 · 访谈提纲","行前准备清单","校对中英文邀请函","比较两版行程安排","接待邮件草案"].entries()) {
  const id = "history-" + i;
  writeFileSync(path.join(dir,id+".json"),JSON.stringify({meta:{id,title,workspace:lab.code,connectionId:"local",
    createdAt:1,updatedAt:Date.now()-i*60000},items:[]}));
}
try {
  const page = await lab.launch();
  const input = page.getByTestId("composer-input");
  await input.waitFor();
  for (const width of [800,1024,1440]) for (const zoom of [1,1.25]) for (const theme of ["light","dark"] as const) {
    await lab.app.evaluate(({BrowserWindow,nativeTheme},args) => {
      const win=BrowserWindow.getAllWindows()[0];
      win.setContentSize(args.width, Math.round(args.width === 800 ? 630 : 810));
      win.webContents.setZoomFactor(args.zoom);
      nativeTheme.themeSource=args.theme;
    }, {width,zoom,theme});
    await page.emulateMedia({colorScheme:theme});
    await page.waitForFunction(theme => matchMedia("(prefers-color-scheme: dark)").matches === (theme === "dark"),theme);
    await page.waitForFunction(({width,zoom}) => Math.abs(window.innerWidth-width/zoom)<3,{width,zoom});
    await page.evaluate(async () => { await document.fonts.ready; await new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))); });
    const info = await page.evaluate(() => {
      const selectors = [".welcome-title",".composer textarea",".composer-options",".attach-button",".send",".environment-trigger",".nav-toggle"];
      const clipped = selectors.filter(selector => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return box.left < -1 || box.right > innerWidth+1 || box.bottom > innerHeight+1 || box.width < 10 || box.top < -1;
      });
      return { clipped, horizontal:document.documentElement.scrollWidth-window.innerWidth,
        collapsed:document.querySelector(".app")!.classList.contains("nav-closed") };
    });
    assert.deepEqual(info,{clipped:[],horizontal:0,collapsed:width/zoom<850});
    await page.waitForTimeout(250);
    assert.equal(await page.getByText(/请在对应连接下取回草稿|未能读完整份草稿/).count(),0);
    await lab.shot("welcome-native-"+width+"-"+theme+"-"+zoom,true);
  }
  console.log("PASS 12 width / zoom / theme checks");
  await lab.app.evaluate(({BrowserWindow}) => { const w=BrowserWindow.getAllWindows()[0]; w.webContents.setZoomFactor(1); w.setContentSize(800,640); });
  await page.locator(".app.nav-closed").waitFor();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  await page.getByTestId("palette-input").waitFor();
  await page.getByTestId("palette-input").fill("访谈");
  assert.equal(await page.getByTestId("command-palette").getByRole("option").count(),1);
  await page.getByTestId("palette-input").dispatchEvent("keydown",{key:"Escape",keyCode:229,isComposing:true});
  assert.equal(await page.getByTestId("palette-input").inputValue(),"访谈");
  await page.keyboard.press("Escape");
  await page.getByTestId("command-palette").waitFor({state:"detached"});
  await page.getByTestId("toggle-sidebar").click();
  await page.locator(".session-row").first().focus();
  await page.keyboard.press("Escape");
  await page.locator(".app.nav-closed").waitFor();
  await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="toggle-sidebar");
  await page.getByTestId("toggle-sidebar").click();
  await page.getByRole("button",{name:"设置",exact:true}).click();
  const settings = page.locator(".overlay [role=dialog]").first();
  await settings.waitFor();
  await page.locator(".app.nav-closed").waitFor();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+n" : "Control+n");
  assert(await settings.evaluate(el=>{
    const r=el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
  }),"settings obscured by drawer or lost on shortcut");
  await page.keyboard.press("Escape");
  await settings.waitFor({state:"hidden"});
  await page.getByTestId("toggle-sidebar").click();
  const account = page.getByTestId("account-trigger");
  assert.equal(await account.getAttribute("aria-label"), "侧栏服务器");
  await account.click();
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitemradio");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.locator(":focus").textContent(), "定时任务");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "account-trigger");
  await account.click();
  await page.getByRole("menuitem", { name: "定时任务" }).click();
  await page.locator(".app.nav-closed").waitFor();
  await page.getByRole("dialog",{name:"定时任务"}).waitFor();
  await page.waitForFunction(() => document.activeElement?.closest(".tasks-dialog") != null);
  await page.keyboard.press("Escape");
  await page.locator(".overlay").first().waitFor({state:"hidden"});
  await page.getByTestId("toggle-sidebar").click();
  await page.getByTestId("new-session").click();
  await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="composer-input");
  await input.fill("合成输入");
  await input.dispatchEvent("keydown",{key:"Enter",keyCode:229,isComposing:true});
  assert.equal(await input.inputValue(),"合成输入");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  assert.equal(await page.locator(".environment-menu").getByTitle(lab.code,{exact:true}).count(),0);
  await lab.app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},lab.code);
  await page.getByText("选择其他文件夹…",{exact:true}).click();
  await page.locator(".environment-trigger").getByText("code",{exact:true}).waitFor();
  await page.getByLabel("工作文件夹",{exact:true}).waitFor();
  await lab.shot("code");
  await page.getByTestId("toggle-sidebar").click();
  await page.locator(".session-row").filter({hasText:"海外实践"}).first().click();
  await page.locator(".surface-bar .titlebar-slot .conv-header").waitFor();
  assert.equal(await page.locator(".project-chip").getAttribute("title"),lab.code);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS command palette, keyboard focus, IME, legacy history");
} catch (error) {
  await lab.shot("surfaces-error").catch(()=>{});
  throw error;
} finally { await lab.close(); }
