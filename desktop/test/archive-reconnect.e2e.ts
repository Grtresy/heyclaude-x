import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";

const lab = await desktopLab();
try {
  const page = await lab.launch();
  async function wait(check:()=>Promise<boolean>,label:string) {
    for (let i=0;i<160;i++) {
      if (await check()) return;
      await page.waitForTimeout(40);
    }
    throw Error(label);
  }
  const input = page.getByTestId("composer-input");
  await input.fill("归档重连测试");
  await input.press("Enter");
  await wait(()=>page.evaluate(async()=> (await window.heyclaude.getView()).items.some(i=>i.kind==="turn")),"first turn");
  const meta = await page.evaluate(async()=> (await window.heyclaude.getView()).meta!);
  const archive = (archived=true,id=meta.id)=>page.evaluate(({id,archived})=>
    window.heyclaude.archiveSessions([id],archived),{id,archived});
  const open = ()=>page.evaluate(id=>window.heyclaude.openSession(id),meta.id);
  await page.evaluate(id=>window.heyclaude.disconnectSession(id,"local"),meta.id);
  let release: (()=>void)|undefined;
  const holdProbe: typeof lab.mock.onFrame=(m,send)=>{
    if(m.type!=="transcript_info") return false;
    release=()=>send({type:"transcript_info",sessionId:m.sessionId,available:true});
    return true;
  };
  const reconnect=async()=>{
    lab.mock.onFrame=holdProbe;
    await open();
    await wait(()=>page.evaluate(async()=>!!(await window.heyclaude.getView()).autoResuming),"reconnect");
    for(let i=0;!release && i<100;i++) await page.waitForTimeout(25);
    assert(release,"expected a transcript probe");
    return release;
  };
  await reconnect();
  await page.locator(".session-entry.active .session-menu-toggle").click();
  await page.getByTestId("archive-session").click();
  await wait(()=>page.evaluate(async id=>(await window.heyclaude.listSessions()).some(s=>s.id===id && !!s.archivedAt),meta.id),"archived");
  assert.equal(await page.evaluate(async()=> (await window.heyclaude.getView()).meta),null);
  assert.equal((await archive(false)).changed,1);
  assert.match((await archive(true,"missing-session")).reasons[0].message,/找不到/);
  console.log("PASS one click archives while checking availability, restore and missing record");
  let ready: (()=>void)|undefined;
  lab.mock.onFrame=(m,send)=>{
    if(m.type!=="hello" || !m.resumeTranscript) return false;
    ready=()=>send({type:"ready",sessionId:meta.id,model:"Sonnet",secret:"fixture",nativeAuto:false,resumed:"transcript"});
    return true;
  };
  await open();
  await wait(async()=>!!ready,"handshake");
  assert.equal((await archive()).changed,1);
  const closed=()=>lab.events.filter(e=>e.type==="close_session").length;
  const before=closed();
  ready!();
  await wait(async()=>closed()>before,"late connection closed");
  assert.equal(await page.evaluate(async()=> (await window.heyclaude.getView()).meta),null);
  assert.equal((await archive(false)).changed,1);
  console.log("PASS late handshake cannot overwrite the archive");
  release=undefined;
  const allowResume=await reconnect();
  await page.evaluate(id=>window.heyclaude.send("正在等重连",undefined,id,undefined,true),meta.localId);
  assert.match((await archive()).reasons[0].message,/等待发送/);
  lab.mock.onFrame=m=>m.type==="user_message";
  allowResume();
  await wait(()=>page.evaluate(async()=> (await window.heyclaude.getView()).status==="busy"),"busy");
  assert.match((await archive()).reasons[0].message,/执行任务/);
  const socket=lab.sockets.get(meta.id)!;
  socket.send(JSON.stringify({type:"permission_request",id:"approve",toolUseId:"approve",tool:"mcp__local__bash",input:{command:"echo demo"}}));
  await wait(()=>page.evaluate(async()=> (await window.heyclaude.listSessions()).some(s=>!!s.needsInput)),"approval");
  assert.match((await archive()).reasons[0].message,/审批/);
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,2);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS pending send survives, busy and approval states remain protected");
} finally {await lab.close();}
