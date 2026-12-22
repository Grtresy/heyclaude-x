import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {SavedSession} from "../src/shared/types";
import {PersonalLearning,mergeProfile} from "../src/main/custom/memory/learning";
import {PersonalMemory} from "../src/main/custom/memory/personal";
import type {MemoryModel} from "../src/main/custom/memory/v2/contracts";
const clear="我偏好先给结论，再说明依据";
const candidate="我可能更喜欢短一点";
const proposal=(quote:string,i=0,yes=true,replace=-1)=>({i,text:quote,quote,clear:yes,replace});
function lab(t:TestContext){
 const root=mkdtempSync(join(tmpdir(),"auto-profile-"));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 let now=Date.now(),calls=0;
 const dir=join(root,"project-memory"),book=new PersonalMemory(dir,"test","test");
 book.save({...book.view(),enabled:true,autoSince:now});
 const saved=new Map<string,SavedSession>();
 const open=()=>new PersonalLearning(dir,book,{grant:m=>m.memoryOff?undefined:book.scope,load:id=>saved.get(id)??null},()=>now);
 const queue=open();
 function add(text:string){
  const id=randomUUID(),at=++now;
  const s={meta:{id,conversationKey:randomUUID(),memoryOff:false},items:[
   {kind:"user",id:randomUUID(),at,text,memorySource:true,delivery:"delivered"},
   {kind:"assistant",id:randomUUID(),at,text:"private answer"},
   {kind:"turn",id:randomUUID(),at,subtype:"success"}
  ]} as SavedSession;
  saved.set(id,s);queue.saved(s);queue.saved(s);return s;
 }
 const model:MemoryModel=async(input,opts)=>{
  assert.equal(opts.model,"claude-opus-5-5");assert(!input.material.includes("private answer"));opts.onSend();calls++;
  return {usage:{input:10,output:20},text:"[]"};
 };
 return {book,add,open,queue,model,calls:()=>calls,advance:(ms:number)=>now+=ms};
}
test("new messages survive restart, 10 trigger a batch after idle, sparse batches wait a day",async t=>{
 const x=lab(t);
 for(let i=0;i<9;i++)x.add("这是普通消息"+i);
 x.advance(90000);await x.queue.cycle(x.model,()=>true);assert.equal(x.calls(),0);
 x.add("第十条消息");
 const reopened=x.open();
 assert.equal(reopened.status().waiting,10);
 await reopened.cycle(x.model,()=>true);assert.equal(x.calls(),0);
 x.advance(90000);await reopened.cycle(x.model,()=>true);assert.equal(x.calls(),1);assert.equal(reopened.status().waiting,0);
});
test("24 hours, rolling quota and revoked sources",async t=>{
 const x=lab(t);
 x.add("普通对话内容");x.advance(86400000);
 await x.queue.cycle(x.model,()=>true);assert.equal(x.calls(),1);
 const revoked=x.add("请长期记住，我偏好英文");revoked.meta.memoryOff=true;
 x.advance(91000);await x.queue.cycle(x.model,()=>true);assert.equal(x.calls(),1);
 for(let i=0;i<3;i++){for(let j=0;j<10;j++)x.add("以后默认用中文回答");x.advance(91000);await x.queue.cycle(x.model,()=>true);}
 assert.equal(x.calls(),3);assert.equal(x.queue.status().waiting,10);
 x.advance(86400000);await x.queue.cycle(x.model,()=>true);assert.equal(x.calls(),4);
});
test("only complete direct statements publish, preserve pending and block wrong replacements",t=>{
 const x=lab(t);
 const merge=(p:ReturnType<PersonalMemory["view"]>,texts:string[],rows:unknown[],project=false)=>mergeProfile(p,texts,JSON.stringify(rows),[project]);
 const p=x.book.view(),next=merge(p,[clear,candidate],[proposal(clear),proposal(candidate,1,false),proposal("编造的内容")]);
 assert.deepEqual(next.items,[clear]);assert.deepEqual(next.pending,[candidate]);
 const profile=x.book.save({...p,...next},next.origins);
 const change="以后默认用英语回复";
 assert.deepEqual(merge(profile,[change],[proposal(change,0,true,0)]).items,[clear]);
 assert.deepEqual(merge({...profile,items:["我偏好中文回答"]},[change],[{...proposal(change,0,true,0),old:"我偏好中文回答"}]).items,[change]);
 assert.deepEqual(merge(p,["我偏好南京二期方案"],[proposal("我偏好南京二期方案")],true).items,[]);
 assert.deepEqual(merge(p,["这次"+clear],[proposal(clear)]).items,[]);
 const removed=x.book.save({...profile,items:[],pending:[]});
 assert.deepEqual(merge(removed,[clear],[proposal(clear)]).items,[]);
});
test("a foreground interruption or profile edit discards late model results",async t=>{
 const x=lab(t);
 x.add("请长期记住，"+clear);x.advance(86400000);
 await x.queue.cycle(async(_,o)=>{o.onSend();x.queue.interrupt();return {usage:{input:0,output:0},text:JSON.stringify([proposal(clear)])};},()=>true);
 assert.deepEqual(x.book.read().items,[]);assert.equal(x.queue.status().waiting,1);
});

test("active requests use delivered user evidence and a separate rolling budget",t=>{
 const x=lab(t),s=x.add("后面碰到这种情况就照这个来");
 const item=s.items[0];if(item.kind!=="user")throw Error();
 const a={quote:item.text,scope:"personal",op:"remember",text:clear,basis:clear};
 assert.equal(x.queue.personal(s.meta,item,a),"unavailable");
 assert.equal(x.queue.personal(s.meta,item,a,clear),"saved");
 assert.deepEqual(x.book.view().items,[clear]);
 assert.equal(x.queue.personal(s.meta,item,{...a,basis:undefined,text:candidate,review:true}),"pending");
 assert.equal(x.queue.personal(s.meta,item,{...a,op:"forget",target:clear,basis:undefined}),"saved");
 assert.deepEqual(x.book.view().items,[]);
 assert.deepEqual(x.book.view().pending,[candidate]);
 for(let i=0;i<30;i++)assert(x.queue.reserveActive());
 assert(!x.open().reserveActive());assert.equal(x.queue.status().calls,0);
 x.advance(86400000);assert(x.queue.reserveActive());
});

test("weekly Opus consolidation merges origins but preserves manual decisions, pending and quota",async t=>{
 const x=lab(t),p=x.book.view(),items=[clear,"先把结论说清楚，再给证据","仅手动维护"];
 x.book.save({...p,items,pending:[candidate]},items.slice(0,2).map((text,i)=>({text,ids:[String(i).repeat(64)]})));
 x.advance(7*86400000);
 await x.queue.cycle(async(input,o)=>{
   assert.equal(o.model,"claude-opus-5-5");assert.equal(input.role,"consolidate");o.onSend();
   return {usage:{input:12,output:8},text:'[{"keep":0,"drop":1},{"keep":0,"drop":2}]'};
 },()=>true);
 const next=x.book.view();assert.deepEqual(next.items,[clear,items[2]]);assert.deepEqual(next.pending,[candidate]);
 assert.equal(next.origins?.[0].ids.length,2);assert.equal(x.queue.status().calls,1);
 await x.open().cycle(x.model,()=>true);assert.equal(x.calls(),0);
});
