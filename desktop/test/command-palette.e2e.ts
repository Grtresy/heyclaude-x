import assert from "node:assert/strict";
import {mkdirSync, writeFileSync} from "node:fs";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

const lab = await desktopLab();
try {
  const dir = path.join(lab.userData,"servers","local","sessions");
  mkdirSync(dir,{recursive:true});
  const count = 200, query = "正文专用定位词";
  let bytes = 0;
  for (let i=0; i<count; i++) {
    const id = "history-" + i;
    const items = Array.from({length:100}, (_,n) => ({
      id:"row-"+n, kind:n%2?"assistant":"user",
      text:i===count-1 && n===15 ? query : "讨论记录第"+n+"条 "+"工作进度核查。".repeat(15),
    }));
    const data = JSON.stringify({meta:{id,title:"交接测试 "+i,workspace:lab.code,connectionId:"local",
      createdAt:1,updatedAt:Date.now()-i*60000},items});
    bytes += Buffer.byteLength(data);
    writeFileSync(path.join(dir,id+".json"),data);
  }
  const page=await lab.launch();
  const key=process.platform==="darwin"?"Meta":"Control";
  const input=page.getByTestId("palette-input");
  await page.getByTestId("composer-input").waitFor();
  await page.keyboard.press(key+"+k");
  await input.waitFor();
  await input.press("Tab");
  assert(await input.evaluate(el=>el===document.activeElement));
  const samples=[];
  for(let i=0;i<3;i++){
    await input.fill("");
    const start=performance.now();
    await input.fill(query);
    await page.locator(".palette-snippet mark").getByText(query,{exact:true}).waitFor();
    samples.push(Math.round(performance.now()-start));
  }
  console.log({count,bytes,samples});
  await input.press("Enter");
  const match=page.locator('.messages .message-flash[data-message-id="row-15"]');
  await match.waitFor();
  assert.equal(await page.evaluate(async()=>(await window.heyclaude.getView()).meta?.id),"history-199");
  assert((await match.innerText()).includes(query));
  await page.waitForFunction(()=> {
    const el=document.querySelector(".message-flash")?.getBoundingClientRect();
    const list=document.querySelector(".messages")?.getBoundingClientRect();
    return el && list && el.top>=list.top && el.bottom<=list.bottom;
  });
  const top=await page.locator(".messages").evaluate(el=>el.scrollTop);
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForFunction(y=>(document.querySelector(".messages")?.scrollTop ?? 0)>y,top);
  await page.keyboard.press(key+"+k");
  await input.fill("交接测试 42");
  await page.getByRole("option").filter({hasText:"交接测试 42"}).first().waitFor();
  await input.press("Escape");
  await page.keyboard.press(key+"+/");
  await page.getByTestId("shortcut-sheet").waitFor();
  await page.keyboard.press("Escape");
  await page.getByTestId("shortcut-sheet").waitFor({state:"detached"});
  const rows=page.locator(".sidebar .session-entry:not(.archived) > .session-row");
  for(const [shortcut,index] of [["1",0],["]",1],["[",0],["9",8]] as const){
    await page.keyboard.press(key+"+"+shortcut);
    await page.waitForFunction(index=>document.querySelectorAll(".sidebar .session-entry:not(.archived) > .session-row")[index]?.classList.contains("active"),index);
    assert(await rows.nth(index).isVisible());
  }
  await page.getByTestId("new-session").click();
  await page.getByTestId("composer-input").waitFor();
  await page.getByTestId("projects").click();
  await page.keyboard.press(key+"+k");
  await input.waitFor();
  await input.press("Escape");
  await page.getByTestId("project-library").waitFor();
  await page.keyboard.press("Escape");
  await page.getByTestId("project-library").waitFor({state:"detached"});
  await page.keyboard.press(key+"+l");
  await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="composer-input");
  assert.deepEqual(lab.errors,[]);
  console.log("PASS palette search, scroll, flash, title and shortcut sheet");
} finally {await lab.close();}
