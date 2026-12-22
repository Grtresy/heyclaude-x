// Both desktopLab modes use a private profile and synthetic attachments. No live server.
import {strict as assert} from "node:assert";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
try{
  const page=await lab.launch();
  const src=path.join(lab.root,"附件.bin");
  const data=randomBytes(4*1024**2);
  fs.writeFileSync(src,data);
  const cache=path.join(lab.userData,"attachment-cache-v1");
  const key=createHash("sha256").update(data).digest("hex");
  const paths=()=>fs.readdirSync(lab.chatRoot,{recursive:true,encoding:"utf8"})
    .filter(p=>p.endsWith("附件.bin")).map(p=>path.join(lab.chatRoot,p));
  await lab.app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},src);
  await page.locator(".attach-button").click();
  await page.getByTestId("attach-files").click();
  await page.getByLabel("移除副本 附件.bin").waitFor();
  const [first]=paths();
  assert(fs.existsSync(path.join(cache,key)),"file picker should use the attachment store");
  const id=randomUUID(),dir=path.join(lab.userData+"-test-inbox",id);
  fs.mkdirSync(dir,{recursive:true});
  execFileSync("python3",["-c",`import sys,zipfile
with zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:
 z.writestr("聊天记录.txt","离线附件测试")
 z.write(sys.argv[2],"附件.bin")`,path.join(dir,"1-转发.zip"),src]);
  await page.getByTestId("share-inbox").click();
  const box=page.locator("dialog.share-box");
  await box.getByText("离线附件测试").waitFor();
  await box.getByText("添加到草稿").click();
  await page.getByLabel("移除副本 分享记录-1").waitFor();
  const second=paths().find(p=>p!==first)!;
  assert(second);
  assert.notEqual(fs.statSync(first).ino,fs.statSync(second).ino);
  const tool=path.join(lab.root,"stats");
  execFileSync("/usr/bin/clang",["test/fixtures/apfs-stats.c","-o",tool]);
  const report=execFileSync(tool,[src,first,second,path.join(cache,key)],{encoding:"utf8"}).trim().split("\n");
  console.log("APFS source, picker, ZIP and cache",report);
  assert.equal(new Set(report).size,1);
  assert(report[0].startsWith("0 "));
  fs.writeFileSync(first,"changed");
  await page.getByTestId("share-inbox").click();
  page.once("dialog",d=>void d.accept());
  await box.getByText("清理附件缓存").click();
  await box.getByText("缓存已清理").waitFor();
  assert.deepEqual(fs.readdirSync(cache),[]);
  assert(fs.existsSync(path.join(dir,"1-转发.zip")));
  assert.deepEqual(fs.readFileSync(second),data);
  assert.deepEqual(fs.readFileSync(src),data);
  assert.deepEqual(lab.errors,[]);
  assert.deepEqual(lab.events,[]);
  console.log("PASS picker and ZIP share blocks, edits and clear stay isolated");
}finally{await lab.close();}
