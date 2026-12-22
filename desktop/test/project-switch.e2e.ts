import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

// The mock leaves a second session busy. No traffic outside the temporary local stack.
const lab=await desktopLab();
lab.mock.capabilities={userImages:true,userMessageIds:true};
lab.mock.onFrame=(m,send)=>{
  if(m.type!=="user_message")return false;
  send({type:"user_message_status",id:m.id,state:"delivered"});
  if(m.text!=="占用名额")send({type:"turn_end",subtype:"success"});
  return true;
};
try {
  const page=await lab.launch();
  const t=(id:string)=>lab.page.getByTestId(id);
  const view=()=>page.evaluate(()=>window.heyclaude.getView());
  const enter=async (text:string)=>{
    await t("composer-input").fill(text);
    await t("composer-input").press("Enter");
  };
  const ready=async(text:string)=>{
    for(let i=0;i<80;i++){
      const v=await view();
      if(v.meta?.title===text&&v.items.some(i=>i.kind==="user"&&i.delivery==="delivered"))return v.meta;
      await page.waitForTimeout(50);
    }
    throw Error("missing prompt");
  };
  const other="temporary";
  await page.evaluate(async id=>{
    const api=window.heyclaude;
    const [p]=(await api.getSettings()).connections!;
    await api.saveSettings({connections:[p,{...p,id,name:"第二台",token:"lab",apiKey:"mock"}],selectedConnectionId:p.id,maxRunning:1});
  },other);
  await enter("后续还要写");
  const first=await ready("后续还要写");
  await t("new-session").click();
  await page.getByLabel("工作文件夹",{exact:true}).waitFor();
  await enter("占用名额");
  const busy=await ready("占用名额");
  await page.evaluate(id=>window.heyclaude.openSession(id),first.id);
  await page.locator(".session-row").filter({hasText:"后续还要写"}).waitFor();
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles({name:"dot.png",mimeType:"image/png",buffer:png});
  await page.locator(".composer img").first().waitFor();
  await t("send").click();
  await page.locator(".queued-turn .link").waitFor();
  const readDrafts=()=>page.evaluate(async()=>{
    const api=window.heyclaude;
    const draft=await api.prepareChat("local");
    const keys=[draft.draftId,...(draft.others??[]).map(r=>r.id)];
    return Promise.all(keys.map(async id=>{
      const key="chat:"+id;
      const {text,images}=await api.readComposerDraft(key,"local");
      return {text,images:images.map(i=>Array.from(i))};
    }));
  });

  const storedReplies=()=>{
    const root=path.join(lab.userData,"servers","local");
    const {drafts}=JSON.parse(readFileSync(path.join(root,"drafts.json"),"utf8"));
    return Object.entries<{text:string;images?:string}>(drafts).filter(([k])=>k.startsWith("reply:")).map(([,r])=>{
      const raw:string[]=r.images?JSON.parse(readFileSync(path.join(root,"draft-images",r.images),"utf8")).images:[];
      return {text:r.text,images:raw.map(s=>Buffer.from(s,"base64"))};
    });
  };
  const cancel=page.locator(".queued-turn .link");
  await cancel.click();
  await page.locator(".composer img").first().waitFor();
  let cleaned=false;
  for(let i=0;i<60;i++){
    const inSession=await page.evaluate(async id=>(await window.heyclaude.readComposerDraft(id,"local")).images,first.id);
    if(inSession.length===1&&Buffer.from(inSession[0]).equals(png)&&!storedReplies().length&&!(await readDrafts()).some(d=>d.images.length)){cleaned=true;break;}
    await page.waitForTimeout(50);
  }
  assert(cleaned,"successful recovery should retire the backup");
  await t("send").click();
  await cancel.waitFor();
  await page.locator('input[type="file"][accept*="image/png"]').first().setInputFiles(Array.from({length:4},(_,i)=>({name:i+".png",mimeType:"image/png",buffer:png})));
  await page.locator(".composer img").nth(3).waitFor();
  await t("composer-input").fill("后写的另一条");
  await cancel.click();
  await page.getByText(/图片未能全部放回输入框/).first().waitFor();
  assert.equal(await page.locator(".composer img").count(),4);
  assert.equal(await t("composer-input").inputValue(),"后写的另一条");
  await t("cycle-reply").waitFor();
  const backups=storedReplies();
  assert(!(await readDrafts()).some(d=>d.images.length));
  assert.equal(backups.length,1);
  assert.equal(backups[0].images.length,1);
  assert(Buffer.from(backups[0].images[0]).equals(png));
  await t("send").click();
  await cancel.waitFor();
  await t("composer-input").fill("后写的另一条");
  await t("new-session").click();
  await page.getByLabel("工作文件夹",{exact:true}).waitFor();
  await enter("另一条被排队的首条");
  await page.locator(".queued-turn .link").waitFor();
  const parked=(await view()).meta!.id;
  const choose=(id:string)=>page.evaluate(selectedConnectionId=>window.heyclaude.saveSettings({selectedConnectionId}),id);
  await choose(other);
  await page.getByLabel("工作文件夹",{exact:true}).waitFor();
  lab.sockets.get(busy.id)!.send(JSON.stringify({type:"turn_end",subtype:"success"}));
  const away=await page.evaluate(()=>window.heyclaude.prepareChat("temporary"));
  assert(!away.others?.length);
  await choose("local");
  const drafts=await readDrafts();
  assert(drafts.some(d=>d.text==="另一条被排队的首条"));
  assert(!drafts.some(d=>d.images.length));
  assert(storedReplies().some(d=>!d.text&&d.images.length===1&&d.images[0].equals(png)));
  assert(storedReplies().some(d=>d.text==="后写的另一条"&&d.images.length===4));
  assert.equal(await page.evaluate(async id=>(await window.heyclaude.readComposerDraft(id,"local")).text,first.id),"后写的另一条");
  assert(!(await page.evaluate(()=>window.heyclaude.listSessions())).some(s=>s.id===parked));
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,2);
  await lab.app.close();
  await lab.launch();
  const saved=await lab.page.evaluate(async()=>{
    const api=window.heyclaude;
    const draft=await api.prepareChat("local");
    return Promise.all([draft.draftId,...(draft.others??[]).map(d=>d.id)].map(async id=>(await api.readComposerDraft("chat:"+id,"local")).images));
  });
  assert.equal(saved.flat().length,0);
  assert.equal(storedReplies().flatMap(d=>d.images).length,5);
  assert(storedReplies().every(d=>d.images.every(i=>i.equals(png))));
  await lab.page.evaluate(id=>window.heyclaude.openSession(id),first.id);
  await t("cycle-reply").waitFor();
  const counts=[];
  for(let i=0;i<2;i++){
    await t("cycle-reply").click();
    const images=lab.page.locator(".composer img");
    await images.first().waitFor();
    await lab.page.waitForFunction(n=>{
      const count=document.querySelectorAll(".composer img").length;
      return (count===1||count===4)&&count!==n;
    },counts.at(-1)??0);
    counts.push(await images.count());
  }
  assert.deepEqual(counts.sort(),[1,4]);
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,2);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS change selection then restart, picture-only prompt, simultaneous draft, parked first Chat. No unintended send.");
} catch(e) {
  console.error(await lab.page.locator("body").innerText().catch(()=>""));
  throw e;
} finally {await lab.close();}
