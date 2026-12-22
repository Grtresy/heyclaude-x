import assert from "node:assert/strict";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
const t=(id:string)=>lab.page.getByTestId(id);
const input=()=>t("composer-input");
const row=(text:string)=>lab.page.locator(".session-row").filter({hasText:text});
const wait=async(f:()=>Promise<boolean>,why:string)=>{
  for(let i=0;i<100;i++){
    if(await f())return;
    await lab.page.waitForTimeout(40);
  }
  throw Error(why);
};
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const attach=async()=>{
  await lab.page.locator('input[type="file"][accept*="image/png"]').first()
    .setInputFiles({name:"dot.png",mimeType:"image/png",buffer:png});
  await lab.page.locator(".composer img").first().waitFor();
};
const expectDraft=async(text:string,images:number)=>{
  await wait(async()=>!!await input().count()&&await input().inputValue()===text&&await lab.page.locator(".composer img").count()===images,
    "missing draft "+text);
};
const sent=()=>lab.events.filter(m=>m.type==="user_message");
const view=()=>lab.page.evaluate(()=>window.heyclaude.getView());
lab.mock.capabilities={userImages:true};
try{
  const launch=async()=>{
    await lab.launch();
    await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
    },lab.code);
  };
  await launch();
  await t("projects").click();
  await t("add-project").click();
  await lab.page.getByLabel("项目名称").fill("工作站 · 行程");
  await t("confirm-project").click();
  await t("open-project").click();
  const old="第一条 Code 备忘";
  await lab.page.getByLabel("工作文件夹",{exact:true}).click();
  await t("draft-memory").click();
  await t("mode-menu").click();
  await t("mode-plan").click();
  await input().fill(old);
  await attach();
  let reject:(()=>void)|undefined;
  lab.mock.onFrame=(m,send)=>{
    if(m.type!=="hello")return false;
    reject=()=>send({type:"error",fatal:true,message:"测试连接失败"});
    return true;
  };
  await input().press("Enter");
  await row(old).waitFor();
  await wait(async()=>!!reject,"not connecting");
  await t("new-session").click();
  await lab.page.locator(".environment-trigger").filter({hasText:"独立空间"}).waitFor();
  reject!();
  await row(old).locator(".start-failed").waitFor();
  await lab.app.close();
  lab.mock.onFrame=()=>false;
  await launch();
  await row(old).locator(".start-failed").waitFor();
  const profile=(await lab.page.evaluate(()=>window.heyclaude.getSettings())).connections![0];
  const change=(url:string)=>lab.page.evaluate(({profile,url})=>window.heyclaude.saveSettings({
    connections:[{...profile,apiBaseUrl:url,apiKey:"demo",token:"lab"}],selectedConnectionId:profile.id
  }),{profile,url});
  await change(profile.apiBaseUrl+"/other");
  await row(old).waitFor({state:"hidden"});
  await change(profile.apiBaseUrl!);
  await row(old).waitFor();
  assert.equal(sent().length,0);
  console.log("PASS failed Code start survives restart; hidden on a changed endpoint, no automatic delivery");
  await t("projects").click();
  await t("open-project").click();
  await expectDraft("",0);
  const newer="还在编辑的同一项目";
  await input().fill(newer);
  await row(old).click();
  await expectDraft(old,1);
  await row(newer).locator(".start-failed").waitFor();
  assert.match(await t("mode-menu").innerText(),/计划/);
  await lab.page.locator(".memory-caption").waitFor();
  await lab.shot("code-start",true);
  assert.equal(sent().length,0);
  await input().press("Enter");
  await wait(async()=>sent().length===1&&(await view()).status==="ready","no explicit retry");
  const meta=(await view()).meta!;
  assert(meta.memoryOff&&meta.projectId&&meta.surface==="code"&&meta.workspace===lab.code);
  assert.equal(sent()[0].text,old);
  assert.equal(sent()[0].content?.length,1);
  await row(newer).click();
  await expectDraft(newer,0);
  await lab.app.close();
  await launch();
  assert.equal((await lab.page.evaluate(()=>window.heyclaude.listSessions())).filter(s=>s.startError).length,0);
  assert.equal(sent().length,1);
  console.log("PASS unsaved adjacent editor retained, image and project restored, opt-out and plan mode, one explicit retry");
  await lab.page.evaluate(async()=>{
    await window.heyclaude.saveSettings({maxRunning:1});
    await window.heyclaude.showStart();
  });
  await t("new-session").click();
  await lab.page.locator(".environment-trigger").filter({hasText:"独立空间"}).waitFor();
  lab.mock.onFrame=m=>m.type==="user_message"&&m.text==="占用运行名额";
  await input().fill("占用运行名额");
  await input().press("Enter");
  await wait(async()=>sent().length===2&&(await view()).status==="busy","no active turn");
  await t("projects").click();
  await t("open-project").click();
  const queued="已取消的第一条",next="排队时的后续草稿";
  await lab.page.getByLabel("工作文件夹",{exact:true}).click();
  if(await t("draft-memory").getAttribute("aria-pressed")==="false")await t("draft-memory").click();
  else await input().click();
  await lab.page.locator(".memory-caption").waitFor();
  await input().fill(queued);
  await attach();
  await input().press("Enter");
  const cancel=lab.page.locator(".queued-turn .link");
  await cancel.waitFor();
  await input().fill(next);
  await attach();
  const parked=(await view()).meta!;
  await wait(async()=>lab.page.evaluate(async({id,next})=>{
    const d=await window.heyclaude.readComposerDraft(id,"local");
    return d.text===next&&d.images.length===1;
  },{id:parked.id,next}),"follow-up not saved before cancellation");
  await cancel.click();
  await expectDraft(queued,1);
  await row(next).locator(".start-failed").waitFor();
  await row(next).click();
  await expectDraft(next,1);
  await lab.page.locator(".memory-caption").waitFor();
  assert.equal(sent().length,2);
  const discard=lab.page.getByRole("button",{name:"管理会话："+queued,exact:true});
  await discard.click();
  await lab.page.getByRole("menuitem",{name:"丢弃这条消息"}).click();
  await row(queued).waitFor({state:"hidden"});
  await lab.app.close();
  await launch();
  assert.equal((await lab.page.evaluate(()=>window.heyclaude.listSessions())).filter(s=>s.startError).length,0);
  assert.equal(sent().length,2);
  await t("projects").click();
  await t("open-project").click();
  await expectDraft(next,1);
  await lab.page.locator(".memory-caption").waitFor();
  console.log("PASS queued first Code turn and image draft, cancel and discard only the chosen one, opt-out survives restart");
  assert.deepEqual(lab.errors,[]);
}catch(e){
  console.error((await lab.page.locator("body").innerText()).slice(-500),lab.errors);
  throw e;
}finally{await lab.close();}
