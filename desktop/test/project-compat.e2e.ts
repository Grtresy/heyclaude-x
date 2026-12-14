// Local baseline from Git only. From desktop/ after both builds, run node --import tsx test/project-compat.e2e.ts.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {desktopLab} from "./fixtures/desktop-lab";
import {startE2EStack} from "./fixtures/e2e-stack";

const baseline="1f1b825139303e2000d7b1f40d6b5ff716fc4e45";
const root=path.resolve("..");
const old=realpathSync(mkdtempSync(path.join(os.tmpdir(),"hc-fork-compat-")));
const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const text="SCENARIO_FORK_MATRIX 第三站住宿";
function archive(){
  const input=execFileSync("git",["archive","--format=tar",baseline],{cwd:root,maxBuffer:256*1024*1024});
  execFileSync("tar",["-xf","-","-C",old],{input});
  for(const name of [".","desktop"]){
    const deps=(dir:string)=>JSON.parse(readFileSync(path.join(dir,name,"package-lock.json"),"utf8")).packages;
    const orig=deps(old),next=deps(root);
    for(const key of Object.keys(orig))if(key&&orig[key]?.version)
      assert.equal(next[key]?.version,orig[key].version,"mismatched dependency "+key);
    symlinkSync(path.join(root,name,"node_modules"),path.join(old,name,"node_modules"),"dir");
  }
  const env={...process.env,HOME:old};
  execFileSync(process.execPath,["scripts/build-server.mjs"],{cwd:old,env});
  execFileSync(process.execPath,["node_modules/electron-vite/bin/electron-vite.js","build"],
    {cwd:path.join(old,"desktop"),env,stdio:"pipe"});
}
async function trial(newClient:boolean,newServer:boolean){
  const combo=(newClient?"new":"old")+" client and "+(newServer?"new":"old")+" server";
  const full=newClient&&newServer;
  const stack=await startE2EStack(path.join(newServer?root:old,"dist/server/server.mjs"));
  const lab=await desktopLab(stack,path.join(newClient?root:old,"desktop"));
  try{
    const skill=path.join(lab.root,"home/.claude/skills/trip-check");
    mkdirSync(skill,{recursive:true});
    writeFileSync(path.join(skill,"SKILL.md"),"---\nname: trip-check\ndescription: compat-skill-marker\n---\nReview the synthetic trip record.");
    writeFileSync(path.join(lab.code,"纪要.md"),"第三站住宿当天返回乙城。ONLY_NEW_MATRIX");
    const page=await lab.launch();
    const view=()=>page.evaluate(()=>window.heyclaude.getView());
    let project:string|undefined;
    if(newClient){
      await lab.app.evaluate(({dialog},folder)=>{
        dialog.showOpenDialog=async()=>({filePaths:[folder],canceled:false});
        dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
      },lab.code);
      project=await page.evaluate(async()=>{
        const api=window.heyclaude;
        const choice=await api.pickProject();
        const p=await api.createProject(choice!.ticket,"兼容",["md"]);
        await api.allowProject(p,"local","full");
        return p;
      });
      for(let i=0;i<300;i++){
        if(await page.evaluate(async p=>(await window.heyclaude.projectSources(p)).coverage.complete===1,project))break;
        await page.waitForTimeout(50);
      }
      assert.equal(await page.evaluate(async p=>(await window.heyclaude.projectSources(p)).coverage.complete,project),1);
    }
    const reply=async(n:number)=>{
      for(let i=0;i<600;i++){
        const v=await view();
        const answers=v.items.filter(i=>i.kind==="assistant");
        if(v.items.filter(i=>i.kind==="turn").length>=n&&v.status==="ready"&&answers.length>=n)
          return answers.at(-1)!.text;
        await page.waitForTimeout(50);
      }
      throw Error("reply not received");
    };
    await page.evaluate(({root,p,base,text})=>{
      const images=[Uint8Array.from(atob(base),c=>c.charCodeAt(0))];
      return window.heyclaude.newSession(root,"local",{text,model:"",mode:"ask",effort:null,images},undefined,p);
    },{root:lab.code,p:project,base:png,text});
    const check=(slash:boolean)=>"matrix tools="+(full?3:0)+" images=1 skill=true slash="+slash+" text=true context="+(full&&!slash)+" evidence="+(full&&!slash);
    assert.equal(await reply(1),check(false),combo+" primary");
    const user=(await view()).items.find(i=>i.kind==="user")!;
    assert.equal(user.delivery,"delivered");
    assert.equal(user.images?.length,1);
    assert.equal(!!user.memoryReceipt?.refs.length,full);
    const session=(await view()).meta!;
    await page.evaluate(({text,id})=>window.heyclaude.send("/trip-check "+text,undefined,id),{text,id:session.localId!});
    assert.equal(await reply(2),check(true),combo+" slash");
    assert.deepEqual(lab.errors,[]);
    console.log("PASS",combo,"text image skill command, memory",full);
  }catch(e){
    await lab.shot("compat-error").catch(()=>{});
    console.error(combo,await lab.page.evaluate(async()=>{
      const v=await window.heyclaude.getView();
      return {status:v.status,kinds:v.items.map(i=>i.kind),reply:v.items.findLast(i=>i.kind==="assistant")?.text};
    }).catch(()=>{}));
    throw e;
  }finally{await lab.close();await stack.stop();}
}
try{
  archive();
  for(const client of [false,true])for(const server of [false,true])await trial(client,server);
}finally{
  rmSync(old,{recursive:true,force:true,maxRetries:5});
}
