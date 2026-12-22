/**
 * Opt-in research runner. Never part of npm test. No remote administration or external API.
 * Use an isolated HOME/TMPDIR and the forwarded high-thinking compatibility listener.
 */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {appendFileSync,existsSync,lstatSync,mkdirSync,readFileSync,realpathSync} from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import type {Event} from "./experiment";
import {modelName,validateBank,type Project} from "./cases";
import {runClient,type Observer} from "./client";
import {clientLanes,runClients,serveClient} from "./shards";

const digest=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const configHash="05bd82bc8b926d79f35bfad82edd2bded0ad891cc6a9491e728ba4f242c4e2ad";
const phases=["pilot","fixed","series","blind","background","cost","m5","empty","dates","probe","isolate"];
async function main(){
  const [stage,base,output,bankFile,bankHash,only]=process.argv.slice(2);
  const queuedProbes=stage==="probe"||stage==="isolate";
  assert(queuedProbes?only&&process.argv.length===8:only===undefined);
  assert(phases.includes(stage)&&/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(base),"explicit stage and loopback base required");
  assert(process.env.HCX_QWEN_EVAL==="8x256k-high"&&!Object.keys(process.env).some(k=>/^(?:ANTHROPIC|OPENAI|CLAUDE_CONFIG|SSH_AUTH|HEYCLAUDE)/.test(k)));
  const home=realpathSync(process.env.HOME!);
  assert(path.isAbsolute(output)&&!existsSync(output)&&!lstatSync(home).isSymbolicLink());
  const parent=realpathSync(path.dirname(output));
  assert(/^\/(?:private\/)?tmp\/hc[x-][\w-]+$/.test(parent)&&!(lstatSync(parent).mode&0o077));
  assert([home,realpathSync(tmpdir())].every(dir=>path.dirname(dir)===parent));
  const current=await fetch(base+"/README.md",{redirect:"error",signal:AbortSignal.timeout(8000)});
  assert(current.ok&&digest(Buffer.from(await current.arrayBuffer()))===configHash,"unknown test listener");
  for(const resource of ["/health","/v1/models"]){
    const res=await fetch(base+resource,{redirect:"error",signal:AbortSignal.timeout(8000)});
    assert(res.ok,resource+" unavailable");
    const data=await res.json() as {status?:string;data?:{id:string}[]};
    if(resource==="/health")assert.equal(data.status,"ok");
    else assert(data.data?.length===1&&data.data[0].id===modelName,"unexpected model");
  }
  let bank:Project[]=[];
  if(stage==="blind"||stage==="background"||queuedProbes){
    assert(/^[a-f0-9]{64}$/.test(bankHash));
    const source=readFileSync(bankFile);
    assert.equal(digest(source),bankHash);
    bank=JSON.parse(source.toString());
    validateBank(bank,true);
  }
  mkdirSync(output,{mode:0o700});
  const log=path.join(output,"events.jsonl");
  const t0=Date.now();
  let total=0,localRejected=0,answers=0,errors=0,halt=false,peak=0,active=0,withoutThinking=0;
  const controller=new AbortController();
  const answerCounts={answerErrors:0,zeroHttp:0,notSent:0};
  const sharded=process.env.HCX_QWEN_SHARD==="clients"&&(stage==="series"||stage==="blind");
  function write(event:Event,at=Date.now()){
    const row={stage,t:at-t0,...event};
    appendFileSync(log,JSON.stringify(row)+"\n",{mode:0o600});
    if(event.type==="http"||event.type==="local-rejection"){
      if(event.type==="local-rejection")localRejected++;
      else {
        total++;
        if(event.status!==200||event.error)errors++;
      }
      if(event.status===200&&event.stopReason&&!event.thinking){
        withoutThinking++;
        console.log(JSON.stringify({type:"no_thinking_block",t:row.t,lane:event.lane,id:event.id,stop:event.stopReason}));
      }
    }
    if(event.type==="answer"||event.type==="cost"){
      answers++;
      if(event.error)answerCounts.answerErrors++;
      if(event.http===0)answerCounts.zeroHttp++;
      if(Array.isArray(event.notSent)&&event.notSent.length)answerCounts.notSent++;
    }
    if(["answer","cost","settled","done","m5","start"].includes(String(event.type))){
      console.log(JSON.stringify({t:row.t,type:event.type,project:event.project,id:event.id,arm:event.arm,phase:event.phase,
        repeat:event.repeat,error:event.error,outcomes:event.outcomes,status:event.type==="settled"?event.status:undefined,
        answers,...answerCounts,total,localRejected,errors,peak,halt}));
    }
  }
  write({type:"start",at:new Date(t0).toISOString(),model:modelName,configHash,bankHash,concurrency:8,only,
    requestCounting:"upstream-attempts",...(sharded?{shard:"clients",clientLanes:clientLanes[stage]}:{})});
  const observer:Observer={controller,write,activity:delta=>{
    active+=delta;peak=Math.max(peak,active);assert(active>=0&&active<=8);
  }};
  const stopping=()=>controller.abort(Error("STOP interrupted by signal"));
  controller.signal.addEventListener("abort",()=>{halt=true;},{once:true});
  process.once("SIGINT",stopping);process.once("SIGTERM",stopping);
  try{
    if(sharded)await runClients(stage,base,bank,observer);
    else await runClient({stage,base,bank,lanes:stage==="m5"?1:8,only},observer);
    controller.signal.throwIfAborted();
    assert.equal(active,0);
    if(queuedProbes)assert(total===2*only.split(",").length&&answers===0&&!errors&&!localRejected);
    if(stage==="dates")assert(total===8&&!errors&&!localRejected&&answers===0,"expected eight separate date checks");
    const expected:Record<string,number>={pilot:30,fixed:60,series:90,blind:300,background:0};
    if(stage in expected)assert.equal(answers,expected[stage],"incomplete question set");
    write({type:"done",at:new Date().toISOString(),total,localRejected,answers,...answerCounts,errors,peak,halt,withoutThinking});
  }catch(error){
    controller.abort(error);
    write({type:"interrupted",at:new Date().toISOString(),total,localRejected,answers,...answerCounts,errors,peak,halt,withoutThinking});
    throw error;
  }finally{
    process.off("SIGINT",stopping);process.off("SIGTERM",stopping);
  }
}
if(process.env.HCX_QWEN_CLIENT)serveClient();
else main().catch(error=>{console.error(error);process.exitCode=1;});
