// D01. Run from desktop with a current build. Every source and the Code session are temporary fixtures.
import assert from "node:assert/strict";
import { readdirSync,statSync,writeFileSync } from "node:fs";
import path from "node:path";
import { cpus,totalmem } from "node:os";
import { desktopLab } from "./fixtures/desktop-lab";
import { makeDocx,makePdf,wordParagraph } from "../../test/fixtures/documents";
import { formats } from "../src/shared/projects";

const lab=await desktopLab();
const times=(xs:number[])=>{
  xs.sort((a,b)=>a-b);
  return {n:xs.length,p50:Math.ceil(xs[Math.floor(xs.length*.5)]),p95:Math.ceil(xs[Math.ceil(xs.length*.95)-1]),max:Math.ceil(xs.at(-1)!)};
};
const mix=Object.fromEntries(formats.map(k=>[k,{files:0,bytes:0,ready:0}]));
try{
  for(let i=0;i<80;i++){
    const note="讨论第 "+(i+1)+" 站。工作编号 P-"+(100+i)+"。在大厅集合，需核对交通票据。";
    const data={
      md:"# 纪要\n\n"+note.repeat(9),
      txt:note.repeat(6),
      docx:makeDocx(wordParagraph("议程 "+i,{style:"Heading1"})+wordParagraph(note).repeat(7)),
      pdf:makePdf([["Itinerary "+i,"Meeting notes","Room number "+i]])
    };
    for(const kind of formats) {
      const content=data[kind];
      writeFileSync(path.join(lab.code,i+"."+kind),content);
      mix[kind].files++;
      mix[kind].bytes+=Buffer.byteLength(content);
    }
  }
  const cold=performance.now();
  const page=await lab.launch();
  await page.getByTestId("composer-input").waitFor();
  const coldMs=Math.round(performance.now()-cold);
  await lab.app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},lab.code);
  await page.evaluate(dir=>window.heyclaude.newSession(dir,"local",{text:"建立前台预览",mode:"ask",model:"",effort:null}),lab.code);
  await page.waitForFunction(async()=> (await window.heyclaude.getView()).status==="ready");
  const session=(await page.evaluate(()=>window.heyclaude.getView())).meta!.id;
  const input=page.getByTestId("composer-input");
  const sample=()=>lab.app.evaluate(({app})=>app.getAppMetrics().reduce((n,p)=>n+p.memory.workingSetSize,0));
  const base=await sample();
  const pick=await page.evaluate(()=>window.heyclaude.pickProject());
  const start=performance.now();
  const id=await page.evaluate(ticket=>window.heyclaude.createProject(ticket,"资料负载",["md","txt","docx","pdf"]),pick!.ticket);
  const typing:number[]=[],previews:number[]=[];
  let peak=base, ticks=0,finished=0;
  const get=(offset=0)=>page.evaluate(([id,n])=>window.heyclaude.projectSources(id,n,100),[id,offset] as const);
  while(performance.now()-start<120_000) {
    const {coverage}=await get();
    if(!coverage.scanning && coverage.total===320 && coverage.pending===0) {finished=performance.now();break;}
    const i=++ticks;
    peak=Math.max(peak,await sample());
    if(i%4===1){
      const t=performance.now();
      const doc=await page.evaluate(([sid,name])=>window.heyclaude.previewWorkspaceDocument(sid,name),[session,(i%80)+".docx"]);
      assert(doc.content.includes("交通票据"));
      previews.push(performance.now()-t);
    }
    const t=performance.now();
    await input.fill("同步时输入 "+i);
    assert.equal(await input.inputValue(),"同步时输入 "+i);
    typing.push(performance.now()-t);
    await page.waitForTimeout(65);
  }
  assert(finished>start);
  for(let offset=0;offset<320;offset+=100){
    for(const row of (await get(offset)).sources) if(row.state==="ready") mix[row.kind].ready++;
  }
  const root=path.join(lab.userData,"project-memory");
  const disk=readdirSync(root).filter(f=>f.startsWith(id+".sqlite")).reduce((n,f)=>n+statSync(path.join(root,f)).size,0);
  const evidence={cpu:cpus()[0].model,memoryGiB:Math.round(totalmem()/2**30),electron:await lab.app.evaluate(()=>process.versions.electron),
    coldMs,indexMs:Math.ceil(finished-start),mix,processBaselineMiB:Math.ceil(base/1024),processPeakMiB:Math.ceil(peak/1024),databaseBytes:disk,
    typingMs:times(typing),previewMs:times(previews),coverage:(await get()).coverage};
  console.log(JSON.stringify(evidence));
  assert.equal(evidence.coverage.complete,320);
  assert.equal(lab.events.filter(e=>e.type==="user_message").length,1);
  assert.deepEqual(lab.errors,[]);
} finally {await lab.close();}
