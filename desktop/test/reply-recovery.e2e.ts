import assert from "node:assert/strict";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
lab.mock.capabilities={userImages:true};
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const t=(name:string)=>lab.page.getByTestId(name);
const view=()=>lab.page.evaluate(()=>window.heyclaude.getView());
const input=()=>t("composer-input");
const prompts=()=>lab.events.filter(m=>m.type==="user_message");
const wait=async(test:()=>Promise<boolean>,reason:string)=>{
  for(let i=0;i<100;i++){
    if(await test())return;
    await lab.page.waitForTimeout(55);
  }
  throw Error(reason);
};
const fill=async(text:string,images=0)=>{
  await input().fill(text);
  if(images){
    await lab.page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles(
      Array.from({length:images},(_,i)=>({name:i+".png",mimeType:"image/png",buffer:png})));
  }
  await expectDraft(text,images);
};
const expectDraft=async(text:string,count:number)=>{
  await wait(async()=>await input().count()>0&&await input().inputValue()===text&&await lab.page.locator(".composer img").count()===count,
    "wrong draft "+text);
};
let hello:((accept:boolean)=>void)|undefined;
let delay=false;
lab.mock.onFrame=(m,send)=>{
  if(!delay||m.type!=="hello"||!m.resumeTranscript)return false;
  const sessionId=m.resumeTranscript.sessionId;
  hello=accept=>send(accept?{type:"ready",sessionId,model:"Sonnet",secret:"fixture",nativeAuto:false,
    capabilities:lab.mock.capabilities,resumed:"transcript"}:{type:"error",fatal:true,message:"测试握手拒绝"});
  return true;
};
try {
  await lab.launch();
  await fill("作为原会话");
  await input().press("Enter");
  await wait(async()=>prompts().length===1&&(await view()).status==="ready","first answer not ready");
  const {id,connectionId:owner}=(await view()).meta!;
  const reopen=async()=>{
    if((await view()).live)await lab.page.evaluate(([id,owner])=>window.heyclaude.disconnectSession(id,owner),[id,owner!]);
    await lab.page.evaluate(()=>window.heyclaude.showStart());
    await lab.page.locator(".welcome").waitFor();
    delay=true;hello=undefined;
    await lab.page.evaluate(id=>window.heyclaude.openSession(id),id);
    await t("resuming").waitFor();
    await wait(async()=>!!hello,"no delayed resume");
  };
  const submit=async(text:string)=>{
    await expectDraft(text,1);
    await input().press("Enter");
    await expectDraft("",0);
    assert.equal(prompts().length,1);
  };
  await fill("先提交的图文",1);
  await reopen();
  await submit("先提交的图文");
  await fill("随后写的另一份",2);
  hello!(false);
  await t("continue-session").waitFor();
  delay=false;
  await lab.app.close();
  await lab.launch();
  if(!(await view()).meta)await lab.page.evaluate(id=>window.heyclaude.openSession(id),id);
  await wait(async()=>!!(await view()).live,"cannot reopen the original session");
  await expectDraft("随后写的另一份",2);
  await t("cycle-reply").click();
  await expectDraft("先提交的图文",1);
  await lab.shot("reply-recovery",true);
  await t("cycle-reply").click();
  await expectDraft("随后写的另一份",2);
  assert.equal(prompts().length,1);
  console.log("PASS no replay after failed handshake and restart; the image drafts remain independently editable");
  // Clear this draft and switch back. Opening the only remaining draft should remove the switch.
  await input().fill("");
  for(let i=0;i<2;i++)await lab.page.locator(".attachment-remove").last().click();
  await t("cycle-reply").click();
  await expectDraft("先提交的图文",1);
  assert.equal(await t("cycle-reply").count(),0);
  await reopen();
  await expectDraft("先提交的图文",1);
  await input().press("Enter");
  await expectDraft("",0);
  await lab.page.evaluate(()=>window.heyclaude.cancelAutoResume());
  await t("continue-session").waitFor();
  await reopen();
  await expectDraft("先提交的图文",1);
  await input().press("Enter");
  await expectDraft("",0);
  lab.mock.capabilities={userImages:false};
  hello!(true);
  await wait(async()=>!!(await t("cycle-reply").count())||await input().inputValue()==="先提交的图文","message not retained");
  if(await t("cycle-reply").count())await t("cycle-reply").click();
  await expectDraft("先提交的图文",1);
  assert.equal(prompts().length,1);
  await input().press("Enter");
  await lab.page.getByText(/当前服务器不支持带图消息，未发送/).waitFor();
  await expectDraft("先提交的图文",1);
  assert.equal(prompts().length,1);
  console.log("PASS an incompatible server cannot split a pending message into text alone");
  lab.mock.capabilities={userImages:true};
  await reopen();
  await expectDraft("先提交的图文",1);
  await input().press("Enter");
  await expectDraft("",0);
  await fill("握手中继续写");
  hello!(true);
  await wait(async()=>prompts().length>1&&(await view()).status==="ready","not delivered after retry");
  assert.equal(prompts().length,2);
  assert.equal(prompts()[1].text,"先提交的图文");
  assert.equal(prompts()[1].content?.length,1);
  await expectDraft("握手中继续写",0);
  assert.equal(await t("cycle-reply").count(),0);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS cancellation, retry once and successful admission without touching the following draft");
} catch(e) {
  console.error((await lab.page.locator("body").innerText()).slice(-420),lab.errors);
  throw e;
} finally {await lab.close();}
