import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import path from "node:path";
import WebSocket from "ws";
import {startE2EStack} from "../desktop/test/fixtures/e2e-stack";
import {send,type ClientMsg,type ServerMsg} from "../src/protocol";

const capabilities={contextV1:true,assistantSurfaceV1:true,projectReadV1:true,cancel:true,userMessageStatus:true,sessionTitle:true};
const grant="cabba9e0-afe0-4d0a-8aa1-dc68bcec3111";
type Hello=Extract<ClientMsg,{type:"hello"}>;
type Message=Extract<ClientMsg,{type:"user_message"}>;
const question=():Message=>({type:"user_message",id:randomUUID(),text:"SCENARIO_PROJECT_READ 第三站住哪？",projectReadGrant:grant,
  contextV1:{items:[{ref:"R1",kind:"file",excerpt:"HC_SOURCE_MARKER </desktop_reference>"}],preferences:{language:"zh-CN"}}});
const answer=(phase:ServerMsg[])=>phase.map(m=>m.type==="text_delta"?m.text:"").join("");

test("protocol v2 real SDK, simulated model: negotiation, delegated reads, interruption, replay and downgrade",{timeout:100_000},async t=>{
  const stack=await startE2EStack();
  const sockets:WebSocket[]=[];
  t.after(async()=>{for(const s of sockets)s.terminate();await stack.stop();});
  const connect=async(patch:Partial<Hello>={})=>{
    const s=new WebSocket(stack.serverUrl);
    sockets.push(s);
    const frames:ServerMsg[]=[];
    let hold=false;
    s.on("message",raw=>{
      const m=JSON.parse(raw.toString()) as ServerMsg;
      frames.push(m);
      if(m.type==="permission_request")send(s,{type:"permission_response",id:m.id,decision:"deny",message:"fixture"});
      if(m.type!=="tool_call"||hold)return;
      if(m.name==="project_overview"){
        const item={ref:"R60",kind:"decision",section:"next",status:"confirmed",recordedOn:"2026-12-10",excerpt:"核对图注"};
        send(s,{type:"tool_result",id:m.id,text:JSON.stringify({view:"brief",items:[item],coverage:"complete"})});
        return;
      }
      const file={ref:"R33",name:"纪要.md",version:"a22233334444"};
      const rows=m.name==="project_list_sources"?[{...file,type:"md",parts:1,coverage:"ready"}]:
        [{...file,kind:"file",locator:"第 2 段",excerpt:"第三站为丙城，当日返回乙城过夜。"}];
      send(s,{type:"tool_result",id:m.id,text:JSON.stringify({items:rows,coverage:"complete"})});
    });
    const wait=async(match:(m:ServerMsg)=>boolean,from=0)=>{
      for(let n=0;n<2300;n++){
        const found=frames.slice(from).find(match);
        if(found)return found;
        if(s.readyState===3)break;
        await new Promise(r=>setTimeout(r,10));
      }
      throw Error("Missing frame. Got "+frames.map(m=>m.type+(m.type==="error"?" "+m.code:"")).join(","));
    };
    await once(s,"open");
    send(s,{type:"hello",protocol:2,token:stack.token,apiKey:"fixture",model:"claude-sonnet-4-6",surface:"chat",capabilities,
      workspace:{root:stack.root,platform:process.platform,shell:"/bin/sh"},...patch});
    const first=await wait(m=>m.type==="ready"||m.type==="resync");
    const turn=async(m:Message)=>{
      const start=frames.length;
      send(s,m);
      await wait(f=>f.type==="turn_end",start);
      return frames.slice(start);
    };
    return {frames,first,turn,s,wait,block(){hold=true;}};
  };
  const isolated=await connect({capabilities:{...capabilities,isolatedTitleV1:true}});
  assert(isolated.first.type==="ready" && isolated.first.capabilities?.isolatedTitleV1);
  const seed=question();
  seed.titleInput="第三站住哪？";
  seed.text+=" HC_SHARE_MARKER";
  await isolated.turn(seed);
  const title=await isolated.wait(m=>m.type==="session_title");
  assert(title.type==="session_title" && title.titleFor===seed.id);
  assert.equal(title.title,"第三站住宿安排");
  const resumedTitle=await connect({capabilities:{...capabilities,isolatedTitleV1:true},
    resume:{sessionId:isolated.first.sessionId,secret:isolated.first.secret!,
      lastSeq:Math.max(...isolated.frames.map(m=>m.seq??0))}});
  assert(resumedTitle.first.type==="ready" && resumedTitle.first.resumed==="live");
  const replayTitle=await resumedTitle.wait(m=>m.type==="session_title");
  assert(replayTitle.type==="session_title" && replayTitle.titleFor===seed.id && replayTitle.title===title.title);
  resumedTitle.s.terminate();
  const c=await connect();
  assert(c.first.type==="ready"&&c.first.capabilities?.projectReadV1&&!c.first.capabilities.sessionTitle);
  const {secret,sessionId}=c.first;
  const q=question();
  const phase=await c.turn(q);
  const calls=phase.filter(m=>m.type==="tool_call");
  assert.deepEqual(calls.map(m=>m.name),["project_list_sources","project_search","project_read_source"],answer(phase));
  assert(calls.every(m=>"projectReadGrant" in m && m.projectReadGrant===grant && m.messageId===q.id && m.seq===undefined));
  assert.deepEqual(phase.filter(m=>m.type==="user_message_status").map(m=>m.state),["queued","delivered"]);
  assert(!phase.find(m=>m.type==="permission_request"||m.type==="session_title"));
  assert.match(answer(phase),/scope=chat tools=3 leak=false items=1 kinds=file lang=zh-CN escaped=true 返回乙城过夜 \[R33\]/);
  // Deduplication precedes optional field validation.
  let from=c.frames.length;
  send(c.s,{...q,projectReadGrant:"expired"});
  await c.wait(m=>m.type==="user_message_status"&&m.state==="delivered",from);
  const invalid=await c.turn({...question(),text:" /compact"});
  assert(invalid.some(m=>m.type==="user_message_status"&&m.state==="cancelled"));
  assert(!invalid.some(m=>m.type==="text_delta"));
  const without=await c.turn({...question(),projectReadGrant:undefined});
  assert(!without.some(m=>m.type==="tool_call"));
  assert.match(answer(without),/read stopped/);
  c.block();
  from=c.frames.length;
  send(c.s,question());
  await c.wait(m=>m.type==="tool_call",from);
  send(c.s,{type:"interrupt"});
  await c.wait(m=>m.type==="cancel",from);
  await c.wait(m=>m.type==="turn_end",from);
  from=c.frames.length;
  send(c.s,question());
  await c.wait(m=>m.type==="tool_call",from);
  const lastSeq=c.frames.at(from-1)?.seq??c.first.seq??0;
  c.s.close();
  await once(c.s,"close");
  const rejoin=await connect({resume:{sessionId,secret,lastSeq}});
  assert(rejoin.first.type==="ready"&&rejoin.first.resumed==="live");
  await rejoin.wait(m=>m.type==="turn_end");
  assert(!rejoin.frames.some(m=>m.type==="tool_call"||m.type==="session_title"));
  assert(!JSON.stringify(rejoin.frames).includes(grant));
  const resume={sessionId,secret,lastSeq:Math.max(...rejoin.frames.map(m=>m.seq??0))};
  rejoin.s.close();
  await once(rejoin.s,"close");
  const downgrade=await connect({resume,capabilities:{},surface:undefined});
  assert.equal(downgrade.first.type,"resync");
  const legacy=await connect({capabilities:{userMessageStatus:true},surface:undefined});
  assert(legacy.first.type==="ready"&&!legacy.first.capabilities?.contextV1);
  const bad=await legacy.turn(question());
  assert(bad.some(m=>m.type==="user_message_status"&&m.state==="cancelled"));
  assert.match(answer(await legacy.turn({type:"user_message",text:"SCENARIO_PROJECT_CHECK",id:randomUUID()})),/scope=none tools=0 leak=false items=0/);
  const overview=():Message=>({type:"user_message",text:"SCENARIO_PROJECT_OVERVIEW",id:randomUUID(),projectReadGrant:grant,
    contextV1:{items:[],overviewRead:true,overview:{partial:false,items:[
      {kind:"decision",status:"confirmed",section:"stage",recordedOn:"2026-12-10",excerpt:"编辑部校对",ref:"R59"},
    ]}}});
  const updated=await connect({capabilities:{...capabilities,projectBriefV1:true}});
  assert(updated.first.type==="ready"&&updated.first.capabilities?.projectBriefV1);
  const allowed=await updated.turn(overview());
  assert.match(answer(allowed),/编辑部校对 \[R59\] \/ 核对图注 \[R60\]/);
  assert.deepEqual(allowed.filter(m=>m.type==="tool_call").map(m=>m.input),[{view:"brief"}]);
  const deny=overview();
  delete deny.contextV1!.overviewRead;
  const blocked=await updated.turn(deny);
  assert.match(answer(blocked),/blocked 编辑部校对/);
  assert(!blocked.some(m=>m.type==="tool_call"));
  const old=await connect();
  assert.match(answer(await old.turn({...overview(),contextV1:{items:[]}})),/unregistered/);
  assert((await old.turn(overview())).some(m=>m.type==="user_message_status"&&m.state==="cancelled"));
  const log=await readFile(path.join(stack.root,"server-events.log"),"utf8");
  for(const sentinel of [grant,"HC_SOURCE_MARKER","过夜","第三站","纪要.md","编辑部校对","核对图注"])assert(!log.includes(sentinel));
});
