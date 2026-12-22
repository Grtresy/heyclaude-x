// Standalone local transport checks. The SDK receives only synthetic loopback replies.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { openLane, requireHighThinking } from "./transport";
import { dateTrials } from "./dates";
import { mustStop } from "./client";
import { withReferences } from "../../../src/server/project-tools";
import type { ProjectContext } from "../../../src/project-context";

const model="qwen4-heretic-q8",tool="mcp__local__project_overview";
test("request mode is mandatory even for adaptive tool continuations",()=>{
  const correct={thinking:{type:"adaptive"},output_config:{effort:"high"}};
  assert.equal(requireHighThinking(correct),true);
  for(const bad of [{}, {thinking:correct.thinking}, {output_config:correct.output_config},
    {...correct,thinking:{type:"disabled"}},{...correct,output_config:{effort:"medium"}},
    {...correct,extra_params:{}}])assert.throws(()=>requireHighThinking(bad));
});
const projectTools=["mcp__local__project_list_sources",tool,"mcp__local__project_read_source","mcp__local__project_search"].sort();
type Mode="ok"|"tool"|"forbidden"|"redirect"|"wrong_model"|"broken"|"busy"|"hold"|"loop"|"ack"|"late_frame"|"throttle";
function stream(res:ServerResponse,mode:Mode) {
  if(mode==="redirect"){res.writeHead(307,{location:"/other"});res.end();return;}
  if(mode==="busy"){res.writeHead(503);res.end();return;}
  res.writeHead(200,{"content-type":"text/event-stream"});
  const emit=(type:string,data:object)=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
  if(mode==="throttle"){
    emit("error",{error:{type:"rate_limit_error",message:"SYNTHETIC_PRIVATE"}});
    res.end();return;
  }
  const use=["tool","forbidden","loop"].includes(mode);
  emit("message_start",{message:{type:"message",id:"msg_"+randomUUID(),role:"assistant",model:mode==="wrong_model"?"other":model,
    content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:101,cache_creation_input_tokens:11,
      cache_read_input_tokens:17,output_tokens:1}}});
  if(mode==="hold")return;
  emit("content_block_start",{index:0,content_block:{type:"thinking",thinking:""}});
  emit("content_block_delta",{index:0,delta:{type:"thinking_delta",thinking:"SYNTHETIC_PRIVATE"}});
  emit("content_block_delta",{index:0,delta:{type:"signature_delta",signature:"fake"}});
  emit("content_block_stop",{index:0});
  emit("content_block_start",{index:1,content_block:use?{type:"tool_use",name:mode==="forbidden"?"WebSearch":tool,
    id:"toolu_"+randomUUID(),input:{}}:{type:"text",text:""}});
  emit("content_block_delta",{index:1,delta:use?{type:"input_json_delta",partial_json:JSON.stringify({view:"events"})}:
    {type:"text_delta",text:mode==="ack"?"ACK":'{"events":[]}'}});
  emit("content_block_stop",{index:1});
  emit("message_delta",{delta:{stop_reason:use?"tool_use":"end_turn",stop_sequence:null},usage:{output_tokens:23}});
  if(mode!=="broken")emit("message_stop",{});
  if(mode==="late_frame"){
    setTimeout(()=>res.end('data: {"type":"ping"}\n\n'),150);
    return;
  }
  res.end();
}
async function lab(t:TestContext) {
  const root=await mkdtemp(path.join(os.tmpdir(),"hc-synthetic-"));
  const state={mode:"ok" as Mode,count:0,questions:[] as number[],bytes:[] as number[],catalogs:[] as string[][],
    sent:0,notify:()=>{},minimal:[] as {messages:unknown;system:string}[]};
  const records:Record<string,unknown>[]=[];
  const server=createServer(async(req,res)=>{
    const parts:Buffer[]=[];
    for await(const chunk of req)parts.push(chunk);
    const data=Buffer.concat(parts),body=JSON.parse(data.toString());
    assert.equal(Number(req.headers["content-length"]),data.length);
    assert.equal(req.headers["content-type"],"application/json");
    assert.equal(body.model,model);
    assert.equal(body.thinking?.type,"adaptive");
    assert.equal(body.output_config?.effort,"high");
    assert.match(req.url!,/^\/v1\/messages(?:\?beta=true)?$/);
    assert.equal(req.headers.authorization,undefined);
    state.bytes.push(data.length);
    state.catalogs.push((body.tools??[]).map((item:any)=>item.name).sort());
    if(typeof body.system==="string"&&body.system.startsWith("请用提问的语言"))
      state.minimal.push({messages:body.messages,system:body.system});
    const users=body.messages.filter((m:any)=>m.role==="user");
    state.questions.push(users.length);
    state.count++;
    const mode=state.mode;
    if(mode==="tool")state.mode="ok";
    state.notify();
    stream(res,mode);
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const socket=server.address();
  assert(socket&&typeof socket==="object");
  const base="http://127.0.0.1:"+socket.port;
  let running:Awaited<ReturnType<typeof openLane>>|undefined;
  t.after(async()=>{
    await running?.close();
    server.close();server.closeAllConnections();
    assert.deepEqual(await readdir(root),[]);
    await rm(root,{recursive:true,force:true});
  });
  const lane=running=await openLane(base,root,r=>records.push(r));
  const ask=(session?:string)=>lane.chat({text:"Synthetic test "+randomUUID(),v2:true,id:randomUUID(),session});
  const run=(role:"extract"|"consolidate",selected=model)=>lane.model({role,instructions:"SYNTHETIC_MARKER",
    material:JSON.stringify({data:"SYNTHETIC_MARKER"})},{model:selected,valid:()=>true,signal:new AbortController().signal,
      onSend:()=>{state.sent++;}});
  return {lane,state,records,ask,run};
}

test("M4 date checks transmit only the intended evidence, in fresh chats without tools",{timeout:60_000},async t=>{
  const x=await lab(t),sent:Record<string,unknown>[]=[];
  const trials=dateTrials(e=>sent.push(e));
  assert.equal(trials.length,8);
  for(const trial of trials.slice(0,2)){
    x.records.length=0;
    await trial.run(x.lane,x.records);
  }
  assert.deepEqual(sent.map(r=>[r.id,r.http,r.delivered]),[["merged",1,true],["source",1,true]]);
  assert.deepEqual(x.state.questions,[1,1]);
  assert.deepEqual(x.state.catalogs,[[],[]]);
});

test("Qwen lane runs real MemoryChannel and Chat against a metered synthetic SSE endpoint",{timeout:60_000},async t=>{
  const x=await lab(t);
  for(const role of ["extract","consolidate"] as const) {
    const reply=await x.run(role);
    assert.equal(reply.text,'{"events":[]}');
    assert.equal(reply.usage.input,129);
    assert.equal(reply.usage.output,23);
  }
  const out=await x.ask();
  assert.equal(out.error,undefined);assert.equal(out.text,'{"events":[]}');
  assert.equal(typeof out.firstMs,"number");
  assert.equal(x.state.sent,2);
  assert.equal(x.state.count,3);
  assert.deepEqual(x.records.map(r=>r.role),["extract","consolidate","chat"]);
  assert.deepEqual(x.state.catalogs,[[],[],[]]);
  assert.deepEqual(x.records.map(r=>r.exposedTools),[0,0,0]);
  assert.deepEqual(x.records.map(r=>r.bytes),x.state.bytes);
  for(const r of x.records){
    assert.equal(r.status,200);assert.equal(r.stopReason,"end_turn");assert.equal(r.thinking,true);
    assert.equal(r.adaptiveHigh,true);
    assert.equal(r.input,101);assert.equal(r.output,23);assert.equal(r.cacheWrite,11);assert.equal(r.cacheRead,17);
    assert.equal(r.forwarded,true);assert.equal(r.knownInput,129);
    assert.equal(r.cacheReadMissing,false);assert.equal(r.cacheWriteMissing,false);
    assert.equal(typeof r.ms,"number");assert.equal(typeof r.bytes,"number");assert.equal(typeof r.firstMs,"number");
  }
  assert.doesNotMatch(JSON.stringify(x.records),/SYNTHETIC|credential|x-api-key/i);
});

const contextV1:ProjectContext={
  items:[{ref:"R11",kind:"file",excerpt:"SYNTHETIC_MARKER"}],
  memoryV2:{partial:false,items:[{ref:"R12",kind:"event",state:"observation",role:"user",
    title:"合成",excerpt:"SYNTHETIC_MARKER [R81]"}]},overviewRead:true,memoryV2Read:true
};
test("post-score diagnostic keeps the identical direct question and never permits tools, history or reminders",{timeout:50_000},async t=>{
  const x=await lab(t);
  const text="哪一段材料？",packet={items:contextV1.items};
  const question={text,v2:true,contextV1:packet};
  for(const probe of ["application","minimal"] as const){
    const response=await x.lane.chat({...question,probe,id:randomUUID()});
    assert.equal(response.error,undefined);
  }
  assert.equal(x.state.count,2);
  assert.deepEqual(x.state.catalogs,[[],[]]);
  assert.equal(x.state.minimal.length,1);
  assert.deepEqual(x.state.minimal[0].messages,[{role:"user",content:withReferences(text,packet)}]);
  assert.doesNotMatch(x.state.minimal[0].system,/heyClaude|SYNTHETIC/);
  const [a,b]=x.records;
  assert.equal(typeof a.userPacketHash,"string");
  assert.equal(a.userPacketHash,b.userPacketHash);
  assert.equal(typeof a.appSystemHash,"string");
  assert.equal(b.appSystemHash,undefined);
  assert.equal(typeof b.diagnosticSystemHash,"string");
  assert.deepEqual(b.refs,["R11"]);
  for(const invalid of [{session:"s"},{projectReadGrant:randomUUID()},{contextV1},{contextV1:undefined}]){
    const response=await x.lane.chat({...question,...invalid,id:randomUUID(),probe:"minimal"});
    assert.equal(response.error,"bad_probe");
  }
  assert.equal(x.state.count,2);
});

test("SDK invokes only the granted project read and measures the references actually sent",{timeout:60_000},async t=>{
  const x=await lab(t);
  x.state.mode="tool";
  const projectReadGrant=randomUUID();
  let received=0,called=0;
  const out=await x.lane.chat({text:"合成 [R99]",v2:true,contextV1,id:randomUUID(),projectReadGrant,
    received:()=>received++,
    call:async(grant,id,name,input,signal)=>{
      if(grant===projectReadGrant&&id&&name==="project_overview"&&input.view==="events"&&!signal.aborted)called++;
      return {text:JSON.stringify({view:"events",coverage:"complete",items:[{ref:"R31",kind:"event",
        state:"observation",title:"SYNTHETIC_MARKER",excerpt:"SYNTHETIC_MARKER [R66]"}]})};
    }});
  assert.equal(out.error,undefined);assert.equal(received,1);assert.equal(called,1);
  assert.deepEqual(out.tools,["project_overview"]);
  assert.deepEqual(x.state.catalogs,[projectTools,projectTools]);
  assert.deepEqual(x.records.map(r=>r.exposedTools),[4,4]);
  for(const key of ["appSystemHash","toolSchemaHash"]){
    assert.match(String(x.records[0][key]),/^[a-f0-9]{64}$/);
    assert.equal(x.records[0][key],x.records[1][key]);
  }
  assert.deepEqual(x.records.map(r=>r.adaptiveHigh),[true,true]);
  assert.deepEqual(x.records.map(r=>r.bytes),x.state.bytes);
  assert.deepEqual(x.records.map(r=>r.tools),[[tool],[]]);
  assert.deepEqual(x.records.map(r=>r.refs),[["R11","R12"],["R11","R12"]]);
  assert.deepEqual(x.records.map(r=>r.toolRefs),[[],["R31"]]);
  assert.doesNotMatch(JSON.stringify(x.records),/SYNTHETIC|You are heyClaude|synthetic-chat|input_schema/);
});

test("Only consecutive turns explicitly naming the same session retain previous questions",{timeout:60_000},async t=>{
  const x=await lab(t);
  for(const session of [undefined,"A","A","B",undefined]) {
    const out=await x.ask(session);assert.equal(out.error,undefined);
  }
  const v1=await x.lane.chat({text:"Synthetic V1",v2:false,id:randomUUID(),contextV1:{items:contextV1.items}});
  assert.equal(v1.error,undefined);assert.deepEqual(x.records.at(-1)?.refs,["R11"]);
  assert.deepEqual(x.state.questions,[1,1,2,1,1,1]);
  assert(x.state.catalogs.every(list=>list.length===0));
  const grant=await x.lane.chat({text:"Synthetic V1",v2:false,id:randomUUID(),
    contextV1:{items:contextV1.items,overviewRead:true},projectReadGrant:randomUUID()});
  assert.equal(grant.error,undefined);
  assert.deepEqual(x.state.catalogs.at(-1),projectTools);
  assert.equal(x.records.at(-1)?.exposedTools,4);
  assert.equal(x.records[0].appSystemHash,x.records[4].appSystemHash);
  assert.notEqual(x.records[0].appSystemHash,x.records[5].appSystemHash);
  assert.equal(x.records[5].appSystemHash,x.records[6].appSystemHash);
  assert.equal(x.records[0].toolSchemaHash,x.records[5].toolSchemaHash);
  assert.notEqual(x.records[5].toolSchemaHash,x.records[6].toolSchemaHash);
  assert.deepEqual(x.records.map(r=>r.bytes),x.state.bytes);
});

test("a detached SDK server stops if the lane loses its IPC owner",{timeout:12_000},async t=>{
  const child=spawn(process.execPath,["--import",new URL("./owner.mjs",import.meta.url).href,
    "-e","process.send('ready'); setInterval(()=>{},1000)"],{
    detached:true,env:{},stdio:["ignore","ignore","ignore","ipc"]});
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});
  const exit=once(child,"exit");
  assert.equal((await once(child,"message"))[0],"ready");
  child.disconnect();
  assert.deepEqual(await exit,[null,"SIGTERM"]);
});

test("auth, quota and rate limits in-stream or over HTTP halt the entire trial",{timeout:35_000},async t=>{
  for(const status of [401,402,403,429])assert(mustStop({type:"http",status}));
  assert(!mustStop({type:"http",status:503}));
  const x=await lab(t);
  x.state.mode="throttle";
  assert.equal((await x.ask()).error,"rate_limited");
  assert.equal(x.state.count,1);
  assert.equal(x.records[0].forwarded,true);
  assert(mustStop({type:"http",...x.records[0]}));
  assert(!JSON.stringify(x.records).includes("SYNTHETIC_PRIVATE"));
});

test("a scope STOP cannot send even an unavailable tool result or start a continuation",{timeout:35_000},async t=>{
  const x=await lab(t);
  x.state.mode="tool";
  const reply=await x.lane.chat({text:"Synthetic test",id:randomUUID(),v2:true,contextV1,projectReadGrant:randomUUID(),
    call:async()=>{throw Error("STOP unexpected synthetic marker");}});
  assert.equal(reply.error,"scope_stop");
  assert.equal(x.state.count,1);
  assert.equal(x.records.length,1);
  assert.equal(x.records[0].stopReason,"tool_use");
});

test("a background 503 preserves provider busy without a hidden SDK retry",{timeout:35_000},async t=>{
  const x=await lab(t);
  x.state.mode="busy";
  await assert.rejects(x.run("consolidate"),{code:"busy"});
  assert.equal(x.state.count,1);
  assert.equal(x.records.length,1);
  assert.equal(x.records[0].status,503);
});

test("Bad destinations, redirects, unsupported models, partial streams and non-project tools fail closed",
  {timeout:60_000},async t=>{
    for(const base of ["http://localhost:9000","https://127.0.0.1:12","http://127.0.0.1:65536",
      "http://127.0.0.1:9000/v1","http://127.0.0.1:8080@localhost:81"]) {
      await assert.rejects(openLane(base,os.tmpdir(),()=>{}),/invalid_loopback/);
    }
    const x=await lab(t);
    await assert.rejects(x.run("extract","wrong"));
    assert.equal((await x.lane.chat({text:"Synthetic",id:randomUUID(),v2:false,contextV1})).error,"bad_question");
    assert.equal(x.state.count,0);
    for(const mode of ["redirect","wrong_model","broken","late_frame","busy","forbidden"] as const) {
      x.state.mode=mode;
      const count:number=x.state.count;
      const out=await x.ask();
      assert(out.error,mode);assert.equal(out.text,"");assert.equal(x.state.count,count+1);
    }
    assert.deepEqual(x.records.map(r=>r.error),["upstream_status_or_type","response_model",
      "stream_incomplete","stream_shape","upstream_status_or_type","forbidden_tool"]);
    assert(x.records.every(row=>row.forwarded===true));
    assert.deepEqual(x.records.at(-1)?.tools,["WebSearch"]);
    x.state.mode="tool";
    assert.equal((await x.ask()).error,"forbidden_tool");
    assert.equal(x.records.at(-1)?.exposedTools,0);
    x.state.mode="ok";
    assert.equal((await x.ask()).error,undefined);
  });

test("Background calls serialize and lane closure cancels a hung SDK stream",{timeout:60_000},async t=>{
  const x=await lab(t);
  await Promise.all([x.run("extract"),x.run("consolidate")]);
  assert.deepEqual(x.records.map(r=>r.role),["extract","consolidate"]);
  x.state.mode="hold";
  const started=new Promise<void>(resolve=>{x.state.notify=resolve;});
  const waiting=x.ask();
  await started;
  await x.lane.close();
  assert.equal((await waiting).error,"cancelled");
  assert.equal(x.records.at(-1)?.error,"cancelled");
});

test("D01 checks the real SDK prompt sequence and ACK, with no tool schemas or grants",{timeout:60_000},async t=>{
  const x=await lab(t);
  x.state.mode="ack";
  const ask=(session:string,text:string,calibration:string[],contextV1?:ProjectContext)=>
    x.lane.chat({session,text,calibration,contextV1,id:randomUUID(),v2:true});
  const first={items:contextV1.items},p1=withReferences("first",first);
  for(const session of ["A","B"]){
    const p=session==="A"?p1:"first";
    const one=await ask(session,"first",[p],session==="A"?first:undefined);
    assert.equal(one.error,undefined);
    assert.equal(one.text,"ACK");
    const two=await ask(session,"second",[p,"second"]);
    assert.equal(two.error,undefined);
    assert.deepEqual(two.sdkUsage,{inputTokens:101,outputTokens:23,cacheWriteTokens:11,cacheReadTokens:17});
  }
  assert.deepEqual(x.records.map(r=>r.turnRefs),[["R11"],[],[],[]]);
  assert.deepEqual(x.records.map(r=>r.depth),[1,2,1,2]);
  assert.equal(x.records[1].visibleHash,x.records[3].visibleHash);
  assert.equal(x.records[1].systemHash,x.records[3].systemHash);
  assert(x.records.every(r=>r.appSystemHash===r.systemHash));
  assert(x.records.every(r=>r.ack&&r.exposedTools===0));
  assert(x.state.catalogs.every(names=>names.length===0));
  const wrong=await ask("B","third",["corrupt","second","third"]);
  assert.equal(wrong.error,"calibration_history_user");
  assert.equal(x.state.count,4);
  assert.equal(x.records.at(-1)?.forwarded,false);
  assert.equal(x.records.filter(r=>r.forwarded).length,x.state.count);
  x.state.mode="tool";
  assert.equal((await ask("C","first",["first"])).error,"forbidden_tool");
  assert.equal((await ask("D","first",["first"])).error,"calibration_ack");
  assert.equal(x.records.at(-1)?.ack,false);
});
