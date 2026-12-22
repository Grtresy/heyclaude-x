import { _electron } from "playwright-core";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {CUSTOM_ROOT} from "../src/shared/connections";
async function run(){
 const data=path.join(os.homedir(),"Library/Application Support/heyClaude X");
 assert(!fs.lstatSync(path.join(data,"SingletonLock"),{throwIfNoEntry:false})&&!process.env.HEYCLAUDE_USER_DATA);
 const app=await _electron.launch({executablePath:path.join(os.homedir(),"Applications/heyClaude X.app/Contents/MacOS/heyClaude X"),args:["--hcx-test-hidden"],timeout:25000});
 try{
  const page=await app.firstWindow({timeout:20000});
  await page.waitForFunction(()=>!!window.heyclaude);
  await page.evaluate(()=>window.heyclaude.cancelAutoResume());
  const settings=await page.evaluate(()=>window.heyclaude.getSettings());
  const connection=settings.connections?.find(c=>c.id===settings.selectedConnectionId);
  assert(connection?.kind==="ssh"&&connection.host==="heyclaude"&&connection.preinstalledRoot===CUSTOM_ROOT&&connection.authMode==="claude-login");
  const initial=await page.evaluate(()=>window.heyclaude.personalMemory());
  assert(initial.enabled);
  const profile=initial.autoSince?initial:await page.evaluate(p=>window.heyclaude.personalMemory({...p,autoSince:Date.now()}),initial);
  console.log("enabled projects",profile.autoProjects?.length,"status",profile.learning);
  assert(profile.autoSince&&profile.autoProjects?.length===8);
  if(process.argv[2]==="status"){
    await page.locator('button[aria-label="设置"]').click();
    await page.getByRole("tab",{name:"记忆",exact:true}).click();
    const panel=page.locator("#settings-panel .personal-editor");
    await panel.locator(":scope > summary").click();
    assert(await panel.getByRole("checkbox",{name:/自动归纳/}).isChecked());
    console.log("restart confirmed",profile.items.length,profile.pending?.length);return;
  }
  assert(process.argv[2]==="check"&&!profile.learning?.waiting);
  const text="请长期记住，我希望以后自动归纳个人画像时明确的直接更新，存疑的先让我确认。只需简短回复，不要调用工具。";
  await page.evaluate(async({owner,text})=>{
    const api=window.heyclaude;
    await api.startChat(await api.prepareChat(owner,undefined,undefined,true),crypto.randomUUID(),
      {text,model:"opus",mode:"ask",effort:null});
  },{owner:connection.id,text});
  let id="",done=false;
  for(let i=0;i<150;i++){
    await page.waitForTimeout(2000);
    const state=await page.evaluate(async text=>{
      const api=window.heyclaude,p=await api.personalMemory(),v=await api.getView();
      return {id:v.meta?.id,finished:v.items.some(i=>i.kind==="user"&&i.text===text)&&v.items.some(i=>i.kind==="turn"&&i.subtype==="success"),
        status:v.status,model:v.meta?.model,items:p.items.length,pending:p.pending?.length,
        hit:p.items.some(t=>t.includes("存疑")&&t.includes("确认")),queue:p.learning};
    },text);
    if(!i||i%15===0||state.queue?.last)console.log({...state,id:!!state.id});
    if(state.finished&&state.id)id=state.id;
    if(state.finished&&!state.queue?.waiting&&state.queue?.last&&state.queue.last>(profile.learning?.last??0)){
      done=state.hit;
      break;
    }
    if(state.finished&&i>20&&!state.queue?.waiting)break;
  }
  if(id)await page.evaluate(({owner,id})=>window.heyclaude.disconnectSession(id,owner),{owner:connection.id,id});
  assert(done);
 }finally{await app.close();}
}
run().catch(e=>{console.error(e.name,e.message?.slice(0,140),e.stack?.split("\n").filter((s:string)=>s.startsWith("    at ")).slice(0,2));process.exitCode=1;});
