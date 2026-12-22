// Exercise a saved answer in the compiled renderer. Only the isolated lab's IPC replies are synthetic.
import assert from "node:assert/strict";
import { desktopLab } from "./fixtures/desktop-lab";
import type { MemoryView } from "../src/shared/memory-v2";
import type { SessionView } from "../src/shared/types";

const lab = await desktopLab();
try {
  const page = await lab.launch();
  const id = (name: string) => page.getByTestId(name);
  await lab.app.evaluate(({dialog}, folder) => {
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[folder]});
    dialog.showMessageBox = async () => ({response:1, checkboxChecked:false});
  }, lab.code);
  const project = await page.evaluate(async () => {
    const api = window.heyclaude;
    const pick = await api.pickProject();
    await api.createProject(pick!.ticket,"记忆回跳");
    return (await api.projects())[0].id;
  });
  await page.locator("#sidebar-projects .project-pin").first().waitFor();
  const memory: MemoryView = {
    active:true, authorized:true, revision:7, destination:"隔离测试", level:"full", master:true,
    preferencesEnabled:true, overviewEnabled:true,
    policy:{read:true,contribute:true,background:false,share:false,dailyCalls:0,model:"",paused:false},
    rows:[{id:"topic",kind:"topic",title:"进度",text:"第一版",state:"success",at:1,version:3}],
    versions:[],preferences:[],batches:[],status:{pending:0,failed:0,running:0,calls:0,retries:0,input:0,output:0,corrections:0},
  };
  const view: SessionView = {
    meta:{id:"sample",connectionId:"local",projectId:project,workspace:lab.code,title:"核对",createdAt:1,updatedAt:1,model:"test"},
    live:false,status:"closed",items:[
      {kind:"user",id:"m",text:"进度",delivery:"delivered",memoryReceipt:{id:"m",phase:"received",calls:0,bytes:0,
        refs:[{ref:"R77",kind:"memory",digest:"x",observedAt:1,memoryV2:{kind:"topic",id:"topic",version:3}}]}},
      {kind:"assistant",id:"a",text:"第一版 [R77]"},
      {kind:"turn",id:"end",subtype:"success"},
    ],
  };
  await lab.app.evaluate(({ipcMain,BrowserWindow},{memory,view}) => {
    ipcMain.removeHandler("memoryV2");
    ipcMain.handle("memoryV2",()=>memory);
    ipcMain.removeHandler("memoryV2Original");
    ipcMain.handle("memoryV2Original",(_event,owner,p,key,version)=>
      owner==="local" && p===view.meta!.projectId && key==="topic" && version===3
        ? [{role:"user",text:"核对过的原文",at:1,locator:"消息 m1",session:"history-1",message:"m1"}] : []);
    BrowserWindow.getAllWindows()[0].webContents.send("heyclaude:event",{type:"view",view});
  },{memory,view});
  await id("correct-answer").click();
  await id("memory-original").getByText("核对过的原文").waitFor();
  await page.getByLabel("关闭依据").click();
  await id("memory-originals").waitFor({state:"detached"});
  await lab.app.evaluate(({ipcMain,BrowserWindow}, {memory,project}) => {
    ipcMain.removeHandler("memoryV2");
    ipcMain.handle("memoryV2",()=>({...memory,revision:8,rows:[{...memory.rows[0],text:"刷新后"}]}));
    BrowserWindow.getAllWindows()[0].webContents.send("heyclaude:event",{type:"project_changed",projectId:project});
  },{memory,project});
  await id("lt-row").filter({hasText:"刷新后"}).waitFor();
  assert.equal(await id("memory-originals").count(),0);
  await id("brief-tab").click();
  await id("longterm-tab").click();
  await id("lt-row").waitFor();
  assert.equal(await id("memory-originals").count(),0);
  await id("lt-original").click();
  await id("memory-original").getByText("核对过的原文").waitFor();
  await page.getByLabel("关闭依据").click();
  await id("close-projects").click();
  await id("adopt-answer").click();
  const editor = id("memory-assist").locator("textarea");
  assert.equal(await editor.inputValue(),"第一版");
  const decisions = () => page.evaluate(async p => (await window.heyclaude.projectDecisions(p)).records,project);
  assert.deepEqual(await decisions(),[]);
  await editor.fill("手动核对后的第一版");
  await id("assist-plain").click();
  await id("memory-assist").waitFor({state:"detached"});
  const saved = await decisions();
  assert.deepEqual(saved.map(record=>record.statement),["手动核对后的第一版"]);
  assert(!saved[0].support);
  assert.deepEqual(lab.errors,[]);
  console.log("PASS exact version opens once, stays closed on refresh and tab return, reopens on request, answer saved only after explicit confirmation");
} finally { await lab.close(); }
