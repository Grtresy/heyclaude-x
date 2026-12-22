import {openIndexedProject} from "./fixtures/indexed-project";
/** Real Electron, project worker and SDK. Only the loopback model response is scripted. */
import assert from "node:assert/strict";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import path from "node:path";
import {handoff,materials,prompts} from "./fixtures/project-brief";
import {desktopLab} from "./fixtures/desktop-lab";
import {startE2EStack} from "./fixtures/e2e-stack";

const stack=await startE2EStack();
const lab=await desktopLab(stack);
const t=(id:string)=>lab.page.getByTestId(id);
const get=()=>lab.page.evaluate(()=>window.heyclaude.getView());
const doc=path.join(lab.code,"项目交接.md");
const hidden=path.join(lab.code,"内部");
const settings=async()=>{
  await lab.app.evaluate(({dialog},root)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  },lab.code);
};
const grant=async() => {
  await lab.page.getByTestId("settings-tab").click();
  await t("access-full").click();
  await lab.page.locator('[data-testid="access-full"][aria-pressed="true"]').waitFor();
};
const answer=async(text:string,id?:string)=>{
  if(id) {
    await lab.page.evaluate(async({id,text})=>{
      const api=window.heyclaude;
      await api.startChat(await api.prepareChat("local",id,undefined,true),crypto.randomUUID(),{text,mode:"ask",effort:null,model:""});
    },{id,text});
  } else {
    await t("composer-input").fill(text);
    await t("composer-input").press("Enter");
  }
  let view=await get();
  for(let i=0;i<480;i++){
    if(view.meta?.surface===(id?"chat":"code")&&view.status==="ready"&&view.items.some(i=>i.kind==="turn")&&
       view.items.findLast(i=>i.kind==="user")?.text===text)break;
    await lab.page.waitForTimeout(50);
    view=await get();
  }
  const user=view.items.findLast(i=>i.kind==="user")!;
  const response=view.items.findLast(i=>i.kind==="assistant")?.text??"";
  assert.equal(view.meta?.surface,id?"chat":"code");
  assert.equal(user.text,text);
  const receipt=user.memoryReceipt;
  assert(receipt?.phase==="received",receipt?.reason??"missing receipt");
  const tags=[...response.matchAll(/\[(R[0-9]+)\]/g)].map(m=>m[1]);
  assert(tags.every(tag=>receipt.refs.some(r=>r.ref===tag)));
  return {view,receipt,response,tags};
};
try {
  writeFileSync(doc,handoff);
  mkdirSync(hidden);
  const other=path.join(hidden,"资料.md"),summary="编辑组的交付安排以编辑样张在先。";
  writeFileSync(other,summary+"\n\n当前阶段：准备印刷。");
  await lab.launch();await settings();
  await t("projects").click();await openIndexedProject(lab.page,"海外实践 · 编辑组");
  await lab.page.locator(".library-status").getByText("2 份完整",{exact:false}).waitFor();
  const [p]=await lab.page.evaluate(()=>window.heyclaude.projects());
  assert(p&&!p.semantic&&!p.rerank&&p.access==="local");
  assert(!(await lab.page.evaluate(()=>window.heyclaude.projectModelInfo())).present);
  await t("brief-tab").click();
  const competing=t("brief-row").filter({hasText:"阶段说法不一"});
  await competing.nth(1).waitFor();
  assert.equal(await competing.getByTestId("brief-source").count(),2);
  assert.match(await t("brief-panel").innerText(),/仅在本机/);
  await lab.shot("brief-conflict");
  writeFileSync(other,summary);
  await t("sources-tab").click();
  await lab.page.getByRole("button",{name:"刷新索引",exact:true}).click();
  await t("brief-tab").click();
  await competing.first().waitFor({state:"detached"});
  await t("brief-row").nth(8).waitFor();
  assert.equal(await competing.count(),0);
  assert.equal(await t("brief-row").count(),9);
  console.log("PASS local stage disagreement, two sources, refresh after correction and no automatic grant");
  await t("brief-row").filter({hasText:"核对图注"}).getByTestId("brief-source").click();
  await t("source-passage").getByText("下一步：核对图注和署名。",{exact:true}).waitFor();
  await t("brief-tab").click();
  await t("brief-add").click();
  await t("decision-section").selectOption("decision");
  await t("decision-text").fill("先交校内印样");
  await t("decision-topic").fill("交付顺序");
  await t("decision-aliases").fill("送审版、样刊");
  await t("decision-state").selectOption("confirmed");
  await t("save-decision").click();await t("decision").waitFor();
  await grant();
  await t("brief-tab").click();
  await t("brief-row").nth(9).waitFor();
  assert.match(await t("brief-panel").innerText(),/本机演示/);
  await lab.shot("brief-overview");
  await lab.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(800,640));
  await lab.page.waitForTimeout(200);
  assert(await t("brief-panel").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await lab.shot("brief-narrow");
  await lab.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1180,810));
  await t("open-project").click();
  await t("project-chip").waitFor();
  assert(!(await get()).items.some(i=>i.kind==="user"));
  const first=await answer(prompts[0]);
  assert.equal(first.receipt.calls,0);
  assert.equal(first.receipt.overview?.count,10);
  for(const [,value] of materials)assert(first.response.includes(value),first.response);
  assert(first.response.includes("先交校内印样"));
  assert.equal(first.tags.length,10);
  assert(!/送审版|样刊/.test(first.response));
  await t("brief-count").waitFor();
  assert.equal(await t("citation").count(),10);
  await lab.shot("brief-first-answer");
  await t("show-evidence").click();
  await t("evidence").filter({hasText:"概览 · 下一步"}).waitFor();
  await lab.shot("brief-reply");
  await t("citation").first().click();
  await t("source-passage").getByText("目标：编写海外实践双语图册。",{exact:true}).waitFor();
  await t("brief-tab").click();
  await t("brief-record").click();
  await t("decision").first().getByText("更正并替代").click();
  assert.equal(await t("decision-section").inputValue(),"decision");
  assert.equal(await t("decision-aliases").inputValue(),"送审版、样刊");
  await t("decision-text").fill("先交编辑样张");
  await t("choose-basis").click();
  await t("source-entry").filter({hasText:"资料.md"}).first().click();
  await t("adopt-passage").first().click();
  assert.equal(await t("decision-text").inputValue(),"先交编辑样张");
  assert.equal(await t("decision-aliases").inputValue(),"送审版、样刊");
  await lab.page.getByText(/资料.md · 第 1 行/).first().waitFor();
  await t("save-decision").click();
  await lab.page.getByText("已被替代",{exact:true}).waitFor();
  await t("close-projects").click();
  console.log("PASS actual first SDK request, ten cited rows, zero tool calls, "+first.receipt.overview.bytes+" brief bytes, no model installed");
  await lab.app.close();await lab.launch();await settings();
  await t("projects").click();
  await lab.page.locator(".library-status").getByText("2 份完整",{exact:false}).waitFor();
  assert.equal((await lab.page.evaluate(()=>window.heyclaude.projects()))[0].access,"local");
  await grant();await t("close-projects").click();
  const next=await answer(prompts[1],p.id);
  assert.notEqual(next.view.meta?.id,first.view.meta?.id);
  assert.equal(next.receipt.calls,1,next.response);
  assert(next.receipt.refs.some(r=>r.record&&r.citation&&r.status==="confirmed"));
  assert(next.response.includes("先交编辑样张")&&!next.response.includes("校内印样"),next.response);
  assert.equal(next.tags.length,10);
  assert(next.tags.every(r=>next.receipt.refs.find(e=>e.ref===r)?.overview===false));
  await t("projects").click();await t("brief-tab").click();
  await t("brief-record").waitFor();
  assert(await t("brief-enabled").isChecked());
  await t("brief-enabled").uncheck();
  await lab.page.locator('[data-testid="brief-enabled"]:enabled:not(:checked)').waitFor();
  await lab.page.getByText(/关闭后保留按问题检索/).waitFor();
  await t("close-projects").click();
  const off=await answer(prompts[0],p.id);
  assert(!off.receipt.overview&&off.receipt.calls===0);
  assert.match(off.response,/没有下一步安排的可靠依据/);
  const logs=readFileSync(path.join(stack.root,"server-events.log"),"utf8");
  for(const value of ["编辑样张","校内印样","图注","访谈稿","肖像"])assert(!logs.includes(value));
  assert.deepEqual(lab.errors,[]);
  console.log("PASS restart and renewed authorization, 10 references from project_overview, correction and opt-out");
} catch(e){
  await lab.shot("brief-failure").catch(()=>{});
  throw e;
} finally {await lab.close();await stack.stop();}
