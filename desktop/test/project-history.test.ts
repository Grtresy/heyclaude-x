import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdirSync,readFileSync,writeFileSync,unlinkSync} from "node:fs";
import path from "node:path";
import type {ChatItem,SavedSession} from "../src/shared/types";
import {projectLab} from "./fixtures/project-lab";
import {sha} from "../src/main/custom/memory/paths";
import {PrivateHistory,historyRows,eligible} from "../src/main/custom/memory/history";

const question="当时改回乙城是因为次日有早会。";
const makeTurn=(text:string,at:number):ChatItem[]=>[
  {id:randomUUID(),kind:"user",text,at,memorySource:true,delivery:"delivered"},
  {id:randomUUID(),kind:"assistant",text:"过程草稿",at},
  {id:randomUUID(),kind:"tool",name:"read_file",input:{path:"不可引用"},status:"done",result:"私有输出",at},
  {id:randomUUID(),kind:"assistant",text:"助手最终回复",at},
  {id:randomUUID(),kind:"turn",subtype:"success",at},
];
function lab(t:TestContext) {
  const {scope,userData}=projectLab(t);
  const at=Date.now(),id=randomUUID(),key=randomUUID(),owner="A",s={owner,identity:sha("S1"),project:scope.id};
  const data:SavedSession={meta:{id,title:"例会",workspace:"目录",model:"test",createdAt:at,updatedAt:at,
    connectionId:owner,conversationKey:key,surface:"chat",projectId:scope.id,memoryIdentity:s.identity},
    items:makeTurn(question,at),resume:{secret:"not-to-appear",sessionId:id,serverUrl:"local"}};
  const dir=path.join(userData,"sessions");
  mkdirSync(dir);
  const file=path.join(dir,id+".json");
  const save=()=>writeFileSync(file,JSON.stringify(data));
  save();
  const open=()=>new PrivateHistory(owner,userData);
  const bank=open();
  const include=()=>bank.include(s,id,key,async(n,m)=>!!n&&!!m);
  return {id,key,owner,s,file,open,bank,data,userData,save,include};
}

test("completed desktop user message plus last answer only, excludes phone, tasks, mixed turns and credentials",t=>{
  const {data,s}=lab(t);
  assert.deepEqual(historyRows(data.items).map(r=>r.text),[question,"助手最终回复"]);
  for(const patch of [{memoryOff:true},{taskId:"test"},{startedBy:{id:"x",title:"x"}},{forkedFrom:{id:"x",title:"x"}},{memoryIdentity:sha("other")}])
    assert(!eligible({...data.meta,...patch},s));
  for(const patch of [{delivery:"unconfirmed"},{appended:true},{memorySource:undefined},{continued:true}]) {
    const items=structuredClone(data.items);
    Object.assign(items[0],patch);
    assert.deepEqual(historyRows(items),[]);
  }
  const items=makeTurn("密码 = 不能被看到",Date.now());
  assert(!JSON.stringify(historyRows(items)).includes("不能被看到"));
  assert.equal(historyRows(items.slice(0,-1)).length,0);
  items.splice(1,0,{id:randomUUID(),kind:"event",source:"monitor",text:"其他"});
  assert(!historyRows(items).length);
});

test("only approved items, owner, exact endpoint and project survive restart. A new message waits for reapproval",async t=>{
  const {s,open,bank,data,userData,include,save}=lab(t);
  const ask="为什么回乙城";
  assert.equal((await bank.select(s,ask)).records.length,0);
  await include();
  const snapshot=readFileSync(path.join(userData,"history-memory.json"),"utf8");
  for(const word of [question,"助手最终回复","不可引用","私有输出","not-to-appear"])assert(!snapshot.includes(word));
  const q=await open().select(s,ask);
  assert.equal(q.records[0].item.excerpt,question);
  assert.equal(q.records[0].item.kind,"user");
  assert(q.verify());
  for(const scope of [{...s,project:undefined},{...s,project:randomUUID()},{...s,exclude:data.meta.conversationKey},{...s,identity:sha("S2")}])
    assert(!(await bank.select(scope,ask)).records.length);
  await assert.rejects(bank.select({...s,owner:"B"},ask));
  data.items.push(...makeTurn("新资料山城",Date.now()));save();
  assert(!q.verify());
  assert.equal((await bank.select(s,"山城")).records.length,0);
  const quote=q.records[0].local.history!;
  assert.equal((await bank.quote(s,quote)).text,question);
  await include();
  assert.equal((await bank.select(s,"山城")).records[0].item.excerpt,"新资料山城");
  const active=await bank.select(s,ask);
  bank.forget({session:data.meta.id});
  assert(!active.verify());
  await assert.rejects(bank.quote(s,quote));
  assert(!(await open().select(s,ask)).records.length);
});

test("no quote from replaced message, deleted conversation or a stale acceptance dialog",async t=>{
  const {s,id,key,bank,file,data,save,include}=lab(t);
  await include();
  const q=await bank.select(s,"早会");
  const link=q.records[0].local.history!;
  await assert.rejects(bank.include(s,id,key,async()=>{Object.assign(data.items[0],{text:"另一个原因"});save();return true;}));
  await assert.rejects(bank.quote(s,link));
  assert(!q.verify());
  assert(!(await bank.select(s,"原因")).records.length);
  unlinkSync(file);
  assert((await bank.select(s,"早会")).partial);
});

import {mobileItem,mobileMeta} from "../src/main/custom/memory/mobile";
test("the mobile mirror never gets a desktop project identity or receipt",t=>{
  const {data}=lab(t);
  const meta=mobileMeta(data.meta);
  assert(!meta.memoryIdentity&&!meta.projectId&&!meta.conversationKey);
  const item=data.items[0];
  assert(item.kind==="user");
  const mobile=mobileItem({...item,memoryReceipt:{id:item.id,phase:"sent",calls:0,bytes:0,refs:[]}});
  assert(mobile.kind==="user"&&!mobile.memorySource&&!mobile.memoryReceipt);
  assert.equal(mobile.text,question);
});
