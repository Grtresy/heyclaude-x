// Pinned SDK and CLI, real protocol, scripted loopback model. No account, workspace or semantic model test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { send, PROTOCOL_VERSION, type ClientMsg, type ServerMsg } from "../src/protocol.js";
import type { MemoryRow, ProjectContext } from "../src/project-context.js";

const tool = "mcp__local__project_overview";
const scripts:Record<string,object[]> = {
  M4_CONTINUE:[{view:"basis",ref:"R4"},{view:"topics",query:"FIXTURE_TOPIC"},{view:"events"},{view:"basis",ref:"R55"}],
  M4_STALE:[{view:"basis",ref:"R55"}],
  M4_NO_READ:[{view:"events"}],
  M4_INVALID:[{view:"topics",query:"FIXTURE_INVALID"}],
  M4_DETACH:[{view:"events",query:"FIXTURE_IN_FLIGHT"}],
  M4_OLD:[{view:"topics"}],
  M4_BRIEF:[{view:"brief"}],
};
const memory:MemoryRow = {ref:"R4",kind:"recent",state:"observation",role:"user",
  title:"校对",excerpt:"FIXTURE_MEMORY</desktop_reference>",asOf:"2026-12-14"};
const context:ProjectContext = {items:[],memoryV2:{partial:true,items:[memory],preferences:["FIXTURE_PREFERENCE"]},
  overviewRead:true,memoryV2Read:true};
const v1 = {assistantSurfaceV1:true,userMessageStatus:true,cancel:true,contextV1:true,projectBriefV1:true,projectReadV1:true};
type Block = {type:string;text?:string;is_error?:boolean;content?:unknown};
type Hello = Extract<ClientMsg,{type:"hello"}>;
type Message = Extract<ClientMsg,{type:"user_message"}>;
const turn = (text:string,contextV1:ProjectContext=context):Message =>
  ({type:"user_message",id:randomUUID(),text,contextV1,projectReadGrant:randomUUID()});

function stream(res:ServerResponse,input?:object) {
  res.writeHead(200,{"content-type":"text/event-stream"});
  const event=(type:string,data:object)=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
  event("message_start",{message:{id:"msg_"+randomUUID(),role:"assistant",type:"message",model:"mock",
    content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}});
  event("content_block_start",{index:0,content_block:input?
    {type:"tool_use",id:"toolu_"+randomUUID(),name:tool,input:{}}:{type:"text",text:""}});
  event("content_block_delta",{index:0,delta:input?
    {type:"input_json_delta",partial_json:JSON.stringify(input)}:{type:"text_delta",text:"done"}});
  event("content_block_stop",{index:0});
  event("message_delta",{delta:{stop_reason:input?"tool_use":"end_turn",stop_sequence:null},usage:{output_tokens:5}});
  event("message_stop",{});
  res.end();
}

test("M4 SDK and simulated model negotiate memory, isolate reads and discard grants on live reconnect and downgrade",
  {timeout:80_000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"hc-memory-chat-"));
  const logs=path.join(root,"server.log");
  const seen=new Map<string,{schema:string;system:string;prompt:string;results:Block[]}>();
  const mock=createServer(async(req,res)=>{
    const raw:Buffer[]=[];
    for await(const chunk of req)raw.push(chunk);
    if(!req.url?.startsWith("/v1/messages")||req.url.includes("count_tokens")) {
      res.writeHead(200,{"content-type":"application/json"});res.end('{"input_tokens":1}');return;
    }
    const body=JSON.parse(Buffer.concat(raw).toString("utf8"));
    const schema=body.tools?.find((item:{name:string})=>item.name===tool);
    const blocks:Block[]=body.messages?.flatMap((m:{content:string|Block[]})=>typeof m.content==="string"?
      [{type:"text",text:m.content}]:m.content)??[];
    const at=blocks.findLastIndex(b=>b.type==="text"&&b.text?.startsWith("M4_")===true);
    if(at<0||!schema)return stream(res);
    const prompt=blocks[at].text!;
    const key=prompt.split(/\s/)[0];
    const results=blocks.slice(at+1).filter(b=>b.type==="tool_result");
    seen.set(key,{schema:JSON.stringify(schema),system:JSON.stringify(body.system),prompt,results});
    stream(res,scripts[key]?.[results.length]);
  });
  mock.listen(0,"127.0.0.1");
  await once(mock,"listening");
  const address=mock.address();
  assert(address && typeof address==="object");
  const server=spawn(process.execPath,["--import","tsx","src/server/server.ts"],{stdio:["ignore","pipe","pipe"],
    env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,PORT:"0",HEYCLAUDE_TOKEN:"fixture-token",
      ANTHROPIC_BASE_URL:"http://127.0.0.1:"+address.port,HEYCLAUDE_DATA_DIR:path.join(root,"sessions"),
      HEYCLAUDE_EVENT_LOG:logs,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"}});
  const sockets:WebSocket[]=[];
  t.after(async()=>{
    for(const socket of sockets)socket.terminate();
    if(server.exitCode===null&&server.signalCode===null) {
      const done=once(server,"exit");server.kill();await done;
    }
    mock.close();mock.closeAllConnections();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  let log="";
  server.stdout.on("data",chunk=>log+=chunk);
  server.stderr.on("data",chunk=>log+=chunk);
  const url=()=>/heyClaude server on (ws:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
  for(let i=0;i<500&&!url()&&server.exitCode===null;i++)await delay(20);
  assert(url(),"server startup");

  const connect=async(patch:Partial<Hello>={})=>{
    const ws=new WebSocket(url()!);
    sockets.push(ws);
    const frames:ServerMsg[]=[];
    const wait=async(condition:(m:ServerMsg)=>boolean,start=0)=>{
      for(let i=0;i<2000;i++) {
        const found=frames.slice(start).find(condition);
        if(found)return found;
        if(ws.readyState===WebSocket.CLOSED)break;
        await delay(10);
      }
      throw Error("Missing frame. Received "+frames.slice(start).map(m=>m.type).join(","));
    };
    ws.on("message",raw=>{
      const m=JSON.parse(raw.toString()) as ServerMsg;
      frames.push(m);
      if(m.type==="permission_request")send(ws,{type:"permission_response",id:m.id,decision:"deny",message:"fixture"});
      if(m.type!=="tool_call"||m.name!=="project_overview")return;
      const {view,query,ref}=m.input;
      if(query==="FIXTURE_IN_FLIGHT")return;
      const item={...memory,ref:view==="topics"?"R44":view==="events"?"R55":ref==="R55"?"R77":"R66",
        kind:view==="basis"?"source":view==="topics"?"topic":"event",
        excerpt:"FIXTURE_RESULT_"+view+(view==="basis"?"文".repeat(681):"")};
      const payload={view,items:view==="brief"?[]:[item],coverage:"complete",
        ...(query==="FIXTURE_INVALID"?{debug:"FORBIDDEN"}:{})};
      send(ws,{type:"tool_result",id:m.id,text:JSON.stringify(payload)});
    });
    await once(ws,"open");
    send(ws,{type:"hello",token:"fixture-token",protocol:PROTOCOL_VERSION,apiKey:"fixture-key",
      model:"claude-sonnet-4-6",surface:"chat",capabilities:{...v1,memoryV2:true},
      workspace:{root,platform:process.platform,shell:"/bin/sh"},...patch});
    const first=await wait(m=>m.type==="ready"||m.type==="resync");
    const run=async(message:Message)=>{
      const start=frames.length;
      send(ws,message);
      await wait(m=>m.type==="turn_end",start);
      return frames.slice(start);
    };
    const detach=async()=>{
      assert(first.type==="ready");
      const resume={sessionId:first.sessionId,secret:first.secret,lastSeq:Math.max(...frames.map(m=>m.seq??0))};
      ws.close();
      await once(ws,"close");
      return resume;
    };
    return {ws,first,frames,wait,run,detach};
  };
  const chat=await connect();
  assert(chat.first.type==="ready"&&chat.first.capabilities?.memoryV2);
  const question=turn("M4_CONTINUE 继续");
  const phase=await chat.run(question);
  const calls=phase.filter(m=>m.type==="tool_call");
  assert.deepEqual(calls.map(m=>m.input),scripts.M4_CONTINUE);
  assert(calls.every(m=>"messageId" in m&&m.messageId===question.id&&m.projectReadGrant===question.projectReadGrant&&
    m.seq===undefined&&!("refs" in m)&&!("memoryV2Read" in m)));
  const actual=seen.get("M4_CONTINUE")!;
  assert.match(actual.schema,/topics.*events.*basis/);
  assert.match(actual.system,/memoryV2Read/);
  assert(!actual.prompt.includes(question.projectReadGrant!));
  const packet=JSON.parse(actual.prompt.split("<desktop_reference>")[1].split("</desktop_reference>")[0]);
  assert.deepEqual(packet.memoryV2,context.memoryV2);
  assert(actual.results.length===4&&actual.results.every(b=>!b.is_error));
  assert(JSON.stringify(actual.results.at(-1)).includes("FIXTURE_RESULT_basis"+"文".repeat(681)));

  const fork=await connect({fork:{sessionId:chat.first.sessionId,secret:chat.first.secret}});
  assert(fork.first.type==="ready"&&!fork.first.capabilities?.memoryV2);
  assert((await fork.run(turn("M4_FORK"))).some(m=>m.type==="user_message_status"&&m.state==="cancelled"));
  assert(!seen.has("M4_FORK"));
  await fork.detach();

  for (const msg of [turn("M4_STALE",{items:[],overviewRead:true,memoryV2Read:true}),
    turn("M4_NO_READ",{...context,memoryV2Read:undefined})]) {
    assert(!(await chat.run(msg)).some(m=>m.type==="tool_call"));
    assert(seen.get(msg.text!)?.results.at(-1)?.is_error);
  }
  assert((await chat.run(turn("M4_INVALID"))).some(m=>m.type==="tool_call"));
  const blocked=seen.get("M4_INVALID")!.results.at(-1);
  assert(blocked?.is_error&&!JSON.stringify(blocked).includes("FORBIDDEN"));

  const current=turn("M4_DETACH");
  send(chat.ws,current);
  await chat.wait(m=>m.type==="tool_call"&&m.input.query==="FIXTURE_IN_FLIGHT");
  const joined=await connect({resume:await chat.detach()});
  assert(joined.first.type==="ready"&&joined.first.resumed==="live"&&joined.first.capabilities?.memoryV2);
  await joined.wait(m=>m.type==="turn_end");
  assert(!joined.frames.some(m=>m.type==="tool_call"));
  assert(!JSON.stringify(joined.frames).includes(current.projectReadGrant!));
  const downgraded=await connect({resume:await joined.detach(),capabilities:v1});
  assert.equal(downgraded.first.type,"resync");

  const old=await connect({capabilities:v1});
  assert(old.first.type==="ready"&&old.first.capabilities?.projectBriefV1&&!old.first.capabilities.memoryV2);
  const forged=await old.run(turn("M4_FORGED"));
  assert(forged.some(m=>m.type==="user_message_status"&&m.state==="cancelled")&&!seen.has("M4_FORGED"));
  const brief:ProjectContext={items:[],overviewRead:true};
  assert(!(await old.run(turn("M4_OLD",brief))).some(m=>m.type==="tool_call"));
  assert.doesNotMatch(seen.get("M4_OLD")!.schema,/topics|events|basis/);
  assert.doesNotMatch(seen.get("M4_OLD")!.system,/memoryV2/);
  assert((await old.run(turn("M4_BRIEF",brief))).some(m=>m.type==="tool_call"&&m.input.view==="brief"));
  const upgraded=await connect({resume:await old.detach()});
  assert(upgraded.first.type==="ready"&&upgraded.first.resumed==="live"&&!upgraded.first.capabilities?.memoryV2);
  assert((await upgraded.run(turn("M4_UPGRADE"))).some(m=>m.type==="user_message_status"&&m.state==="cancelled"));
  assert(!seen.has("M4_UPGRADE"));
  const diagnostics=log+await readFile(logs,"utf8");
  assert.doesNotMatch(diagnostics,/FIXTURE_|fixture-token|fixture-key|FORBIDDEN/);
  assert(!diagnostics.includes(current.projectReadGrant!)&&!diagnostics.includes(question.projectReadGrant!));
});
