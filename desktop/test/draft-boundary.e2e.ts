import assert from "node:assert/strict";
import path from "node:path";
import {readFileSync,readdirSync} from "node:fs";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
const pixel="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const storage=path.join(lab.userData,"servers","local");
type Entry={text:string;images?:string;memoryOff?:boolean;code?:{workspace:string;options:{memoryOff?:boolean}}};
const drafts=()=>JSON.parse(readFileSync(path.join(storage,"drafts.json"),"utf8")).drafts as Record<string,Entry>;
const all=()=>Object.values(drafts());
function off(text:string) {
  const entry=Object.entries(drafts()).find(([,v])=>v.text===text);
  if(!entry)return false;
  const [key,row]=entry;
  if(row.code)return row.memoryOff===true&&row.code.options.memoryOff===true;
  const file=JSON.parse(readFileSync(path.join(storage,"chat-workspaces.json"),"utf8"));
  return file.rows.some((r:{draftId:string;options?:{memoryOff?:boolean}})=>key==="chat:"+r.draftId&&r.options?.memoryOff);
}
const row=(text:string)=>all().find(r=>r.text===text);
const wait=async(f:()=>boolean)=>{
  for(let n=0;n<100;n++){
    if(f())return;
    await lab.page.waitForTimeout(35);
  }
  assert(f(),"draft store did not settle");
};
lab.mock.capabilities={userImages:true,userMessageIds:true};
lab.mock.onFrame=m=>m.type==="user_message";
try{
  const page=await lab.launch();
  const input=()=>page.getByTestId("composer-input");
  const switchTo=(selectedConnectionId:string)=>page.evaluate(id=>window.heyclaude.saveSettings({selectedConnectionId:id}),selectedConnectionId);
  await page.evaluate(async()=>{
    const api=window.heyclaude;
    const [p]=(await api.getSettings()).connections!;
    await api.saveSettings({connections:[p,{...p,id:"other",name:"副本",token:"lab",apiKey:"mock"}],selectedConnectionId:"local",maxRunning:1});
  });
  await input().fill("保留名额");
  await input().press("Enter");
  await page.waitForFunction(async()=> (await window.heyclaude.getView()).status==="busy");
  for(const kind of ["code","chat"])for(const remove of [true,false])for(const before of [true,false]){
    const name=[kind,remove?"delete":"switch",before?"early":"late"].join("-");
    const meta=await page.evaluate(async({kind,name,folder,pixel})=>{
      const api=window.heyclaude;
      const first={text:"first-"+name,mode:"ask" as const,model:"",effort:null,
        images:[Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))]};
      if(kind==="chat")await api.startChat(await api.prepareChat("local",undefined,undefined,true),crypto.randomUUID(),first);
      else await api.newSession(folder,"local",first);
      return (await api.getView()).meta!;
    },{kind,name,folder:lab.code,pixel});
    await page.locator(".queued-turn .link").waitFor();
    await input().waitFor();
    if(before){
      await input().fill("old-"+name);
      await page.locator('input[type="file"][accept*="image/png"]').first()
        .setInputFiles({name:"dot.png",mimeType:"image/png",buffer:Buffer.from(pixel,"base64")});
      await wait(()=>!!drafts()[meta.id]?.images);
    }
    await page.evaluate(id=>window.heyclaude.disableConversationMemory(id,"local"),meta.id);
    assert(off("first-"+name),"the parked draft must opt out before rollback");
    // A single JS job changes the last line and triggers main-process rollback before the debounce can fire.
    await input().evaluate(async(el,{id,name,remove})=>{
      const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!;
      setter.call(el,"last-"+name);
      el.dispatchEvent(new Event("input",{bubbles:true}));
      if(remove)await window.heyclaude.deleteSession(id);
      else await window.heyclaude.saveSettings({selectedConnectionId:"other"});
    },{id:meta.id,name,remove});
    await page.locator(".queued-turn .link").waitFor({state:"hidden"});
    await input().waitFor();
    await page.waitForTimeout(370);
    if(!remove)await switchTo("local");
    assert(!drafts()[meta.id]&&!drafts()[meta.localId!],"orphaned session draft "+name);
    assert(!row("old-"+name));
    if(remove)assert(!JSON.stringify(drafts()).includes(name),"deleted draft returned "+name);
    else {
      const first=row("first-"+name),follow=row("last-"+name);
      assert(first?.images&&follow,"lost late input "+name);
      assert.equal(!!follow.images,before);
      assert.equal(!!follow.code,kind==="code");
      assert(off(first.text)&&off(follow.text),"rollback lost memory opt-out "+name);
      if(before)assert.equal(JSON.parse(readFileSync(path.join(storage,"draft-images",follow.images!),"utf8")).images[0],pixel);
    }
    console.log("PASS",name);
  }
  await lab.app.close();
  await lab.launch();
  assert.equal(all().filter(r=>r.text.includes("-switch-")).length,8);
  assert(all().filter(r=>r.text.includes("-switch-")).every(r=>off(r.text)));
  assert(!JSON.stringify(drafts()).includes("-delete-"));
  assert.equal(readdirSync(path.join(storage,"draft-images")).length,6);
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,1);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS both surfaces, restart, no deleted attachments or additional sends");
} catch(error){
  console.error(await lab.page.locator("body").innerText().catch(()=>""));
  throw error;
} finally {await lab.close();}
