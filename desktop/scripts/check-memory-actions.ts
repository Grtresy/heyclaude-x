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
  assert(initial.autoSince);
  if(process.argv[2]==="remove-test"){
    const pending=initial.pending??[],keep=pending.filter(t=>!t.includes("柚子用🍊"));
    assert(pending.length===6&&keep.length===5);
    const after=await page.evaluate(p=>window.heyclaude.personalMemory(p),{...initial,pending:keep});
    assert(after.pending?.length===5&&after.items.length===14);return;
  }
  const owner=connection.id,stage=process.argv[2],mark="紫海星";
  assert(["write","read","clean"].includes(stage));
  let id="";
  async function ask(text:string){
   if(!id)await page.evaluate(async({owner,text})=>{
     const api=window.heyclaude;
     await api.startChat(await api.prepareChat(owner,undefined,undefined,true),crypto.randomUUID(),{text,model:"sonnet",mode:"ask",effort:null});
   },{owner,text});
   else await page.evaluate(t=>window.heyclaude.send(t,undefined,undefined,undefined,true),text);
   for(let n=0;n<200;n++){
    await page.waitForTimeout(600);
    const state=await page.evaluate(async({text,mark})=>{
      const api=window.heyclaude,v=await api.getView(),p=await api.personalMemory();
      const index=v.items.findLastIndex(i=>i.kind==="user"&&i.text===text);
      const u=v.items[index],end=v.items.at(-1);
      if(u?.kind!=="user"||end?.kind!=="turn"||!v.meta||v.status!=="ready")return;
      const frames=await api.memoryReplay(v.meta.id,u.id);
      const answer=v.items.slice(index).filter(i=>i.kind==="assistant").map(i=>i.text).join("");
      return {id:v.meta.id,status:end.subtype,model:v.meta.model,usage:end.usage,frames:frames.map(f=>f.kind),
       verified:frames.some(f=>f.kind==="ack"&&f.body.matched===true),enabled:frames.find(f=>f.kind==="send")?.body.actions,results:frames.filter(f=>f.kind==="learning").map(f=>f.body.outcome),
       delivered:u.delivery,personal:u.memoryReceipt?.personalCount,injected:JSON.stringify(frames.find(f=>f.kind==="send")?.body.context??{}).includes(mark),
       active:p.learning?.active,items:p.items.length,pending:p.pending?.length,found:p.items.some(t=>t.includes(mark)),updated:p.items.some(t=>t.includes(mark)&&t.includes("橙子")),answer:answer.includes("橙子")};
    },{text,mark});
    if(!state)continue;
    id=state.id;console.log({...state,id:!!state.id});
    assert(state.status==="success"&&state.delivered==="delivered");
    if(text.includes("彻底忘掉"))assert(!state.frames.includes("send")&&state.results.includes("saved"));
    else assert(state.verified&&state.enabled);
    await page.getByTestId("memory-replay").last().click({timeout:3000});
    await page.locator(".replay-dialog[open] section").first().waitFor({timeout:3000});
    await page.keyboard.press("Escape");
    return state;
   }
   throw Error("turn timeout");
  }
  try{
    if(stage==="write"){
      assert(!initial.items.some(t=>t.includes(mark)));
      assert(!(await ask("这次紫海星简报的标题只写柚子两个字，直接输出标题。")).found);
      assert((await ask("后面碰到这种情况就照这个来，作为我的通用偏好，确定长期使用。")).found);
      assert((await ask("把我的紫海星简报标题偏好改一下，今后标题只写橙子两个字。")).updated);
    }else{
      if(stage==="read"){
        const s=await ask("给我紫海星简报的标题，只写标题。");
        assert(s.injected&&s.answer);
        assert(!(await ask("请彻底忘掉我的紫海星简报标题偏好，以后不用它了。")).found);
      }else assert(!(await ask("只查看本轮个人记忆，有没有紫海星偏好？只答有或无。")).injected);
    }
  }finally{
   if(id)await page.evaluate(({id,owner})=>window.heyclaude.disconnectSession(id,owner),{id,owner});
   await page.evaluate(({model,effort})=>window.heyclaude.saveSettings({model,effort}),{model:settings.model,effort:settings.effort});
  }
 }finally{await app.close();}
}
run().catch(e=>{console.error(e.name,e.message?.slice(0,140),e.stack?.split("\n").filter((l:string)=>l.includes("check-memory-actions")).slice(0,2));process.exitCode=1;});
