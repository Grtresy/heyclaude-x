import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {SessionMeta,UserItem} from "../src/shared/types";
import {AgentLog,TurnLog} from "../src/main/agent-log";
import {MemoryModelError} from "../../src/memory-model";
function lab(t:TestContext){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"agent-test-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,"logs","agent.jsonl");
  const read=()=>fs.readFileSync(file,"utf8").trim().split("\n").map(l=>JSON.parse(l));
  return {root,file,read};
}
test("join a completed turn to a delivered memory without logging arbitrary strings or bodies",t=>{
  const {file,read}=lab(t);
  const log=new AgentLog(file),secret="not-for-log-XYZ";
  const meta={id:secret,projectId:secret,surface:"code",model:"opus"} as SessionMeta;
  const trace=new TurnLog(log,()=>meta);
  const item:UserItem={kind:"user",text:secret,id:"private-id",memorySource:true,memoryReceipt:{id:secret,phase:"received",calls:0,bytes:2,
    personalCount:6,memoryV2:{count:1,partial:false,bytes:30},refs:[{kind:"memory",ref:"R123",memoryV2:{id:secret,kind:"event"},observedAt:42,digest:secret}]}};
  trace.item(item,[]);
  trace.receipt("delivery",item);
  trace.item({kind:"tool",name:"bash",status:"done",id:secret,input:{command:secret},result:secret},[]);
  trace.item({kind:"turn",id:secret,subtype:"success",durationMs:12},[item,{kind:"assistant",id:"ans",text:secret+" [R123]"}]);
  log.write("error",{message:secret,outcome:secret,model:secret,tool:secret,ms:secret,unknownKey:secret});
  const rows=read();
  assert.equal(new Set(rows.slice(0,-1).map(r=>r.turn)).size,1);
  assert.equal(rows.find(r=>r.event==="turn").citedMemory,1);
  assert.equal(rows.find(r=>r.event==="delivery").personal,6);
  assert(!JSON.stringify(rows).includes(secret));assert(!JSON.stringify(rows).includes("private-id"));
  meta.memoryOff=true;trace.item(item,[]);trace.receipt("recall",item);
  assert.equal(read().length,rows.length);
  if(process.platform!=="win32")assert.equal(fs.statSync(file).mode&0o777,0o600);
});
test("model usage is aggregated without recording material, result or error text",async t=>{
  const {file,read}=lab(t),log=new AgentLog(file);
  const input={instructions:"SECRET",material:"SECRET",role:"extract" as const};
  const opts={model:"claude-opus-5-5",signal:new AbortController().signal,valid:()=>true,onSend:()=>{}};
  await log.model(async()=>({text:"SECRET",usage:{input:25,output:4,cache:{read:10,write:8}}}))(input,opts);
  await assert.rejects(log.model(async()=>{throw new MemoryModelError("busy");},"SECRET")(input,opts));
  const rows=read();assert.equal(rows[0].job,rows[1].job);
  assert.equal(rows[1].read,10);assert.equal(rows[3].outcome,"busy");
  assert(!JSON.stringify(rows).includes("SECRET"));
});
test("bounded rotation, hard link refusal, failure isolation",t=>{
  const {root,file}=lab(t),log=new AgentLog(file,240);
  for(let i=0;i<20;i++)log.write("turn",{ms:i});
  for(const f of [file,file+".1"])assert(fs.statSync(f).size<=240);
  const before=fs.readFileSync(file,"utf8");
  fs.linkSync(file,path.join(root,"link"));log.write("error");
  assert.equal(fs.readFileSync(file,"utf8"),before);
  assert.doesNotThrow(()=>new AgentLog(path.join(file,"dir","log")).write("error"));
});
test("cache sections join metered work without disclosing source text or raw digests",async t=>{
  const {file,read}=lab(t),log=new AgentLog(file);
  const hash="0123456789abcdef",secret="synthetic-private";
  const run=log.model(async()=>({text:secret,usage:{input:10,output:5,cache:{read:6,write:2},
    layout:[{kind:"history",ttl:300,bytes:657,hash},{kind:"batch",ttl:0,bytes:231,hash}]}}),secret);
  await run({role:"consolidate",instructions:secret,material:secret},
    {model:"claude-opus-5-5",signal:new AbortController().signal,valid:()=>true,onSend:()=>{}});
  const rows=read();
  assert.equal(rows[1].event,"cache_section");assert.equal(rows[1].ttl,300);
  assert.equal(rows[2].stage,"batch");assert.equal(rows[2].bytes,231);
  assert.equal(rows[1].section,rows[2].section);assert.equal(rows[1].job,rows[3].job);
  assert(!JSON.stringify(rows).includes(secret));assert(!JSON.stringify(rows).includes(hash));
});
