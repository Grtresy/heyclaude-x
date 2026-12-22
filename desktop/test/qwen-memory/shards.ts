/** A single verified runner owns the output, counters, and all child lifetimes.
 * A child gets its own synthetic inputs over IPC, never a file or a result path.
 */
import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdirSync,mkdtempSync,realpathSync,rmSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import type {Project} from "./cases";
import {mustStop,runClient,type Client,type Observer} from "./client";
import type {Event} from "./experiment";

type Stage="series"|"blind";
type Update={kind:"event";at:number;event:Event}|{kind:"activity";delta:1|-1}|{kind:"complete"|"stop"};
export const clientLanes={series:[3,3,2],blind:[2,2,2,2]} as const;

export function plan(stage:Stage,base:string,bank:Project[]):Client[]{
  assert(stage==="series"||stage==="blind");
  assert.equal(bank.length,stage==="series"?0:10);
  const ordered=bank.slice().sort((a,b)=>a.id.localeCompare(b.id,"en",{numeric:true}));
  return clientLanes[stage].map((lanes,i)=>({stage,base,lanes,
    ...(stage==="series"?{repeat:i+1}:{}),bank:ordered.filter((_,j)=>j%4===i)}));
}

export async function runClients(stage:Stage,base:string,bank:Project[],observer:Observer,
  entry=new URL("./run.ts",import.meta.url)){
  const jobs=plan(stage,base,bank);
  const {controller,activity,write}=observer,{signal}=controller;
  const root=mkdtempSync(path.join(realpathSync(tmpdir()),"hcx-clients-"));
  async function launch(job:Client,index:number){
    signal.throwIfAborted();
    const offset=jobs.slice(0,index).reduce((sum,v)=>sum+v.lanes,0);
    const dir=path.join(root,String(index)),home=path.join(dir,"home"),files=path.join(dir,"files");
    for(const p of [dir,home,files])mkdirSync(p,{mode:0o700});
    const token=randomUUID();
    const child=fork(entry,[],{
      cwd:dir,execArgv:["--import",import.meta.resolve("tsx")],stdio:["ignore","ignore","ignore","ipc"],
      env:{HOME:home,TMPDIR:files,PATH:process.env.PATH,LANG:"C.UTF-8",TSX_DISABLE_CACHE:"1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",HCX_QWEN_CLIENT:token,HCX_CLIENT_PARENT:String(process.pid)},
    });
    // A stop is sent before waiting for the other lanes to wind down. The child
    // closes its own SDK processes even if the parent IPC connection disappears.
    const stop=()=>{if(child.exitCode===null&&child.signalCode===null)child.kill("SIGTERM");};
    signal.addEventListener("abort",stop,{once:true});
    await new Promise<void>(resolve=>{
      let complete=false,busy=0,answers=0;
      const fail=()=>controller.abort(Error("STOP isolated client "+index+" interrupted"));
      child.on("error",fail);
      child.once("exit",code=>{if(code!==0)fail();});
      child.on("message",(message:Update)=>{
        try{
          assert(!complete);
          if(message.kind==="stop")return fail();
          if(message.kind==="complete"){
            assert.equal(busy,0);
            assert.equal(answers,stage==="series"?30:30*job.bank.length);
            complete=true;return;
          }
          if(message.kind==="activity"){
            assert(message.delta===1||message.delta===-1);
            busy+=message.delta;
            assert(busy>=0&&busy<=job.lanes);
            activity(message.delta);return;
          }
          assert(message.kind==="event"&&Number.isSafeInteger(message.at));
          const {event}=message;
          assert(!["start","done","interrupted"].includes(String(event.type))&&!("t" in event)&&!("stage" in event));
          if("lane" in event){
            const n=event.lane;
            assert(typeof n==="number"&&Number.isInteger(n)&&n>=0&&n<job.lanes);
            event.lane=n+offset;
          }
          if(event.type==="answer")answers++;
          write(event,message.at);
          if(mustStop(event))fail();
        }catch(error){controller.abort(error);}
      });
      child.once("close",code=>{
        signal.removeEventListener("abort",stop);
        if(code!==0||!complete)fail();
        resolve();
      });
      // Even a synchronous IPC error must pass through close before deleting files.
      try{child.send({job,index,token},error=>{if(error)fail();});}catch{fail();}
    });
  }
  try{
    await Promise.all(jobs.map((job,index)=>launch(job,index).catch(error=>controller.abort(error))));
    signal.throwIfAborted();
  }finally{
    // This randomly created subtree is owned exclusively by the child group.
    rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
}

/** No CLI child mode. Require a live parent and a single matching IPC assignment. */
export function serveClient(open?:Parameters<typeof runClient>[2]){
  const token=process.env.HCX_QWEN_CLIENT;
  assert(process.send&&process.connected&&token&&process.env.HCX_CLIENT_PARENT===String(process.ppid));
  assert(process.argv.length===2&&!(statSync(process.cwd()).mode&0o077));
  assert(realpathSync(process.env.HOME!)===path.join(process.cwd(),"home"));
  assert(realpathSync(tmpdir())===path.join(process.cwd(),"files"));
  delete process.env.HCX_QWEN_CLIENT;
  const controller=new AbortController();
  const stop=()=>controller.abort(Error("STOP parent disconnected"));
  const send=(m:Update)=>{
    if(process.connected)process.send!(m,(error:Error|null)=>{if(error)stop();});
  };
  controller.signal.addEventListener("abort",()=>send({kind:"stop"}),{once:true});
  process.once("disconnect",stop);
  process.on("SIGTERM",stop);process.on("SIGINT",stop);
  process.once("message",async (m:{token:string;index:number;job:Client})=>{
    try{
      const {job,index}=m;
      assert(m.token===token&&Number.isInteger(index)&&index>=0);
      assert(job.stage==="series"||job.stage==="blind");
      assert(job.lanes>0&&job.lanes===clientLanes[job.stage][index]);
      assert(/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(job.base));
      if(job.stage==="series")assert(job.repeat===index+1&&job.bank.length===0);
      else assert(job.repeat===undefined&&job.bank.length===(index<2?3:2));
      await runClient(job,{controller,activity:delta=>send({kind:"activity",delta}),
        write:event=>send({kind:"event",event,at:Date.now()})},open);
      controller.signal.throwIfAborted();
      send({kind:"complete"});
    }catch(error){
      controller.abort(error);process.exitCode=1;
    }finally{
      process.off("disconnect",stop);
      if(process.connected)process.disconnect?.();
    }
  });
}
