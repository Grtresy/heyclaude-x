import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
try {
  lab.mock.capabilities={instructionsV1:true,instructionIndexV1:true,userMessageIds:true,userMessageStatus:true};
  lab.mock.onFrame=(m,send)=>{
    if(m.type==="user_message" && m.instructions) send({type:"instruction_ack",id:m.id,revision:m.instructions.revision});
    if(m.type==="user_message") send({type:"user_message_status",id:m.id,state:"delivered"});
    return false;
  };
  const page=await lab.launch();
  const tid=(id:string)=>page.getByTestId(id);
  writeFileSync(path.join(lab.code,"AGENTS.md"),"project-fixture");
  writeFileSync(path.join(lab.code,"CLAUDE.md"),"claude-fixture");
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
    dialog.showMessageBoxSync=()=>1;
  },lab.code);
  const preferences=async()=>{
    await page.getByRole("button",{name:"设置",exact:true}).click();
    await page.getByRole("tab",{name:"个性化",exact:true}).click();
    return page.getByLabel("全局个人指令");
  };
  const save=async()=>{
    await tid("settings-done").click();
    await page.locator(".connection-dialog").waitFor({state:"hidden"});
  };
  const personal=await preferences();
  assert.equal(await personal.inputValue(),"");
  await personal.fill("personal-fixture");
  await page.waitForFunction(async () => (await window.heyclaude.getSettings()).personalInstructions === "personal-fixture");
  await save();
  await tid("projects").click();
  await tid("add-project").click();
  await page.getByLabel("项目名称").fill("指令验收");
  await tid("confirm-project").click();
  await tid("project-library").waitFor();
  await page.keyboard.press("Escape");
  await tid("project-library").waitFor({state:"hidden"});
  const project=(await page.evaluate(()=>window.heyclaude.projects()))[0];
  const messages=()=>lab.events.filter(m=>m.type==="user_message");
  for(const mode of ["ordinary","project","code"]){
    const before=messages().length;
    await page.evaluate(async({mode,id,root})=>{
      const api=window.heyclaude;
      const first={text:"讨论一下",mode:"ask" as const,model:"",effort:null};
      if(mode==="code") await api.newSession(root,"local",first,undefined,id,true);
      else await api.startChat(await api.prepareChat("local",mode==="ordinary"?undefined:id,undefined,true),crypto.randomUUID(),first,true);
    },{mode,id:project.id,root:lab.code});
    await page.waitForFunction(async()=> (await window.heyclaude.getView()).status==="ready");
    assert.equal(messages().length,before+1);
    const expected=["personal-fixture"];
    if(mode!=="ordinary")expected.push("project-fixture","claude-fixture");
    assert.deepEqual(messages().at(-1)?.instructions?.rules.map(r=>r.text),expected);
    await page.getByRole("button",{name:"指令 · 已送达"}).click();
    const dialog=page.locator("dialog.instruction-panel[open]");
    await dialog.locator("details").first().waitFor();
    assert.equal(!!messages().at(-1)?.instructions?.index,mode==="code");
    assert.equal(await dialog.locator("details").count(),expected.length+Number(mode==="code"));
    if(mode==="code"){
      await dialog.getByText(/指令清单/).waitFor();
      await dialog.locator("summary").last().click();
      await lab.shot("instructions");
      await dialog.getByText("本会话停用").click();
      await dialog.getByText("恢复指令").waitFor();
    }
    await dialog.getByText("关闭",{exact:true}).click();
    console.log(mode,"ok");
  }
  assert.equal(await (await preferences()).inputValue(),"personal-fixture");
  await page.locator(".connection-dialog").getByText("清空",{exact:true}).click();
  await save();
  assert.equal(await page.evaluate(async()=>(await window.heyclaude.getSettings()).personalInstructions),"");
  assert.deepEqual(lab.errors,[]);
} finally {await lab.close();}
