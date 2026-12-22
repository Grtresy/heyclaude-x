import assert from "node:assert/strict";
import path from "node:path";
import {readFileSync,writeFileSync} from "node:fs";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const t=(name:string)=>lab.page.getByTestId(name);
const input=()=>t("composer-input");
const storage=path.join(lab.userData,"servers","local");
const wait=async(test:()=>Promise<boolean>|boolean,reason:string)=>{
  for(let i=0;i<150;i++){
    if(await test())return;
    await lab.page.waitForTimeout(45);
  }
  throw Error(reason);
};
const find=(value:string)=>{
  try {
    const data=JSON.parse(readFileSync(path.join(storage,"drafts.json"),"utf8"));
    return (Object.values(data.drafts) as {text:string;images?:string}[]).find(v=>v.text===value);
  } catch{return;}
};
const attach=async(text:string)=>{
  await input().fill(text);
  await lab.page.locator('input[type="file"][accept*="image/png"]').first()
    .setInputFiles({name:"dot.png",mimeType:"image/png",buffer:png});
  await wait(()=>!!find(text)?.images,"image not written");
  const file=path.join(storage,"draft-images",find(text)!.images!);
  const original=readFileSync(file);
  writeFileSync(file,"unreadable");
  return ()=>writeFileSync(file,original);
};
const expect=async(text:string,picture=false)=>{
  await input().waitFor();
  await wait(async()=>await input().inputValue()===text&&await lab.page.locator(".composer img").count()===(picture?1:0),"missing draft "+text);
};
lab.mock.capabilities={userImages:true};
try {
  const page=await lab.launch();
  const chat=await attach("原 Chat");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开未选目录的草稿",{exact:true}).click();
  await expect("");
  const code=await attach("原 Code");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("独立空间",{exact:true}).click();
  await t("fresh-draft").click();
  await expect("");
  await input().fill("新 Chat");
  await wait(()=>!!find("新 Chat"),"new chat not saved");
  chat();
  await page.getByRole("button",{name:"工作文件夹"}).click();
  await page.getByText("打开草稿",{exact:false}).first().click();
  await expect("原 Chat",true);
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("打开未选目录的草稿",{exact:true}).click();
  await t("fresh-draft").click();
  await expect("");
  await input().fill("新 Code");
  await wait(()=>!!find("新 Code"),"new code not saved");
  code();
  await t("cycle-welcome").click();
  await expect("原 Code",true);
  await t("cycle-welcome").click();
  await expect("新 Code");
  assert(!lab.events.some(e=>e.type==="user_message"));
  console.log("PASS preserved sole unreadable Chat and Code, independently resumed both originals");
  await page.getByLabel("工作文件夹",{exact:true}).click();
  await page.getByText("独立空间",{exact:true}).click();
  await input().waitFor();
  await input().press("Enter");
  await page.waitForFunction(async()=> (await window.heyclaude.getView()).status==="ready");
  const id=await page.evaluate(async()=> (await window.heyclaude.getView()).meta!.id);
  const restore=await attach("原会话跟进");
  await page.evaluate(()=>window.heyclaude.showStart());
  await page.locator(".welcome").waitFor();
  await page.evaluate(id=>window.heyclaude.openSession(id),id);
  await t("fresh-draft").click();
  await expect("");
  await input().fill("新会话跟进");
  await wait(()=>!!find("新会话跟进"),"second reply not saved");
  restore();
  await t("cycle-reply").click();
  await expect("原会话跟进",true);
  await t("cycle-reply").click();
  await expect("新会话跟进");
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,1);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS sole unreadable reply retained alongside fresh input without replay");
} finally {await lab.close();}
