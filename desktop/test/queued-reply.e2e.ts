import assert from "node:assert/strict";
import {existsSync,readFileSync} from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";
import {draftWindow} from "./fixtures/composer";
import {DRAFT_MAX_CHARS} from "../src/shared/draft-limits";

const lab=await desktopLab();
const {view,input,t,fill,expectDraft,wait,prompts}=draftWindow(lab);
const manifest=path.join(lab.userData,"servers","local","drafts.json");
const copies=()=>Object.entries<{text:string;images?:string}>(existsSync(manifest)?
  JSON.parse(readFileSync(manifest,"utf8")).drafts:{}).filter(([key])=>key.startsWith("reply:")).map(([,r])=>r);
const queued=()=>lab.page.locator(".queued-turn .link");
const running="保持名额";
lab.mock.capabilities={userImages:true};
lab.mock.onFrame=m=>m.type==="user_message"&&m.text===running;
try {
  await lab.launch();
  await lab.page.evaluate(()=>window.heyclaude.saveSettings({maxRunning:1}));
  await fill("接着聊");
  await input().press("Enter");
  await wait(async()=>prompts().length===1&&(await view()).status==="ready","initial session");
  const {id}= (await view()).meta!;
  await lab.page.evaluate(()=>window.heyclaude.showStart());
  await lab.page.locator(".welcome").waitFor();
  await fill(running);
  await input().press("Enter");
  await wait(async()=>prompts().length===2&&(await view()).status==="busy","second session");
  const open=async()=>{
    await lab.page.evaluate(id=>window.heyclaude.openSession(id),id);
    await input().or(t("continue-session")).first().waitFor();
    if(await t("continue-session").isVisible())await t("continue-session").click();
    await input().waitFor();
  };
  await open();
  const pending=async(text:string,images=0)=>{
    await fill(text,images);await input().press("Enter");
    await queued().waitFor();
    await expectDraft("",0);
    await wait(async()=>copies().some(c=>c.text===text&&!!c.images===!!images),"missing committed copy");
    assert.equal(prompts().length,2);
  };
  await pending("取消后继续改");
  await queued().click();
  await expectDraft("取消后继续改",0);
  await wait(async()=>!copies().length,"plain text cancellation left an old copy");
  const long="长".repeat(DRAFT_MAX_CHARS);
  await pending("不能被截掉的文字");
  await fill(long);
  await queued().click();
  await lab.page.getByText(/合并后超过草稿上限/).waitFor();
  await expectDraft(long,0);
  assert.equal(copies().length,1);
  await pending("待发图文",1);
  await fill("另外写的文字");
  await wait(async()=>JSON.parse(readFileSync(manifest,"utf8")).drafts[id]?.text==="另外写的文字","later draft");
  assert.equal(copies().length,2);
  // Only the isolated mock process. Skip normal quit hooks to test what was already durable.
  const closed=lab.app.waitForEvent("close",{timeout:9000});
  await lab.app.evaluate(({app})=>{setTimeout(()=>app.exit(0),100);});
  await closed;
  await lab.launch();
  if((await view()).meta?.id!==id)await open();
  await expectDraft("另外写的文字",0);
  const recovered=new Map<string,number>();
  for(let i=0;i<2;i++) {
    const old=await input().inputValue();
    await t("cycle-reply").click();
    await wait(async()=>!!await input().count()&&await input().inputValue()!==old&&!!await input().inputValue(),"recover next");
    const text=await input().inputValue();
    await expectDraft(text,text==="待发图文"?1:0);
    recovered.set(text,await lab.page.locator(".composer img").count());
  }
  assert.deepEqual(recovered,new Map([["待发图文",1],["不能被截掉的文字",0]]));
  assert.equal(prompts().length,2);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS ordinary queued text acknowledgement, over-limit independent drafts, abrupt exit with pictures and no automatic replay");
} finally {await lab.close();}
