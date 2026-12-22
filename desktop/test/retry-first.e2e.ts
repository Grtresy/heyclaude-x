import assert from "node:assert/strict";
import {desktopLab} from "./fixtures/desktop-lab";

for(const edited of [false,true]){
  const lab=await desktopLab();
  const modes:string[]=[];
  lab.mock.capabilities={userImages:true,assistantSurfaceV1:true,contextV1:true,projectReadV1:true,cancel:true,userMessageStatus:true};
  lab.mock.onFrame=(m,send)=>{
    if(m.type!=="hello")return false;
    modes.push(m.mode??"");
    if(modes.length!==1)return false;
    send({type:"error",code:"memory_low",fatal:true,message:"Low memory.",
      memory:{available:180*1024**2,needed:650*1024**2,limit:2*1024**3}});
    return true;
  };
  try{
    const page=await lab.launch(),t=(id:string)=>page.getByTestId(id);
    await lab.app.evaluate(({dialog},root)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
      dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
    },lab.code);
    await t("projects").click();
    await t("add-project").click();
    await page.getByLabel("项目名称").fill("模拟计划");
    await t("confirm-project").click();
    await page.getByTestId("settings-tab").click();
    await t("access-full").click();
    await page.locator('[data-testid="access-full"][aria-pressed="true"]').waitFor();
    await t("open-project").click();
    await t("mode-menu").click();
    await t("mode-acceptEdits").click();
    const text="最初一稿",next=edited?"经核对的新稿":text;
    const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
    await t("composer-input").fill(text);
    await page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles({name:"dot.png",mimeType:"image/png",buffer:png});
    await page.locator(".composer img").first().waitFor();
    await t("composer-input").press("Enter");
    const card=page.getByRole("region",{name:"服务器内存不足"});
    await card.waitFor({timeout:5000});
    await t("composer-input").fill(next);
    await t("mode-menu").click();
    await t("mode-ask").click();
    await page.getByLabel("工作文件夹",{exact:true}).click();
    await t("draft-memory").click();
    await page.locator(".memory-caption").waitFor();
    await card.getByRole("button",{name:"返回输入框"}).click({timeout:2000});
    await card.waitFor({state:"hidden"});
    assert.equal(await t("composer-input").inputValue(),next);
    assert.equal(await page.locator(".composer img").count(),1);
    assert.deepEqual(modes,["acceptEdits"]);
    assert(!lab.events.some(m=>m.type==="user_message"));
    await t("composer-input").press("Enter");
    // Session metadata can arrive before the mock has received the first user frame.
    await page.locator(".assistant-msg").filter({hasText:"已收到。"}).waitFor();
    assert.equal((await page.evaluate(()=>window.heyclaude.getView())).meta?.memoryOff,true);
    const messages=lab.events.filter(m=>m.type==="user_message");
    assert.deepEqual(modes,["acceptEdits","default"]);
    assert.equal(messages.length,1);
    assert.equal(messages[0].text,next);
    assert.equal(messages[0].content?.length,1);
    assert(!messages[0].contextV1&&!messages[0].projectReadGrant);
    console.log("PASS refused first Code handshake returns to current editor, opt-out, explicit mode and image",edited);
  }catch(e){
    await lab.shot("retry-first-error");
    throw e;
  }finally{await lab.close();}
}
