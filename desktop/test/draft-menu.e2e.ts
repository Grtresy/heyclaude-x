import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";

const lab=await desktopLab();
try {
  const page=await lab.launch();
  const input=page.getByTestId("composer-input");
  const fresh=async()=>{
    await page.getByTestId("new-session").click();
    await page.locator(".environment-trigger").filter({hasText:"独立空间"}).waitFor();
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value==="");
  };
  await fresh();
  for (const value of ["重复的正文","重复的正文","唯一一份"]) {
    await input.fill(value);
    await fresh();
  }
  await input.fill("当前编辑");
  await page.locator(".environment-trigger").click();
  const rows=page.locator(".draft-row");
  assert.equal(await rows.count(),2);
  const repeated=rows.filter({hasText:"重复的正文"});
  assert.match(await repeated.innerText(),/2 份相同/);
  page.once("dialog",d=>d.dismiss());
  await repeated.getByTitle("删除草稿").click();
  assert.equal(await rows.count(),2);
  page.once("dialog",d=>d.accept());
  await repeated.getByTitle("删除草稿").click();
  await repeated.waitFor({state:"detached"});
  assert.equal(await input.inputValue(),"当前编辑");
  await rows.getByText("打开草稿",{exact:false}).click();
  await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value==="唯一一份");
  assert.deepEqual(lab.errors,[]);
  console.log("PASS draft grouping, cancel, deletion and reopening");
} finally { await lab.close(); }
