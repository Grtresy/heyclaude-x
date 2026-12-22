import assert from "node:assert/strict";
import {existsSync,readFileSync,readdirSync,writeFileSync} from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

assert(process.env.HC_TEST_BUNDLE,"Use test/package-fork.mjs for the isolated .app");
const lab=await desktopLab();
try {
  const page=await lab.launch();
  const input=page.getByTestId("composer-input");
  const file=path.join(lab.root,"交通记录.txt");
  writeFileSync(file,"独立会话保留副本");
  await input.fill("未发送的笔记");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开未选目录的草稿",{exact:true}).click();
  await page.locator(".environment-trigger").filter({hasText:"选择文件夹"}).waitFor();
  assert.equal(await input.inputValue(),"");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("独立空间",{exact:true}).click();
  await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value==="未发送的笔记");
  assert(!existsSync(lab.chatRoot));
  await lab.app.evaluate(({dialog},fixture)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[fixture]});},file);
  await page.locator(".attach-button").click();
  await page.getByTestId("attach-files").click();
  await page.getByLabel("移除副本 交通记录.txt").waitFor();
  const [copy,...duplicates]=readdirSync(lab.chatRoot,{recursive:true,encoding:"utf8"}).filter(p=>p.endsWith("交通记录.txt"));
  assert(copy&&!duplicates.length);
  assert.equal(readFileSync(path.join(lab.chatRoot,copy),"utf8"),"独立会话保留副本");
  assert(!existsSync(lab.userData+"-Chat-dev"));
  await page.getByTestId("new-session").click();
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开草稿",{exact:false}).first().click();
  await page.getByLabel("移除副本 交通记录.txt").waitFor();
  assert.match(await input.inputValue(),/未发送的笔记/);
  assert.equal(readFileSync(file,"utf8"),"独立会话保留副本");
  assert.deepEqual(lab.errors,[]);
  assert.deepEqual(lab.events,[]);
  console.log("PASS packaged Chat / Code draft isolation, separate attachment directory and reopening a draft");
} finally {await lab.close();}
