import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";

const lab=await desktopLab();
const name="海外实践 · 输出和行程";
const original="第三站在丙城参访，当晚回乙城过夜。";
const why="当时改回乙城是因为次日有早会。";
const privacy="对外发布的稿件一律不公开参与者姓名。";
const edited="第三站回乙城过夜是为了参加次日早会。";
const note=join(lab.code,"行程.txt");
writeFileSync(note,original);
try{
  let page=await lab.launch();
  const t=(id:string)=>page.getByTestId(id);
  const waitFor=async(check:()=>Promise<boolean>)=>{
    for(let i=0;i<120;i++){if(await check())return;await page.waitForTimeout(50);}
    throw Error("timeout");
  };
  const simulate=(battery:boolean,response=1)=>lab.app.evaluate(({dialog,powerMonitor},{root,battery,response})=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});
    dialog.showMessageBox=async()=>({response,checkboxChecked:false});
    powerMonitor.getSystemIdleState=()=>"idle";
    powerMonitor.isOnBatteryPower=()=>battery;
  },{root:lab.code,battery,response});
  await simulate(true);
  await page.getByRole("button",{name:"设置",exact:true}).click();
  await page.getByRole("tab",{name:"记忆"}).click();
  assert(!await t("use-extract").isChecked()&&!await t("use-background").isChecked());
  assert(await t("use-extract").isDisabled());
  await t("use-history").check();
  await t("use-extract").check();
  await t("use-background").check();
  await waitFor(()=>page.evaluate(async()=>(await window.heyclaude.memorySettings()).background));
  await lab.shot("review-settings");
  await page.keyboard.press("Escape");
  await t("projects").click();
  await t("add-project").click();
  await page.getByLabel("项目名称").fill(name);
  await t("confirm-project").click();
  await t("source-entry").first().waitFor();
  await t("open-project-chat").click();
  await t("project-chip").waitFor();
  for(const user of [why,privacy]){
    await t("composer-input").fill(user);
    await t("composer-input").press("Enter");
    await waitFor(()=>page.evaluate(async user=>{
      const view=await window.heyclaude.getView();
      return view.status==="ready"&&view.items.some(i=>i.kind==="user"&&i.text===user)&&view.items.at(-1)?.kind==="turn";
    },user));
  }
  const p=await page.evaluate(async()=>(await window.heyclaude.projects())[0]);
  const records=()=>page.evaluate(async p=>(await window.heyclaude.projectDecisions(p.id)).records,p);
  const review=()=>page.evaluate(p=>window.heyclaude.projectReview("local",p.id),p);
  await t("project-chip").click();
  await t("history-tab").click();
  await t("include-history").click();
  await t("review-stop").waitFor();
  await page.waitForTimeout(800);
  assert.equal((await review()).state,"waiting");
  await t("review-stop").click();
  await waitFor(async()=>(await review()).state==="stopped");
  await simulate(false);
  await t("include-history").click();
  await t("review-row").nth(1).waitFor();
  assert.equal((await review()).total,2);
  assert(!(await records()).length);
  await lab.shot("review-list");
  await t("review-run").click();
  await waitFor(async()=>(await review()).state==="ready");
  assert.equal((await review()).total,2);
  const row=(body:string)=>t("review-row").filter({hasText:body});
  await row(privacy).getByTestId("review-ignore").click();
  await waitFor(async()=>(await review()).total===1);
  await row(why).getByTestId("review-edit").click();
  assert.equal(await t("review-text").inputValue(),why);
  await t("review-topic").fill("第三站返程原因");
  await t("review-text").fill(edited);
  await simulate(false,0);
  await lab.shot("review-edit");
  await t("review-save").click();
  await waitFor(()=>t("review-save").isEnabled());
  assert.equal((await records()).length,0);
  assert.equal((await review()).total,1);
  await simulate(false);
  await t("review-save").click();
  await page.getByText(/已存为提议/).waitFor();
  assert.deepEqual((await records()).map(r=>[r.status,r.statement]),[["proposal",edited]]);
  assert.equal((await review()).total,0);
  assert.equal(readFileSync(note,"utf8"),original);
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,2);
  await t("decision-tab").click();
  await t("decision").filter({hasText:edited}).waitFor();
  await lab.app.close();
  page=await lab.launch();
  assert.equal((await review()).state,"empty");
  const again=await page.evaluate(p=>window.heyclaude.projectReview("local",p.id,"run"),p);
  assert.equal(again.state,"ready");
  assert.equal(again.processed,2);
  assert.equal(again.total,0);
  assert.equal((await records()).length,1);
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,2);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS local review, simulated battery/idle, stop, decline, ignore, edit as proposal, restart. No extra model requests.");
}catch(e){
  console.error(await lab.page.locator("body").innerText().catch(()=>""));
  throw e;
}finally{await lab.close();}
