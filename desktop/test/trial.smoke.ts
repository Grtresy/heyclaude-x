// Test only a local arm64 Trial package under dist-app, never a registered application or real profile.
import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import { _electron, type ElectronApplication } from "playwright-core";
import {makeDocx,wordParagraph} from "../../test/fixtures/documents";

assert.equal(process.platform+"-"+process.arch,"darwin-arm64");
const output=realpathSync(fileURLToPath(new URL("../dist-app",import.meta.url)));
const product="heyClaude Trial",id="local.heyclaude.trial";
const appPath=realpathSync(process.argv[2]??path.join(output,product+"-darwin-arm64",product+".app"));
assert.match(path.relative(output,appPath),/^(?:[a-zA-Z0-9_-]+\/)?heyClaude Trial-darwin-arm64\/heyClaude Trial\.app$/);
const contents=path.join(appPath,"Contents");
const executablePath=path.join(contents,"MacOS",product);
assert.equal(realpathSync(executablePath),executablePath);
const field=(name:string,app=appPath)=>execFileSync("/usr/bin/plutil",["-extract",name,"raw","-o","-",path.join(app,"Contents","Info.plist")],{encoding:"utf8"}).trim();
assert.equal(field("CFBundleIdentifier"),id);
assert.equal(field("CFBundleExecutable"),product);
const helpers=path.join(contents,"Frameworks");
const names=readdirSync(helpers).filter(s=>s.endsWith(".app"));
assert(names.length>=3);
for(const name of names)assert(field("CFBundleIdentifier",path.join(helpers,name)).startsWith(id+"."));
execFileSync("/usr/bin/codesign",["--verify","--deep","--strict",appPath]);
const root=realpathSync(mkdtempSync(path.join(tmpdir(),"hc-trial-")));
const home=path.join(root,"home"),fallback=path.join(root,"guard"),sample=path.join(root,"practice");
const support=path.join(home,"Library","Application Support"),data=path.join(support,product);
const bin=path.join(home,"bin"),attempt=path.join(home,"ssh-called");
const env={
  PATH:bin+":/usr/bin:/bin",SHELL:"/bin/sh",TMPDIR:tmpdir(),HOME:home,CFFIXED_USER_HOME:home,LANG:"en_US.UTF-8",
  HEYCLAUDE_USER_DATA:fallback,HEYCLAUDE_TEST_SECRETS:"memory",HEYCLAUDE_PLUGINS:"1",
};
const errors:string[]=[];
let app:ElectronApplication|undefined;
async function launch() {
  app=await _electron.launch({executablePath,args:["--use-mock-keychain"],env,timeout:30000});
  const actual=await app.evaluate(({app})=>[app.getName(),app.getPath("userData"),app.getPath("sessionData")]);
  assert.deepEqual(actual,[product,data,data]);
  const page=await app.firstWindow({timeout:20000});
  page.setDefaultTimeout(8000);
  page.on("pageerror",e=>errors.push(e.message));
  await page.waitForFunction(()=>!!window.heyclaude);
  const state=await page.evaluate(async()=>({
    trial:window.heyclaude.localTrial,connections:(await window.heyclaude.getSettings()).connections?.length??0,
    plugins:!!window.heyPlugins,forced:(await window.heyPluginSwitch!.get()).forced,
  }));
  assert.deepEqual(state,{trial:true,connections:0,plugins:false,forced:false});
  return page;
}
async function shot(label:string) {
  const dir=process.env.HC_SHOTS_DIR;
  if(!app||!dir)return;
  const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
  writeFileSync(path.join(dir,"trial-"+label+".png"),Buffer.from(png,"base64"));
}
try {
  for(const dir of [bin,sample,fallback])mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(path.join(bin,"ssh"),'#!/bin/sh\ntouch "$HOME/ssh-called"\nexit 98\n',{mode:0o700});
  const check=execFileSync(executablePath,["--heyclaude-update-self-check"],{env,encoding:"utf8",timeout:30000});
  assert.match(check,/release=0 version=dev source=no/);
  const text="第三站为丙城，当日返回乙城过夜。";
  const next="下一步：复核行程页的往返标注。";
  const example=path.join(path.dirname(appPath),"示例项目","handoff.md");
  assert.equal(realpathSync(example),example);
  const contents=readFileSync(example);
  assert(contents.equals(readFileSync(new URL("../../docs/v1/sample-project/handoff.md",import.meta.url))));
  writeFileSync(path.join(sample,"handoff.md"),contents);
  writeFileSync(path.join(sample,"试用纪要.docx"),makeDocx(wordParagraph("行程")+wordParagraph(text)+wordParagraph(next)));
  const page=await launch();
  const t=(name:string)=>page.getByTestId(name);
  await t("trial-note").waitFor();
  await shot("welcome");
  await page.getByRole("button",{name:"添加服务器",exact:true}).click();
  await t("trial-server-note").waitFor();
  await page.getByRole("button",{name:"关闭设置"}).click();
  await t("surface-code").click();
  await t("surface-chat").click();
  await app!.evaluate(({dialog},dir)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  },sample);
  await t("projects").click();
  await t("add-project").click();
  await page.getByLabel("项目名称").fill("行程筹备");
  await t("confirm-project").click();
  await page.locator(".library-status").getByText("2 份完整",{exact:false}).waitFor({timeout:20000});
  await page.getByLabel("搜索项目资料").fill("乙城");
  await t("source-entry").filter({hasText:"第 2 段"}).click();
  await t("source-passage").getByText(text,{exact:true}).waitFor();
  await shot("local");
  await t("brief-tab").click();
  await t("brief-row").nth(9).waitFor();
  assert.equal(await t("brief-row").count(),10);
  assert.match(await t("brief-panel").innerText(),/仅在本机/);
  assert.match(await t("brief-panel").innerText(),/核对图注和署名/);
  assert(!(await page.evaluate(()=>window.heyclaude.projectModelInfo())).present);
  await shot("brief");
  await t("brief-row").filter({hasText:next}).getByTestId("brief-source").click();
  await t("source-passage").getByText(next,{exact:true}).waitFor();
  await app!.close();
  const again=await launch();
  const rows=await again.evaluate(()=>window.heyclaude.projects());
  assert.equal(rows.length,1);
  assert.equal(rows[0].access,"local");
  assert(!rows[0].semantic&&!rows[0].rerank);
  await again.getByTestId("projects").click();
  await again.locator(".library-status").getByText("2 份完整",{exact:false}).waitFor({timeout:20000});
  const preview=await again.evaluate(id=>window.heyclaude.projectOverview(id),rows[0].id);
  assert.equal(preview.rows.length,10);
  assert(preview.rows.some(row=>row.section==="next"&&row.statement===next&&!!row.citation));
  assert(preview.rows.some(row=>row.section==="open"&&row.statement.includes("照片发布授权尚未收到")));
  assert(!preview.partial);
  const matches=await again.evaluate(id=>window.heyclaude.projectSearch(id,"过夜"),rows[0].id);
  assert(matches.matches.some(r=>r.text===text));
  assert(!existsSync(attempt));
  assert(!existsSync(path.join(support,"heyClaude")));
  assert(!existsSync(path.join(support,"HeyWorkspace")));
  assert(!existsSync(path.join(fallback,"settings.json")));
  assert.deepEqual(errors,[]);
  console.log("PASS isolated Trial bundle, credentials and plugin defaults, no SSH invocation, offline Word search and ten sourced handoff entries before and after restart, no models");
} catch(e) {
  await shot("problem").catch(()=>{});
  throw e;
} finally {
  await app?.close().catch(()=>{});
  rmSync(root,{recursive:true,force:true});
}
