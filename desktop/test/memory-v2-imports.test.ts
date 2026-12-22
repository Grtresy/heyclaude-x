import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import path from "node:path";
import type {HistoryPreview} from "../src/shared/memory-v2";
import type {SessionMeta} from "../src/shared/types";
import {HistoryImports} from "../src/main/custom/memory/v2/imports";
import {MemoryDatabase} from "../src/main/custom/memory/v2/sqlite";
import {MemoryQueue} from "../src/main/custom/memory/v2/queue";
import {Graph} from "../src/main/custom/memory/v2/graph";
import {Sources} from "../src/main/custom/memory/v2/sources";
import {Pipeline} from "../src/main/custom/memory/v2/pipeline";
import {queueExtraction} from "../src/main/custom/memory/v2/extract";
import {PersonalPreferences} from "../src/main/custom/memory/v2/preferences";
import {MemoryRuntime} from "../src/main/custom/memory/v2/runtime";
import {MemoryDesk} from "../src/main/custom/memory/v2/desk";
import {INDEX_FILE,TranscriptStore} from "../src/main/transcript-store";
import {partition} from "../src/main/custom/memory/v2/contracts";
import {route} from "./fixtures/memory-v2";
import {organizeLab} from "./fixtures/memory-v2-organize";
import {fake,predicted} from "./fixtures/memory-v2-pipeline";

const yes=async()=>true;
const unexpected=async()=>assert.fail("confirmation must not be reached");
const ids=(p:HistoryPreview)=>p.sessions.map(x=>x.id);
function lab(t:TestContext) {
  const x=organizeLab(t),metas:SessionMeta[]=[];
  const list=(owner:string)=>{assert.equal(owner,"A");return metas;};
  const imports=new HistoryImports(x.sources,list);
  const add=(text:string,at=x.now()-100_000,title="会议记录")=>{
    const saved=x.saved(text,undefined,at);
    saved.meta.title=title;
    metas.push(saved.meta);
    x.save(saved);
    return saved;
  };
  const preview=()=>imports.preview(x.a);
  const apply=(p:HistoryPreview,selection=ids(p),confirm=yes as (s:string)=>Promise<boolean>)=>
    imports.commit(x.a,x.revision(),p.ticket,selection,confirm);
  const batches=()=>imports.batches(x.a);
  const count=()=>x.storage.get<{n:number}>("SELECT count(*) n FROM sources")!.n;
  return {...x,metas,list,imports,add,preview,apply,batches,count};
}

test("M5 preview reads only classified, enabled, directly attributed Chat records and keeps no content",async t=>{
  const x=lab(t),read:string[]=[];
  const snap=x.sources.snapshot.bind(x.sources);
  x.sources.snapshot=(a,id,key,since,signal)=>{
    read.push(id);
    return snap(a,id,key,since,signal);
  };
  const late=x.add(route.revision.text,x.now()-50_000,"password=FAKE_SECRET");
  const early=x.add(route.plan.text,x.now()-200_000,"初稿");
  early.meta.surface="code";
  early.items.splice(1,0,{kind:"assistant",id:randomUUID(),text:route.proposal.text,at:early.meta.createdAt+1});
  early.items.push(...x.saved("password=FAKE_SECRET",undefined,x.now()-120_000).items,
    {kind:"user",id:randomUUID(),text:"尚未结束",memorySource:true,at:x.now()-60_000,delivery:"delivered"});
  x.save(early);
  const other=x.add(route.other.text,undefined,route.marker);
  other.meta.projectId=randomUUID();
  const denied:Partial<SessionMeta>[]=[
    {connectionId:"B"},{memoryIdentity:"a".repeat(64)},{surface:"code",memoryOff:true},{taskId:"task"},
    {forkedFrom:{id:early.meta.id,title:"fork"}},{startedBy:{id:early.meta.id,title:"child"}},
    {memoryOff:true},{projectId:undefined},{memoryIdentity:undefined},{conversationKey:undefined},
  ];
  for(const patch of denied)Object.assign(x.add(route.other.text,undefined,route.marker).meta,patch);
  const off=x.add(route.other.text,undefined,route.marker);
  x.off.add(off.meta.conversationKey!);
  const old=x.add(route.other.text,undefined,route.marker);
  assert(old.items[0].kind==="user");delete old.items[0].memorySource;
  x.save(old);
  const mismatched=x.add(route.other.text,undefined,route.marker);
  mismatched.connectionId="B";x.save(mismatched);
  x.metas.push({...late.meta});
  const rev=x.revision(),p=await x.preview();
  assert.equal(p.expires,Math.min(x.now()+300_000,x.full.expires));
  assert.deepEqual(new Set(read),new Set([late.meta.id,early.meta.id,old.meta.id,mismatched.meta.id]));
  assert.equal(read.length,4);
  assert.deepEqual(ids(p),[early.meta.id,late.meta.id]);
  assert.deepEqual(p.sessions.map(r=>[r.title,r.turns,r.messages,r.newMessages]),[["初稿",1,2,2],["未命名对话",1,1,1]]);
  assert.equal(p.unclassified,3);assert(p.skipped>=7);
  assert.equal(p.estimatedCalls,2);assert(p.estimatedInputTokens>100);
  for(const text of [route.marker,route.other.text,route.plan.text,route.revision.text,route.proposal.text,
    "尚未结束","FAKE_SECRET",x.full.destination,early.meta.conversationKey!,x.root])
    assert(!JSON.stringify(p).includes(text));
  const tickets=(x.imports as unknown as {tickets:Map<string,unknown>}).tickets;
  const retained=JSON.stringify(structuredClone(tickets.get(p.ticket)),(_,v)=>v instanceof Map?[...v]:v);
  for(const text of [route.plan.text,route.revision.text,route.proposal.text,"初稿","FAKE_SECRET",
    x.full.id,x.full.destination,early.meta.conversationKey!,x.root])assert(!retained.includes(text));
  assert.equal(x.revision(),rev);assert.equal(x.count(),0);assert.deepEqual(x.batches(),[]);
  assert.equal(x.queue.status(x.a.key).pending,0);assert.equal(x.queue.status(x.a.key).calls,0);
});

test("M5 ambiguous aliases are left out, duplicate turns collapse and bad or declined selections never enroll",async t=>{
  const x=lab(t);
  const one=x.add("第一段旧资料",x.now()-500_000),two=x.add("第二段旧资料",x.now()-400_000);
  const copy=x.add("重复的旧内容");copy.items=one.items;x.save(copy);
  const dup=x.add("别名重复");const alias=x.add("重复的别名");
  alias.meta.conversationKey=dup.meta.conversationKey;x.save(alias);
  const withdrawn=x.add("有互相矛盾的元数据");
  x.metas.push({...withdrawn.meta,memoryOff:true});
  for(const selection of [[],[one.meta.id,one.meta.id],[randomUUID()],[one.meta.id,copy.meta.id]]) {
    const p=await x.preview();
    assert.deepEqual(ids(p),[one.meta.id,two.meta.id]);
    await assert.rejects(x.apply(p,selection,unexpected));
  }
  const fresh=await x.preview();
  await x.apply(fresh,[one.meta.id],async()=>false);
  await assert.rejects(x.apply(fresh,[one.meta.id],unexpected));
  assert.equal(x.count(),0);assert(!x.batches().length);
  const p=await x.preview();
  let summary="";
  await x.apply(p,[two.meta.id],async info=>{summary=info;return true;});
  assert.match(summary,/1 个对话，新增 1 条消息/);
  assert.match(summary,/提取 1 次.*输入 token/);
  assert.match(summary,/每日上限 100 次/);
  assert.match(summary,/test-explicit/);
  assert(!summary.includes("第二段旧资料"));
  assert.equal(x.count(),1);assert.equal(x.batches()[0].total,1);assert.equal(x.batches()[0].processed,0);
  assert.deepEqual(ids(await x.preview()),[one.meta.id]);
  const records=JSON.stringify(x.storage.all("SELECT * FROM sources"));
  assert(!records.includes("第二段旧资料")&&!records.includes("never read this"));
  assert.equal(x.queue.status(x.a.key).pending,0);
  await assert.rejects(x.apply(p,[one.meta.id],unexpected));
});

test("M5 a full project grant and contribution are necessary, pending work can stay local while paused",async t=>{
  const x=lab(t);
  x.add("只在本机作登记");
  let calls=0;
  const h=new HistoryImports(x.sources,()=>{calls++;return x.metas;});
  for(const auth of [{...x.full,level:"excerpts" as const},{...x.full,folder:{rel:"child",identity:"child"}}]){
    await assert.rejects(h.preview({...x.a,auth}));
  }
  const disabled=x.queue.configure(x.full,{...x.policy,contribute:false},x.revision(),x.current);
  await assert.rejects(h.preview(disabled));assert.equal(calls,0);
  const local=x.queue.configure(x.full,{...x.policy,background:false,paused:true,model:""},x.revision(),x.current);
  const p=await h.preview(local);
  await h.commit(local,x.revision(),p.ticket,ids(p),async message=>{assert.match(message,/仅在本机/);return true;});
  assert.equal(h.batches(local)[0].processed,0);
  assert.throws(()=>queueExtraction(x.graph,local,true));
  const stopped=x.queue.configure(x.full,{...x.policy,contribute:false},x.revision(),x.current);
  h.undo(stopped,x.revision(),h.batches(stopped)[0].id);
  assert(!h.batches(stopped).length&&!x.count());
});

test("M5 one-shot approval checks expiry, selected snapshots, current grants, revision and endpoint after each await",async t=>{
  const x=lab(t),s=x.add("待复核的原文");
  const expires=await x.preview();x.advance(310_000);
  await assert.rejects(x.apply(expires,undefined,unexpected));
  const slow=await x.preview();
  await assert.rejects(x.apply(slow,undefined,async()=>{x.advance(310_000);return true;}));
  const changed=await x.preview();
  assert(s.items[0].kind==="user");s.items[0].text="预览之后修改";x.save(s);
  await assert.rejects(x.apply(changed,undefined,unexpected));
  const altered=await x.preview();
  await assert.rejects(x.apply(altered,undefined,async()=>{
    assert(s.items[0].kind==="user");s.items[0].text="确认时再次修改";x.save(s);
    return true;
  }));
  const off=await x.preview();
  await assert.rejects(x.apply(off,undefined,async()=>{x.off.add(s.meta.conversationKey!);return true;}));
  x.off.clear();
  const missing=await x.preview();
  await assert.rejects(x.apply(missing,undefined,async()=>{x.metas.length=0;return true;}));
  x.metas.push(s.meta);
  const moved=await x.preview();
  await assert.rejects(x.apply(moved,undefined,async()=>{s.meta.projectId=randomUUID();return true;}));
  s.meta.projectId=x.scope.id;
  const stale=await x.preview(),rev=x.revision();
  await assert.rejects(x.imports.commit(x.a,rev+1,stale.ticket,ids(stale),unexpected));
  await assert.rejects(x.apply(stale,undefined,async()=>{x.queue.configure(x.full,x.policy,rev,x.current);return true;}));
  const renewed=x.queue.access(x.full,x.current)!;
  await assert.rejects(x.imports.commit(renewed,x.revision(),stale.ticket,ids(stale),unexpected));
  const dest=await x.imports.preview(renewed);
  await assert.rejects(x.imports.commit(renewed,x.revision(),dest.ticket,ids(dest),async()=>{
    x.profiles.set("A","other");return true;
  }));
  assert.equal(x.count(),0);assert(!x.storage.get("SELECT 1 FROM batches"));
});

test("M5 revocation during inventory or after the first insert leaves no partial batch",async t=>{
  const x=lab(t);
  const first=x.add("首份原文"),second=x.add("另一份原文");
  const inspect=x.sources.snapshot.bind(x.sources);
  x.sources.snapshot=async(...args)=>{
    const snap=await inspect(...args);
    x.queue.configure(x.full,x.policy,x.revision(),x.current);
    return snap;
  };
  await assert.rejects(x.preview());
  x.sources.snapshot=inspect;
  const a=x.queue.access(x.full,x.current)!;
  const p=await x.imports.preview(a),revision=x.revision();
  const add=x.graph.addInTransaction.bind(x.graph);
  x.graph.addInTransaction=(...args)=>{
    const count=add(...args);
    x.off.add(first.meta.conversationKey!);
    return count;
  };
  await assert.rejects(x.imports.commit(a,revision,p.ticket,[second.meta.id,first.meta.id],yes));
  assert.equal(x.count(),0);assert.equal(x.revision(),revision);
  assert(!x.storage.get("SELECT 1 FROM batches"));assert(!x.storage.get("SELECT 1 FROM jobs"));
});

test("M5 chronological batches keep complete turns, estimate actual inputs and skip unprocessable turns",async t=>{
  const x=lab(t),later=x.add("晚些再定",x.now()-30_000),early=x.add("早些出发",x.now()-50_000);
  early.items.splice(1,0,{kind:"assistant",id:randomUUID(),at:early.meta.createdAt+2,text:"也可以走北线。"});
  x.save(early);
  const crowded=x.add("这一回合的工具太多",x.now()-70_000);
  const at=crowded.meta.createdAt;
  crowded.items.splice(1,0,...Array.from({length:256},()=>({kind:"tool" as const,id:randomUUID(),
    name:"bash" as const,input:{},status:"done" as const,at,startedAt:at,endedAt:at+1,decidedBy:"user" as const})));
  x.save(crowded);
  const p=await x.preview();
  assert.deepEqual(ids(p),[early.meta.id,later.meta.id]);
  await x.apply(p,ids(p).reverse());
  const issued:string[][]=[];
  let tokens=0;
  const pipeline=new Pipeline(x.sources,async(input,options)=>{
    options.onSend();
    const sent=JSON.parse(input.material).sources;
    issued.push(sent.map((s:{text:string})=>s.text));
    tokens+=Math.ceil((Buffer.byteLength(input.instructions)+Buffer.byteLength(input.material))/3);
    return {text:'{"events":[]}',usage:{input:5,output:2}};
  });
  queueExtraction(x.graph,x.a,true);
  const step=()=>pipeline.one(x.a,new AbortController().signal);
  assert.equal(await step(),"completed");assert.equal(x.batches()[0].processed,2);
  assert.equal(await step(),"completed");assert.equal(x.batches()[0].processed,3);
  assert.deepEqual(issued,[["早些出发","也可以走北线。"],["晚些再定"]]);
  assert.equal(tokens,p.estimatedInputTokens);assert.equal(issued.length,p.estimatedCalls);
  assert.equal(x.events().length,0);
  assert.equal((await x.preview()).estimatedCalls,0);
  queueExtraction(x.graph,x.a,true);assert.equal(await step(),"idle");
  assert.equal(x.queue.status(x.a.key).calls,p.estimatedCalls);
});

test("M5 pause, quota and an independent SQLite reopen pick up the exact unprocessed slice",async t=>{
  const x=lab(t),s=x.add("第 1 条资料",x.now()-500_000);
  for(let n=2;n<=55;n++)s.items.push(...x.saved("第 "+n+" 条资料",undefined,s.meta.createdAt+n*10).items);
  x.save(s);
  const limited=x.queue.configure(x.full,{...x.policy,dailyCalls:1},x.revision(),x.current);
  const p=await x.imports.preview(limited);
  assert.equal(p.estimatedCalls,2);
  await x.imports.commit(limited,x.revision(),p.ticket,ids(p),yes);
  const seen:string[]=[];
  const model=fake(rows=>{seen.push(...rows.map(r=>r.text));return {events:[]};});
  const first=new Pipeline(x.sources,model),signal=new AbortController().signal;
  queueExtraction(x.graph,limited,true);
  assert.equal(await first.one(limited,signal),"completed");
  assert.equal(await first.one(limited,signal),"idle");
  assert.equal(x.queue.status(limited.key).reason,"budget");
  assert.equal(x.imports.batches(limited)[0].processed,48);
  const paused=x.queue.configure(x.full,{...x.policy,paused:true},x.revision(),x.current);
  assert.equal(x.queue.status(paused.key).pending,0);
  const db=new MemoryDatabase(x.catalog.home);
  try {
    const queue=new MemoryQueue(db,x.now),graph=new Graph(queue),sources=new Sources(graph,x.sources.readers);
    const imports=new HistoryImports(sources,x.list);
    const restored=queue.access(x.full,x.current)!;
    assert.throws(()=>queueExtraction(graph,restored,true));
    assert.equal(imports.batches(restored)[0].processed,48);
    const active=queue.configure(x.full,x.policy,x.revision(),x.current);
    assert.equal((await imports.preview(active)).sessions.length,0);
    const after=new Pipeline(sources,model);
    queueExtraction(graph,active,true);
    assert.equal(await after.one(active,signal),"completed");
    assert.equal(await after.one(active,signal),"idle");
    const [batch]=imports.batches(active);
    assert.equal(batch.total,55);assert.equal(batch.processed,55);
    assert.deepEqual(seen,Array.from({length:55},(_,i)=>"第 "+(i+1)+" 条资料"));
    assert.equal(queue.status(active.key).calls,2);
  } finally {db.close();}
});

test("M5 same-session live and historical work stay independent during extraction, consolidation and batch undo",async t=>{
  const x=lab(t);
  const s=x.add(route.plan.text),since=x.queue.scope(x.a.key)!.since;
  s.items.push(...x.saved(route.revision.text,undefined,x.now()+1).items);
  const file=x.save(s),original=readFileSync(file);
  assert.equal(x.sources.saved(x.a,s)?.added,1);
  const p=await x.preview();
  assert.equal(p.sessions[0].messages,2);assert.equal(p.sessions[0].newMessages,1);
  await x.apply(p);
  assert.equal(x.sources.saved(x.a,s)?.added,0);
  const [before]=x.batches();
  assert.equal(before.total,1);
  const payloads:string[][]=[];
  const model=fake(rows=>{
    payloads.push(rows.map(r=>r.text));
    return {events:rows.map(r=>predicted(r,"requirement"))};
  });
  queueExtraction(x.graph,x.a,true);
  assert.equal(x.queue.status(x.a.key).pending,2);
  assert.equal(await x.step(model),"completed");
  assert.equal(x.batches()[0].processed,1);
  assert.equal(await x.step(model),"completed");
  assert.deepEqual(payloads,[[route.plan.text],[route.revision.text]]);
  const declaration="记住独立声明。";
  x.controls.declare(x.a,x.revision(),declaration);
  const events=x.events();
  assert.equal(events.length,3);
  const result=await x.run(({events})=>{
    const live=events.find(e=>e.text===route.revision.text)!;
    return [
      {op:"write",title:"合并概览",kind:"overview",text:route.plan.text,state:"requirement",events:events.map(e=>e.id)},
      {op:"write",title:"独立增量",kind:"topic",text:live.text,state:"requirement",events:[live.id]},
    ];
  });
  assert.equal(result,"completed");assert.equal(x.pages().length,2);
  assert.throws(()=>x.imports.undo(x.a,x.revision()-1,before.id));
  assert.throws(()=>x.imports.undo(x.a,x.revision(),randomUUID()));
  const refs=x.graph.sources(x.a.key,events.find(e=>e.text===route.plan.text)!.sources);
  x.imports.undo(x.a,x.revision(),before.id);
  const excluded=x.graph.exclusions(partition(x.full));
  assert(refs.every(excluded.undo));
  assert(!excluded.session(s.meta.conversationKey!)&&refs.every(r=>!excluded.has(r)&&!excluded.corrected(r)));
  assert.deepEqual(x.batches(),[]);
  assert.equal(x.queue.scope(x.a.key)!.since,since);
  assert.equal(x.queue.scope(x.a.key)!.dirty,1);
  assert.deepEqual(new Set(x.events().map(e=>e.text)),new Set([route.revision.text,declaration]));
  assert.deepEqual(x.pages().map(p=>p.title),["独立增量"]);
  assert(!JSON.stringify(x.storage.all("SELECT data FROM pages")).includes(route.plan.text));
  assert.deepEqual(readFileSync(file),original);
  assert.equal(x.sources.saved(x.a,s)?.added,0);
  assert.equal((await x.preview()).sessions[0].newMessages,1);
});

test("M5 resaving a late historical turn after undo cannot enroll it again, while new turns and explicit re-import work",async t=>{
  const x=lab(t),s=x.add("记录在启用时间之后的补录资料",x.now()+1);
  x.advance(50);
  const before=await x.preview();
  await x.apply(before);
  x.imports.undo(x.a,x.revision(),x.batches()[0].id);
  assert.equal(x.count(),0);
  assert.equal(x.sources.saved(x.a,s)?.added,0);
  assert(s.items[0].kind==="user");
  s.items[0].text="主动改写补录资料";
  s.items.push(...x.saved("单独的新回合").items);
  x.save(s);
  assert.equal(x.sources.saved(x.a,s)?.added,1);
  await x.extract();
  assert.deepEqual(x.events().map(e=>e.text),["单独的新回合"]);
  const p=await x.preview();
  assert.deepEqual(ids(p),[s.meta.id]);assert.equal(p.sessions[0].newMessages,1);
  await x.apply(p);
  assert.equal(x.sources.saved(x.a,s)?.added,0);
  await x.extract();
  assert.deepEqual(x.events().map(e=>e.text),["单独的新回合","主动改写补录资料"]);
  assert.equal(x.batches()[0].processed,1);
});

test("M5 undo invalidates in-flight processing and leaves unrelated batches, exclusions and user corrections intact",async t=>{
  const x=lab(t),s=x.add("甲路线的旧决定",x.now()-400_000,"不再保留这段"),other=x.add("独立的次日安排",x.now()-30_000);
  s.items.push(...x.saved("不再保留这段",undefined,x.now()-350_000).items,
    ...x.saved("仍可以单独核对",undefined,x.now()-300_000).items);
  x.save(s);
  await x.apply(await x.preview(),[s.meta.id]);
  const id=x.batches()[0].id;
  await x.extract();
  const changed=x.events().find(e=>e.text==="甲路线的旧决定")!;
  const forgotten=x.events().find(e=>e.text==="不再保留这段")!;
  x.controls.declare(x.a,x.revision(),"改为先查路线",changed.id);
  x.controls.forget(x.a,x.revision(),forgotten.id);
  await x.apply(await x.preview(),[other.meta.id]);
  const second=x.batches().find(b=>b.id!==id)!;
  x.imports.undo(x.a,x.revision(),id);
  assert.deepEqual(x.batches().map(b=>b.id),[second.id]);
  assert.deepEqual(x.events().map(e=>e.text),["改为先查路线"]);
  const reopened=await x.preview();
  assert.deepEqual(ids(reopened),[s.meta.id]);assert.equal(reopened.sessions[0].newMessages,1);
  assert(!JSON.stringify(reopened).includes("不再保留这段"));
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(async(_,options)=>{
    options.onSend();
    x.imports.undo(x.a,x.revision(),second.id);
    assert(!options.valid());
    return {text:'{"events":[]}',usage:{input:10,output:5}};
  }),"cancelled");
  assert(!x.batches().length);
  assert.equal(x.queue.status(x.a.key).pending,0);
  assert.deepEqual(x.events().map(e=>e.text),["改为先查路线"]);
});

test("M5 undo rolls back on storage errors, removing only preferences derived from this batch on retry",async t=>{
  const x=lab(t),text="以后请用中文分点回答。",standalone="我习惯先看结论。";
  x.add(text);
  await x.apply(await x.preview());
  const id=x.batches()[0].id;
  await x.extract();
  assert.equal(await x.run(({events})=>[{op:"write",title:"长期表达习惯",kind:"preference",
    text,state:"requirement",events:[events[0].id]}]),"completed");
  const page=x.graph.pages(x.a.key,true)[0];
  const a=x.queue.configure(x.full,{...x.policy,share:true},x.revision(),x.current);
  const preferences=new PersonalPreferences(x.sources);
  await preferences.promote(a,x.revision(),text,page.id);
  await preferences.promote(a,x.revision(),standalone);
  const revision=x.revision(),purge=x.graph.purgeInTransaction.bind(x.graph);
  x.graph.purgeInTransaction=(...args)=>{purge(...args);throw Error("simulated disk full");};
  assert.throws(()=>x.imports.undo(a,revision,id));
  assert.equal(x.revision(),revision);
  assert.equal(x.imports.batches(a)[0].processed,1);
  assert.equal(preferences.list(a).length,2);
  x.graph.purgeInTransaction=purge;
  x.imports.undo(a,revision,id);
  assert.deepEqual(preferences.list(a).map(p=>p.text),[standalone]);
  assert(!x.imports.batches(a).length&&!x.events().length);
});

test("M5 desktop management with simulated confirmation reads only fresh, eligible entries from a cold index",async t=>{
  const x=lab(t),store=new TranscriptStore(x.dir);
  const allowed=x.saved(route.plan.text),foreign=x.saved(route.other.text),stale=x.saved("索引旧记录");
  foreign.meta.projectId=randomUUID();foreign.meta.title=route.marker;
  for(const s of [allowed,foreign,stale])store.save(s);
  store.flushIndex();
  const indexFile=path.join(x.dir,INDEX_FILE),before=readFileSync(indexFile);
  stale.items.push(...x.saved("内容变了。").items);
  x.save(stale);
  x.add("未进入索引的新会话");
  const cold=new TranscriptStore(x.dir),reads:string[]=[],confirmations:string[]=[];
  cold.load=()=>assert.fail("the management flow cannot repair or reload transcript data");
  const inspect=x.sources.snapshot.bind(x.sources);
  x.sources.snapshot=(a,id,...rest)=>{reads.push(id);return inspect(a,id,...rest);};
  const runtime=new MemoryRuntime(x.sources,{
    eligible:auth=>auth.owner==="A",available:()=>false,model:()=>undefined,changed:()=>{},
  });
  const desk=new MemoryDesk(runtime,{
    verify:async owner=>assert.equal(owner,"A"),destination:()=>"合成出口",
    sessions:()=>cold.memoryInventory(),
    settings:()=>({enabled:true,history:false,extract:false,background:false,
      preferences:{},projectOverview:true,projectPreferences:true,revision:0}),
    confirm:async(_,body)=>{confirmations.push(body);return true;},invalidate:()=>{},
  });
  const p=await desk.preview("A",x.scope.id);
  assert.deepEqual(ids(p),[allowed.meta.id]);
  assert.deepEqual(reads,[allowed.meta.id]);assert.equal(confirmations.length,0);
  const result=await desk.change("A",x.scope.id,x.revision(),{op:"import",ticket:p.ticket,sessions:ids(p)});
  assert.equal(result.batches.length,1);
  assert.deepEqual(reads,[allowed.meta.id,allowed.meta.id]);
  assert.match(confirmations[0],/合成出口/);
  assert(!confirmations[0].includes(route.plan.text)&&!confirmations[0].includes(route.name));
  assert(!JSON.stringify([p,result,confirmations]).includes(route.marker));
  assert.deepEqual(result.rows,[]);
  const undone=await desk.change("A",x.scope.id,result.revision,{op:"undoBatch",id:result.batches[0].id});
  assert(!undone.batches.length);assert.equal(confirmations.length,2);
  cold.flushIndex();
  assert.deepEqual(readFileSync(indexFile),before);
});

test("M5 fresh conversations get through an older import, while regular import slots and chronology survive a reopen",async t=>{
  const x=lab(t);
  for(let i=1;i<=6;i++)x.add("旧记录"+i,x.now()-2_000_000+i*100);
  await x.apply(await x.preview());
  queueExtraction(x.graph,x.a,true);
  const fresh=Array.from({length:4},(_,i)=>"今日新安排"+(i+1));
  for(const line of fresh)x.addTurn(line);
  const seen:string[]=[];
  const model=fake(rows=>{seen.push(...rows.map(r=>r.text));return {events:[]};});
  const run=async(a:typeof x.a,s:Sources)=>{
    queueExtraction(s.graph,a,true);
    assert.equal(await new Pipeline(s,model).one(a,new AbortController().signal),"completed");
  };
  await run(x.a,x.sources);await run(x.a,x.sources);
  assert.deepEqual(seen,fresh.slice(0,2));
  const db=new MemoryDatabase(x.catalog.home);
  try {
    const queue=new MemoryQueue(db,x.now),graph=new Graph(queue);
    const a=queue.configure(x.full,x.policy,x.revision(),x.current);
    const sources=new Sources(graph,x.sources.readers);
    for(let i=0;i<8;i++)await run(a,sources);
    assert.deepEqual(seen,[fresh[0],fresh[1],"旧记录1",fresh[2],fresh[3],"旧记录2","旧记录3","旧记录4","旧记录5","旧记录6"]);
    assert.equal(x.storage.get<{n:number}>("SELECT count(*) n FROM sources WHERE processed=0")!.n,0);
    assert.equal(queue.status(a.key).calls,10);
  } finally {db.close();}
});

test("M5 one active conversation with a long import cannot push another current conversation behind all its slices",async t=>{
  const x=lab(t);
  const session=x.add("旧资料0",x.now()-1_000_000);
  for(let i=1;i<200;i++)session.items.push(...x.saved("旧资料"+i,undefined,x.now()-1_000_000+i*100).items);
  session.items.push(...x.saved("今天继续核对路线。",undefined,x.now()+1).items);
  x.save(session);x.sources.saved(x.a,session);
  await x.apply(await x.preview());
  x.addTurn("独立会话今天先联系旅店。");
  const seen:string[]=[];
  const model=fake(rows=>{seen.push(...rows.map(r=>r.text));return {events:[]};});
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(model),"completed");
  assert.deepEqual(seen,["独立会话今天先联系旅店。"]);
  assert.equal(await x.step(model),"completed");
  assert.equal(seen[1],"旧资料0");
});
