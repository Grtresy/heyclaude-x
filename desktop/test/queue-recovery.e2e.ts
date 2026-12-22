import assert from "node:assert/strict";
import {join} from "node:path";
import {readFileSync} from "node:fs";
import {desktopLab} from "./fixtures/desktop-lab";
import {draftWindow} from "./fixtures/composer";

for(const surface of ["code","chat"]){
  const lab=await desktopLab();
  const {t,input,prompts,view,wait,fill,expectDraft}=draftWindow(lab);
  lab.mock.capabilities={userImages:true};
  const held="请等一下";
  lab.mock.onFrame=m=>m.type==="user_message"&&m.text===held;
  const copies=()=>Object.keys(JSON.parse(readFileSync(join(lab.userData,"servers","local","drafts.json"),"utf8")).drafts)
    .filter(k=>k.startsWith("reply:")).length;
  const count=async(n:number)=>wait(async()=>await t("next-withdraw").count()===n&&copies()===n,"wrong queue size "+n);
  try {
    await lab.launch();
    await lab.app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});},lab.code);
    if(surface==="code"){
      await lab.page.getByLabel("工作文件夹",{exact:true}).click();
      await lab.page.getByText("选择其他文件夹…",{exact:true}).click();
      await lab.page.locator(".environment-trigger[title$=code]").waitFor();
    }
    if(surface==="code")await lab.page.getByLabel("工作文件夹",{exact:true}).waitFor();
    await fill(held);
    await input().press("Enter");
    await wait(async()=>prompts().length===1&&(await view()).status==="busy","first prompt not running");
    const {id}= (await view()).meta!;
    const enqueue=async(text:string,images:number,n=1)=>{
      await fill(text,images);
      await input().press("Enter");
      await expectDraft("",0);
      await count(n);
    };
    await enqueue("  待编辑  ",0);
    await t("next-withdraw").click();
    await expectDraft("  待编辑  ",0);
    await count(0);
    await enqueue("再次编辑",1);
    await t("next-withdraw").click();
    await expectDraft("再次编辑",1);
    await count(0);
    await input().press("Enter");
    await count(1);
    await t("next-delete").click();
    await count(0);
    await enqueue("",1);
    await enqueue("第二条",2,2);
    await fill("暂未排队",0);
    await lab.page.locator(".next-queue").waitFor();
    if(surface==="code")await lab.shot("queue",true);
    await lab.app.close();
    assert.equal(copies(),2);
    await lab.launch();
    if(!(await view()).meta)await lab.page.evaluate(id=>window.heyclaude.openSession(id),id);
    await input().or(t("continue-session")).first().waitFor();
    if(await t("continue-session").isVisible())await t("continue-session").click();
    await wait(async()=>!!(await view()).live,"cannot reopen original conversation");
    await expectDraft("暂未排队",0);
    await t("cycle-reply").click();
    await expectDraft("",1);
    await t("cycle-reply").click();
    await expectDraft("第二条",2);
    await t("cycle-reply").click();
    await expectDraft("暂未排队",0);
    assert.equal(prompts().length,1);
    assert.equal(await t("next-queue").count(),0);
    await lab.page.evaluate(id=>window.heyclaude.deleteSession(id),id);
    assert.equal(copies(),0);
    assert.deepEqual(lab.errors,[]);
    console.log("PASS",surface,"durable queue, text/image edit, discard, independent manual recovery, deletion without replay");
  } catch(e){
    console.error((await lab.page.locator("body").innerText().catch(()=>"")).slice(-460),lab.errors);
    throw e;
  } finally {await lab.close();}
}
