import assert from "node:assert/strict";
import {desktopLab} from "./fixtures/desktop-lab";
import {DRAFT_MAX_CHARS} from "../src/shared/draft-limits";

const lab=await desktopLab();
const t=(name:string)=>lab.page.getByTestId(name);
const input=()=>t("composer-input");
const prior="应完整保存的原稿🌍";
const expect=async()=>{
  await lab.page.locator(".composer img").first().waitFor({timeout:5000});
  assert.equal(await input().inputValue(),prior);
  assert.equal(await lab.page.locator(".composer img").count(),1);
};
try{
  await lab.launch();
  await input().fill(prior);
  await lab.page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles({
    name:"one.png",mimeType:"image/png",
    buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"),
  });
  await expect();
  await input().fill("字".repeat(DRAFT_MAX_CHARS-1)+"🌍结尾");
  await lab.page.getByText(/这次输入过长/).waitFor({timeout:3000});
  await expect();
  await lab.page.getByLabel("工作文件夹",{exact:true}).click();
  await lab.page.getByText("打开未选目录的草稿",{exact:true}).click();
  await input().waitFor();
  assert.equal(await input().inputValue(),"");
  await lab.page.getByLabel("工作文件夹",{exact:true}).click();
  await lab.page.getByText("独立空间",{exact:true}).click();
  await expect();
  await lab.app.close();
  await lab.launch();
  await expect();
  assert(!lab.events.some(m=>m.type==="user_message"));
  console.log("PASS over-limit text with a split emoji is rejected before changing the prior draft and its image, across navigation and restart");
}finally{await lab.close();}
