import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { MemoryModel } from "../src/main/custom/memory/v2/contracts";
import type { MemoryPolicy } from "../src/shared/memory-v2";
import { MemoryRuntime } from "../src/main/custom/memory/v2/runtime";
import { MemoryModelError } from "../../src/memory-model";
import { pipelineLab, predicted, type Sent } from "./fixtures/memory-v2-pipeline";
import { startAtUtcNoon } from "./fixtures/memory-v2-lab";
import { route } from "./fixtures/memory-v2";
import { connectionScope, memoryDestination } from "../src/main/session-connection";
import type { SshConnection } from "../src/shared/types";

function lab(t:TestContext,policy:Partial<MemoryPolicy>={}){
  const x=pipelineLab(t,policy),observed:string[]=[],changes:string[]=[];
  const progress:{revision:number;calls:number;running:number}[]=[];
  const state={online:true,foreground:false,battery:false,active:true};
  const simulate:MemoryModel=async(input,opt)=>{
    assert(opt.valid());
    opt.onSend();
    observed.push(input.role);
    const {sources,base,events}=JSON.parse(input.material);
    const result=input.role==="extract"?{events:sources.map((r:Sent)=>predicted(r,r.role==="file"?"observation":"requirement"))}:
      {base,changes:events.filter((e:{increment:boolean})=>e.increment).map((e:{id:string;text:string;state:string})=>({
        op:"write",title:"接手要点",kind:"overview",text:e.text,state:e.state,events:[e.id],
      }))};
    return {text:JSON.stringify(result),usage:{input:12,output:9,costUSD:0.001}};
  };
  let model=simulate;
  const runtime=new MemoryRuntime(x.sources,{
    eligible:()=>state.active,
    available:manual=>!state.foreground&&(!state.battery||manual),
    model:()=>state.online?model:undefined,
    progress:(_,revision,{calls,running})=>progress.push({revision,calls,running}),
    changed:p=>changes.push(p),
  });
  const revision=()=>x.queue.scope(x.access.key)!.revision;
  const bind=(patch:Partial<MemoryPolicy>={})=>runtime.bind(x.full,{...x.policy,...patch},revision());
  const a=bind();
  const turn=(text:string)=>{
    x.advance(100);
    const saved=x.saved(text);x.save(saved);runtime.saved(saved);return saved;
  };
  const cycle=()=>runtime.cycle();
  const request=()=>runtime.request(a,revision());
  const status=()=>x.queue.status(a.key);
  return {...x,a,runtime,state,turn,bind,observed,changes,cycle,request,revision,status,simulate,progress,
    setModel:(next:MemoryModel)=>{model=next;}};
}
test("M4 account identity over a relay is distinct without changing the native workspace or resume identity",()=>{
  const profile:SshConnection={kind:"ssh",id:"A",name:"demo",host:"demo",authMode:"api-key",apiBaseUrl:"",
    hasToken:true,hasApiKey:true,isolation:"container",stripBetas:false,nativeAuto:false};
  const relay={...profile,egress:"relay" as const,relay:{client:"one",config:"test"}};
  assert.equal(connectionScope(profile),connectionScope(relay));
  assert.equal(memoryDestination(profile),connectionScope(profile));
  assert.notEqual(memoryDestination(profile),memoryDestination(relay));
  assert.notEqual(memoryDestination(relay),memoryDestination({...relay,relay:{client:"another",config:"test"}}));
});
test("M4 on save bridge, ten minutes idle, foreground precedence, no traffic during offline, wake, metering and zero change",async t=>{
  startAtUtcNoon(t);
  const x=lab(t);
  await x.index.scan();const s=x.turn(route.revision.text);
  x.runtime.saved(s);
  const initial=await x.runtime.recall(x.full,true).select("继续","current",new AbortController().signal);
  assert.equal(x.status().pendingSources,1);
  assert.equal(x.status().pendingEvents,0);
  assert.equal(initial.records.length,1);assert.equal(initial.records[0].item.kind,"recent");
  assert.equal(await x.cycle(),"idle");assert.equal(x.status().pending,1);
  x.advance(600_005);x.state.foreground=true;assert.equal(await x.cycle(),"idle");
  x.state.foreground=false;x.state.battery=true;assert.equal(await x.cycle(),"idle");
  x.state.battery=false;x.state.online=false;
  assert.equal(await x.cycle(),"idle");assert.equal(x.runtime.reason(x.a),"offline");assert.equal(x.status().calls,0);
  x.state.online=true;
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().pendingSources,0);assert.equal(x.status().pendingEvents,1);
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().pendingEvents,0);assert.equal(x.status().missingCosts,0);
  assert.deepEqual(x.observed,["extract","consolidate"]);
  assert.deepEqual(x.progress.map(r=>[r.running,r.calls]),[[1,0],[1,1],[1,1],[1,2]]);
  const final=await x.runtime.recall(x.full,true).select("继续","current",new AbortController().signal);
  assert.deepEqual(final.records.map(r=>r.item.kind),["overview"]);
  assert.equal(x.status().calls,2);assert.equal(x.status().input,24);assert.equal(x.status().output,18);
  assert.equal(x.status().costUSD,0.002);assert.equal(x.status().lastSuccess,x.now());
  x.advance(600_000);x.runtime.saved(s);await x.cycle();x.request();await x.cycle();
  assert.equal(x.status().calls,2);
  x.runtime.removeConversation("A",s.meta.conversationKey!);
  assert(!x.graph.pages(x.a.key).length);assert(!x.graph.recentEvents(x.a.key,20).length);
});
test("M4 burst coalesces file events, manual work may run on battery; a busy foreground still wins",async t=>{
  startAtUtcNoon(t);
  const x=lab(t);x.state.battery=true;
  x.file("散记.txt",route.note.text);await x.index.scan();
  x.runtime.filesChanged(x.scope.id);x.advance(500);x.runtime.filesChanged(x.scope.id);
  assert.equal(await x.cycle(),"idle");assert.equal(x.status().pending,0);
  x.request();x.state.foreground=true;assert.equal(await x.cycle(),"idle");
  x.state.foreground=false;assert.equal(await x.cycle(),"completed");assert.equal(await x.cycle(),"completed");
  assert.equal(x.graph.pages(x.a.key)[0].text,route.note.text);
  x.runtime.filesChanged(x.scope.id);x.state.battery=false;x.advance(5500);
  assert.equal(await x.cycle(),"idle");assert.equal(x.status().calls,2);
});
test("M4 cancellation on suspension, manual retry, pause and stop, active owner, reduced scope and opt-out",async t=>{
  startAtUtcNoon(t);
  const x=lab(t);await x.index.scan();
  x.turn(route.plan.text);x.request();
  x.setModel(async(_,options)=>{
    options.onSend();
    assert.equal(await x.cycle(),"idle");
    x.runtime.interrupt();
    assert(!options.valid()&&options.signal.aborted);
    throw new MemoryModelError("cancelled");
  });
  assert.equal(await x.cycle(),"cancelled");assert.equal(x.status().calls,1);
  assert(!x.graph.recentEvents(x.a.key,10).length);
  x.setModel(x.simulate);x.request();
  assert.equal(await x.cycle(),"completed");
  const paused=x.bind({paused:true});
  assert.throws(()=>x.runtime.request(paused,x.revision()));
  x.turn("暂停期间新增的路线资料。");x.advance(900_000);assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().calls,2);
  const stopped=x.bind({background:false,contribute:false});
  x.turn("停止贡献期间不得捕获的原话。");
  x.advance(200);const again=x.bind();x.runtime.request(again,x.revision());
  while(await x.cycle()==="completed"){}
  assert(x.graph.recentEvents(again.key,10).some(e=>e.text.includes("暂停期间")));
  assert(!x.graph.recentEvents(again.key,10).some(e=>e.text.includes("停止贡献")));
  assert(!x.queue.valid(stopped));
  x.state.active=false;assert(!x.queue.valid(again));
  x.runtime.revoke(undefined,"A");x.state.active=true;
  assert(!x.runtime.access(x.full));
});
test("M4 automatic file debounce, budget exhaustion and queued work survive explicit reauthorization",async t=>{
  const x=lab(t,{dailyCalls:1});x.file("A.txt","第一站还有两个问题。");await x.index.scan();
  x.runtime.filesChanged(x.scope.id);
  await x.cycle();assert.equal(x.status().calls,0);
  x.advance(7500);assert.equal(await x.cycle(),"completed");
  x.request();await x.cycle();
  assert.equal(x.status().reason,"budget");assert.equal(x.observed.length,1);
  x.runtime.revoke(x.scope.id);assert(!x.runtime.access(x.full));
  const auth=x.catalog.allow(x.scope.id,"A","full")!;
  assert(!x.runtime.access(auth));
  const again=x.runtime.bind(auth,{...x.policy,dailyCalls:2},x.revision());
  x.runtime.request(again,x.revision());
  assert.equal(await x.cycle(),"completed");assert.equal(x.status().calls,2);
  assert.deepEqual(x.observed,["extract","consolidate"]);
});
test("M4 no enrollment, no probing, no handoff with expired or merely V1 permissions",async t=>{
  const x=lab(t);await x.index.scan();
  const next=x.catalog.allow(x.scope.id,"A","excerpts")!;
  assert(!x.runtime.access(next));assert(!x.runtime.recall(next,true).enabled);
  assert.throws(()=>x.runtime.bind(next,x.policy,x.revision()));
  x.runtime.bind(next,{...x.policy,background:false},x.revision());
  x.turn("仅允许本机和摘录。");
  x.advance(1000000);await x.cycle();assert.equal(x.status().calls,0);
  x.advance(86400000);assert(!x.runtime.access(next));
  assert(!x.runtime.recall(next,true).enabled);
});

test("M4 a manual request survives a file manifest that finishes in a later millisecond and drains the resulting events",async t=>{
  const x=lab(t);x.file("note.txt",route.note.text);await x.index.scan();
  x.turn(route.revision.text);
  x.runtime.controls.declare(x.a,x.revision(),"出门先查天气。");
  const reconcile=x.sources.reconcile.bind(x.sources);
  x.sources.reconcile=async(...args)=>{
    const result=await reconcile(...args);x.advance(15);return result;
  };
  x.request();
  for(let n=0;n<7;n++){await x.cycle();x.advance(200);}
  const pages=x.graph.pages(x.a.key);
  assert(pages.some(p=>p.text===route.note.text));
  assert(pages.some(p=>p.text===route.revision.text));
  assert.deepEqual(x.observed,["extract","extract","consolidate"]);
  assert.equal(x.status().pending,0);
});

test("M4 idle interval follows the newest complete turn in the same chat. Unsent turns share one extraction",async t=>{
  const x=lab(t);
  await x.index.scan();
  const chat=x.turn(route.plan.text);
  assert.equal(await x.cycle(),"idle");
  x.advance(540_000);
  const next=x.saved(route.revision.text);
  chat.items.push(...next.items);
  x.save(chat);x.runtime.saved(chat);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().pending,1);
  x.advance(60_100);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.observed.length,0);
  x.advance(540_000);
  assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["extract"]);
  assert.equal(x.status().pendingSources,0);
  assert.equal(x.status().pendingEvents,2);
});

test("M3 a bad final extraction on battery cannot strand the preceding ready revision",async t=>{
  const x=lab(t,{dailyCalls:5});
  x.state.battery=true;
  await x.index.scan();
  for(let n=0;n<4;n++)x.turn("会议室"+n+"需要一张清单。");
  x.request();
  for(let i=0;i<4;i++)assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["extract","extract","extract","consolidate"]);
  x.setModel(async(input,opt)=>{assert.equal(input.role,"extract");opt.onSend();return {text:"bad",usage:{input:10,output:1}};});
  assert.equal(await x.cycle(),"invalid");
  assert.equal(x.graph.pages(x.a.key).length,3);
  assert.equal(x.status().pendingEvents,0);
  assert.equal(x.status().pendingSources,1);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().calls,5);
});

test("M3 a rejected manual batch releases the battery override but drains other good events on normal power",async t=>{
  const x=lab(t,{dailyCalls:5});
  await x.index.scan();
  x.turn("独立的一份材料。");
  x.turn("另外一份物料留到周五。");
  x.state.battery=true;
  x.setModel(async(input,opt)=>{
    assert.equal(input.role,"extract");
    opt.onSend();
    return {text:"{}",usage:{input:7,output:1}};
  });
  x.request();
  assert.equal(await x.cycle(),"invalid");
  x.setModel(x.simulate);
  assert.equal(await x.cycle(),"idle");
  x.state.battery=false;
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().pendingEvents,1);
  assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["extract","consolidate"]);
  assert.equal(x.status().pendingEvents,0);
  assert.equal(x.status().pendingSources,1);
  assert.equal(x.status().failed,1);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().calls,3);
  assert.equal(x.status().retries,0);
});

test("M5 a large queue cannot spend the entire budget on extraction before publishing a first overview",async t=>{
  for(const manual of [false,true]){
    for(const dailyCalls of [4,2]){
      const x=lab(t,{dailyCalls});
      await x.index.scan();
      for(let i=0;i<5;i++)x.turn("第"+i+"站请核对天气和出发时间。");
      if(manual)x.request();
      else x.advance(601_000);
      for(let i=0;i<dailyCalls;i++)assert.equal(await x.cycle(),"completed");
      assert.deepEqual(x.observed,[...Array(dailyCalls-1).fill("extract"),"consolidate"]);
      assert.equal(x.graph.pages(x.a.key).length,dailyCalls-1);
      assert.equal(x.status().pendingSources,6-dailyCalls);
      assert.equal(x.status().pendingEvents,0);
      assert.equal(await x.cycle(),"idle");
      assert.equal(x.status().reason,"budget");
    }
  }
});

test("M5 with one call left a manual request organizes a correction before an unrelated backlog",async t=>{
  const x=lab(t,{dailyCalls:1});
  await x.index.scan();
  x.turn("第五站去看落日。");
  const id=x.runtime.controls.declare(x.a,x.revision(),"下周二出发。");
  const correction=x.runtime.controls.declare(x.a,x.revision(),"下周一出发。",id);
  x.request();
  assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["consolidate"]);
  assert(x.graph.pages(x.a.key).some(page=>page.events.includes(correction)));
  assert.equal(x.status().pendingSources,1);
});

test("M5 an explicit change is included in the first 24 revisions even behind old unorganized evidence",async t=>{
  startAtUtcNoon(t);
  const x=lab(t,{dailyCalls:2});
  x.file("旧散记.txt",Array.from({length:24},(_,i)=>"第"+i+"站，次日中午出发。").join("\n\n"));
  await x.index.scan();
  x.advance(7500);
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().pendingEvents,24);
  x.advance(2000);
  const id=x.runtime.controls.declare(x.a,x.revision(),"以后出门先查天气。");
  const correction=x.runtime.controls.declare(x.a,x.revision(),"有雨时暂缓出发。",id);
  assert.equal(await x.cycle(),"completed");
  const published=x.graph.pages(x.a.key);
  assert.equal(published.length,24);
  assert(published.some(page=>page.events.includes(correction)));
  assert(!published.some(page=>page.events.includes(id)));
  assert.equal(x.status().pendingEvents,1);
  assert.equal(x.status().calls,2);
});

test("M5 a rejected revision retains its cursor and reason without blocking unrelated future revisions",async t=>{
  startAtUtcNoon(t);
  const x=lab(t);
  await x.index.scan();x.turn("城北的旅店还在等回复。");
  x.advance(601_000);
  assert.equal(await x.cycle(),"completed");
  x.setModel(async(input,opt)=>{
    assert.equal(input.role,"consolidate");
    opt.onSend();
    return {text:"{",usage:{input:10,output:1}};
  });
  assert.equal(await x.cycle(),"invalid");
  assert.equal(x.status().failed,1);
  assert.equal(x.status().pendingEvents,1);
  assert.equal(x.status().calls,2);
  x.advance(1_000_000);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().calls,2);
  x.setModel(x.simulate);
  x.turn("乘船去南岛之前先核对潮汐。");
  x.advance(601_000);
  assert.equal(await x.cycle(),"completed");
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().calls,4);
  const pages=x.graph.pages(x.a.key);
  assert.equal(pages.length,1);assert(pages[0].text.includes("南岛"));
  assert.equal(x.status().failed,1);
  assert.equal(x.status().reason,"invalid");
  assert.equal(x.status().pendingEvents,1);
  // Only an explicit retry can put the original rejected revision back into service.
  x.request();
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().calls,5);
  assert.equal(x.status().failed,0);assert.equal(x.status().pendingEvents,0);
  assert.equal(x.status().reason,undefined);
  assert.equal(x.graph.pages(x.a.key).length,2);
  assert.equal(await x.cycle(),"idle");
});

test("M5 UTC midnight resets the daily meter but a rejected revision still needs explicit retry",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,1,4,23,59,59)});
  const x=lab(t,{dailyCalls:1});
  await x.index.scan();
  const id=x.runtime.controls.declare(x.a,x.revision(),"出发前核对潮汐。");
  x.setModel(async(_,opt)=>{opt.onSend();return {text:"{}",usage:{input:10,output:1}};});
  x.request();
  assert.equal(await x.cycle(),"invalid");
  x.advance(999);
  assert.equal(x.status().calls,1);
  assert.equal(x.status().reason,"budget");
  x.advance(1);
  assert.equal(x.status().calls,0);
  assert.equal(x.status().reason,"invalid");
  assert.equal(x.status().pendingEvents,1);
  x.setModel(x.simulate);
  assert.equal(await x.cycle(),"idle");
  x.request();
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().calls,1);
  assert.equal(x.status().pendingEvents,0);
  assert(x.graph.pages(x.a.key).some(page=>page.events.includes(id)));
});

test("M5 manual consolidation never makes a new correction wait behind unrelated extraction",async t=>{
  const x=lab(t,{dailyCalls:8});await x.index.scan();
  for(let i=1;i<=9;i++)x.turn("第"+i+"处的资料先保留。");
  const id=x.runtime.controls.declare(x.a,x.revision(),"原定周二再去。");
  const correction=x.runtime.controls.declare(x.a,x.revision(),"改成周三出发。",id);
  x.request();
  assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["consolidate"]);
  assert(x.graph.pages(x.a.key).some(p=>p.events.includes(correction)));
  assert.equal(x.status().pendingSources,9);
});

test("M5 rejecting stale settings does not cancel an already metered current job",async t=>{
  const x=lab(t,{dailyCalls:1});await x.index.scan();
  x.turn(route.plan.text);x.request();
  let refused=false;
  x.setModel(async(input,options)=>{
    const result=await x.simulate(input,options);
    assert.throws(()=>x.runtime.bind(x.full,{...x.policy,read:false},x.revision()-1));
    refused=true;return result;
  });
  assert.equal(await x.cycle(),"completed");
  assert(refused);assert.equal(x.status().pendingSources,0);
  assert.equal(x.status().calls,1);
});

test("M5 an immediate request landing during an automatic scan applies to that scan's new work",async t=>{
  const x=lab(t);await x.index.scan();
  x.turn(route.plan.text);x.advance(6_000);
  const reconcile=x.sources.reconcile.bind(x.sources);
  x.sources.reconcile=async(...args)=>{
    const result=await reconcile(...args);
    x.request();return result;
  };
  assert.equal(await x.cycle(),"completed");
  assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["extract","consolidate"]);
  assert.equal(x.status().pendingSources,0);
});

test("M5 manual work on battery survives a pending file manifest, then stops after draining",async t=>{
  const x=lab(t);
  x.state.battery=true;x.file("散记.txt",route.note.text);await x.index.scan();
  const reconcile=x.sources.reconcile.bind(x.sources);
  let scans=0;
  x.sources.reconcile=async(...args)=>++scans===1?undefined:reconcile(...args);
  x.request();
  assert.equal(await x.cycle(),"idle");
  x.advance(2_000);assert.equal(await x.cycle(),"idle");
  x.advance(28_000);
  assert.equal(await x.cycle(),"completed");
  assert.equal(await x.cycle(),"completed");
  assert.equal(await x.cycle(),"idle");
  assert.equal(scans,2);
  x.advance(600_000);
  assert.equal(await x.cycle(),"idle");
  assert.equal(scans,2);
  assert.deepEqual(x.observed,["extract","consolidate"]);
});

test("M5 a failing file scan backs off without blocking independently verified Chat increments",async t=>{
  const x=lab(t);await x.index.scan();
  x.turn(route.plan.text);x.advance(602_000);
  const reconcile=x.sources.reconcile.bind(x.sources);
  let scans=0;
  x.sources.reconcile=async()=>{scans++;throw Error("synthetic file unavailable");};
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.runtime.reason(x.a),"source");
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.runtime.reason(x.a),"source");
  assert.equal(scans,1);assert.equal(x.status().pendingEvents,0);
  assert.deepEqual(x.observed,["extract","consolidate"]);
  x.sources.reconcile=reconcile;x.advance(60_000);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.runtime.reason(x.a),undefined);
});

test("M5 an older scheduler snapshot cannot remove a renewed grant for another connection",async t=>{
  const x=lab(t);await x.index.scan();
  const auth=x.catalog.allow(x.scope.id,"B","full")!;
  let current=x.runtime.bind(auth,x.policy,0);
  const scan=x.sources.reconcile.bind(x.sources);
  x.sources.reconcile=async(...args)=>{
    if(args[0].key===x.a.key)current=x.runtime.bind(auth,x.policy,x.queue.scope(current.key)!.revision);
    return scan(...args);
  };
  x.advance(6_000);assert.equal(await x.cycle(),"idle");
  assert(x.queue.valid(current,"background"));
  x.runtime.request(current,x.queue.scope(current.key)!.revision);
  assert.equal(await x.cycle(),"idle");
});

test("M5 reauthorizing a rejected source cannot charge it again or mask new work, and forgetting clears its retry state",async t=>{
  const x=lab(t);await x.index.scan();
  x.turn("旧会话在等待未确定的时刻表。");x.advance(605_000);
  const old=x.storage.get<{id:string}>("SELECT id FROM sources WHERE k=?",x.a.key)!.id;
  const seen:string[]=[];
  x.setModel(async(input,opt)=>{
    if(input.role==="extract"&&input.material.includes("旧会话")){
      opt.onSend();seen.push("old");
      return {text:"{}",usage:{input:10,output:1}};
    }
    seen.push(input.role);return x.simulate(input,opt);
  });
  assert.equal(await x.cycle(),"invalid");
  const renew=()=>{
    x.runtime.revoke(x.scope.id,"A");
    assert.equal(x.status().pending,0);
    return x.runtime.bind(x.catalog.allow(x.scope.id,"A","full")!,x.policy,x.revision());
  };
  const next=renew();
  assert.equal(x.status().failed,1);
  x.runtime.controls.declare(next,x.revision(),"周末先看交通情况。");
  x.turn("另一条路线经过东站。");
  x.advance(601_000);
  for(let n=0;n<5;n++)await x.cycle();
  assert.equal(x.status().pendingSources,1);
  assert.equal(x.status().pendingEvents,0);
  assert.equal(x.status().failed,1);
  assert.equal(seen.filter(r=>r==="old").length,1);
  assert(x.graph.pages(next.key).some(p=>p.text.includes("东站")));
  const again=renew();
  assert.equal(await x.cycle(),"idle");
  const count=seen.length;
  x.runtime.controls.forget(again,x.revision(),old);
  assert.equal(x.status().failed,0);assert.equal(x.status().pendingSources,0);
  assert.equal(x.storage.get<{n:number}>("SELECT count(*) n FROM jobs WHERE k=?",again.key)!.n,0);
  assert.equal(await x.cycle(),"idle");
  assert.equal(seen.length,count);
});

test("M3 keeps the first overview prompt and combines the rest of a dense import inside the normal allowance",async t=>{
  for(const perFile of [3,4,6]){
    const x=lab(t,{dailyCalls:10});
    for(let i=0;i<6;i++)x.file("阶段"+i+".txt",Array.from({length:perFile},(_,j)=>
      "会议室"+i+"的议程第"+j+"项需要彩排。").join("\n\n"));
    await x.index.scan();x.request();
    for(let i=0;i<10;i++)assert.equal(await x.cycle(),"completed");
    assert.deepEqual(x.observed.slice(0,2),["extract","consolidate"]);
    assert.deepEqual(x.observed.slice(-3),["consolidate","extract","consolidate"]);
    assert.equal(x.observed.filter(v=>v==="extract").length,6);
    assert.equal(x.status().pendingSources,0);
    assert.equal(x.status().pendingEvents,0);
    assert.equal(x.graph.pages(x.a.key).length,6*perFile);
    assert.equal(await x.cycle(),"idle");
    assert.equal(x.status().calls,10);
  }
});

test("M3 a short tail can share the final revision without stranding the last ready extraction",async t=>{
  for(const failure of [false,true]){
    const x=lab(t,{dailyCalls:failure?10:9});
    if(86_400_000-x.now()%86_400_000<180_000)x.advance(180_000);
    for(let i=0;i<6;i++)x.file("移交"+i+".txt",["花盆","门卡","画架"].map(s=>
      "区域"+i+"已登记"+s+"。").join("\n\n"));
    await x.index.scan();x.request();
    for(let i=0;i<4;i++)assert.equal(await x.cycle(),"completed");
    assert.deepEqual(x.observed,["extract","consolidate","extract","extract"]);
    // An earlier failure has already cost one call. Never move its cursor
    // or extend the daily allowance in order to clear the remaining work.
    if(failure){
      x.setModel(async(input,opt)=>{
        assert.equal(input.role,"consolidate");opt.onSend();throw new MemoryModelError("timeout");
      });
      assert.equal(await x.cycle(),"timeout");
      x.advance(30_001);
      x.setModel(x.simulate);
    }
    for(let i=0;i<5;i++)assert.equal(await x.cycle(),"completed");
    assert.equal(x.status().pendingSources,0);
    assert.equal(x.status().pendingEvents,0);
    assert.equal(x.status().calls,failure?10:9);
    assert.equal(x.graph.pages(x.a.key).length,18);
    assert.equal(x.observed.at(-1),"consolidate");
    assert.equal(await x.cycle(),"idle");
  }
});

test("M3 the last two requests still protect overrides, overdue work, and the last valid batch after failure",async t=>{
  for(const count of [1,3])for(const mode of ["battery","correction","overdue","rejected","normal"]){
    const x=lab(t,{dailyCalls:5});
    if(86_400_000-x.now()%86_400_000<700_000)x.advance(700_000);
    for(let i=0;i<3;i++)x.file("楼层"+i+".txt",["北面","东面","西面"].map(s=>
      "楼层"+i+"的"+s+"将重新挂帘。").join("\n\n"));
    await x.index.scan();x.request();
    for(let i=0;i<2;i++)assert.equal(await x.cycle(),"completed");
    x.setModel(async(input,opt)=>{
      const result=await x.simulate(input,opt);
      const data=JSON.parse(result.text);
      data.events=data.events.slice(0,count);
      return {...result,text:JSON.stringify(data)};
    });
    assert.equal(await x.cycle(),"completed");
    x.setModel(x.simulate);
    assert.deepEqual(x.observed,["extract","consolidate","extract"]);
    assert.equal(x.status().pendingEvents,count);
    if(mode==="battery")x.state.battery=true;
    if(mode==="overdue")x.advance(600_001);
    if(mode==="correction")x.runtime.controls.declare(x.a,x.revision(),"改成换玻璃。",x.graph.pages(x.a.key)[0].id);
    if(mode==="rejected"){
      x.setModel(async(input,opt)=>{
        assert.equal(input.role,"extract");opt.onSend();
        return {text:"bad",usage:{input:1,output:1}};
      });
      assert.equal(await x.cycle(),"invalid");
      x.setModel(x.simulate);
      assert.equal(await x.cycle(),"completed");
      assert.equal(x.observed.at(-1),"consolidate");
      assert.equal(x.status().pendingEvents,0);
      assert.equal(x.status().failed,1);
      assert.equal(x.status().calls,5);
    }else{
      assert.equal(await x.cycle(),"completed");
      assert.equal(x.observed.at(-1),mode==="normal"?"extract":"consolidate",mode);
      if(mode==="battery"){
        x.setModel(async(input,opt)=>{
          assert.equal(input.role,"extract");opt.onSend();
          return {text:"invalid",usage:{input:1,output:1}};
        });
        assert.equal(await x.cycle(),"invalid");
        assert.equal(x.status().pendingEvents,0);
        assert.equal(x.status().calls,5);
        assert.equal(await x.cycle(),"idle");
      }
    }
  }
});

test("M3 two dense imports already make a full revision before a third new subject",async t=>{
  const x=lab(t,{dailyCalls:10});
  for(let i=0;i<6;i++)x.file("会场"+i+".txt",["茶歇","签到","中场"].map(s=>
    "场馆"+i+"的"+s+"安排按惯例执行。").join("\n\n"));
  await x.index.scan();x.request();
  const sizes:number[]=[];
  x.setModel(async(input,opt)=>{
    if(input.role==="consolidate")sizes.push(JSON.parse(input.material).events.filter((e:{increment:boolean})=>e.increment).length);
    return x.simulate(input,opt);
  });
  for(let i=0;i<10;i++)assert.equal(await x.cycle(),"completed");
  assert.deepEqual(sizes,[3,6,6,3]);
  assert.equal(x.status().pendingSources,0);
  assert.equal(x.status().pendingEvents,0);
  assert.equal(x.status().calls,10);
});

test("M3 postponement needs two runnable extractions, a published page and spare allowance",async t=>{
  for(const reason of ["backoff","exhausted","budget","correction","battery","overdue","normal"]){
    const x=lab(t,{dailyCalls:reason==="budget"?5:10});
    for(let i=0;i<4;i++)x.file("会议室"+i+".txt",["投影","白板","讲桌"].map(part=>
      "会议室"+i+"需要"+part+"。").join("\n\n"));
    await x.index.scan();x.request();
    for(let i=0;i<3;i++)assert.equal(await x.cycle(),"completed");
    assert.deepEqual(x.observed,["extract","consolidate","extract"]);
    assert.equal(x.status().pendingEvents,3);
    if(reason==="backoff"||reason==="exhausted"){
      const job=x.graph.db.get<{id:string}>("SELECT id FROM jobs WHERE k=? AND kind='extract' LIMIT 1",x.a.key)!;
      x.graph.db.run("UPDATE jobs SET attempt=?,due=? WHERE k=? AND id=?",reason==="backoff"?1:3,
        x.now()+(reason==="backoff"?30000:0),x.a.key,job.id);
    }
    x.state.battery=reason==="battery";
    if(reason==="overdue")x.advance(600001);
    if(reason==="correction"){
      const target=x.graph.pages(x.a.key)[0];
      x.runtime.controls.declare(x.a,x.revision(),"该房间更换为小会议厅。",target.id);
    }
    assert.equal(await x.cycle(),"completed");
    assert.equal(x.observed.at(-1),reason==="normal"?"extract":"consolidate",reason);
  }
});

test("M3 an explicit correction precedes a separate deferred revision without clearing its retry counter",async t=>{
  const x=lab(t,{dailyCalls:10});
  await x.index.scan();
  const old=x.runtime.controls.declare(x.a,x.revision(),"开场时间是周一。");
  x.request();assert.equal(await x.cycle(),"completed");
  x.runtime.controls.declare(x.a,x.revision(),"第三项先收集屏幕尺寸。");
  x.request();
  x.setModel(async(input,opt)=>{
    assert.equal(input.role,"consolidate");opt.onSend();throw new MemoryModelError("timeout");
  });
  assert.equal(await x.cycle(),"timeout");
  const delay=x.graph.db.get<{id:string;due:number;attempt:number}>(
    "SELECT id,due,attempt FROM jobs WHERE k=? AND kind='consolidate'",x.a.key)!;
  assert.equal(delay.attempt,1);assert(delay.due>x.now());
  const correction=x.runtime.controls.declare(x.a,x.revision(),"开场时间改为周二。",old);
  x.setModel(x.simulate);
  assert.equal(await x.cycle(),"completed");
  assert(x.graph.pages(x.a.key).some(v=>v.events.includes(correction)));
  assert.equal(x.status().pendingEvents,1);
  assert.deepEqual(x.graph.db.get("SELECT id,due,attempt FROM jobs WHERE k=? AND kind='consolidate'",x.a.key),delay);
  assert.equal(await x.cycle(),"idle");
  x.advance(30001);
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.status().pendingEvents,0);
  assert.equal(x.status().retries,1);
});

test("M3 after today's revision a routine retry leaves the last call for fresh evidence and survives rollover",async t=>{
  for(const dailyCalls of [6,7]){
    const x=lab(t,{dailyCalls});
    // Cross UTC midnight inside the existing grant's 24-hour lifetime.
    const midnight=Math.floor((x.a.auth.expires-1)/86_400_000)*86_400_000;
    x.advance(midnight-720_000-x.now());
    for(let i=0;i<4;i++)x.file("活动"+i+".txt",["桌椅","地毯","冰柜"].map(part=>
      "场地"+i+"要协调"+part+"。").join("\n\n"));
    await x.index.scan();x.request();
    for(let i=0;i<4;i++)assert.equal(await x.cycle(),"completed");
    assert.deepEqual(x.observed,["extract","consolidate","extract","extract"]);
    x.setModel(async(input,opt)=>{
      assert.equal(input.role,"consolidate");opt.onSend();throw new MemoryModelError("timeout");
    });
    // Make the revision due even with exactly one input and two calls left.
    // Otherwise ordinary work now shares the next revision with that input.
    x.advance(600_001);
    assert.equal(await x.cycle(),"timeout");
    const waiting=()=>x.graph.db.get("SELECT ids,attempt,due FROM jobs WHERE k=? AND kind='consolidate'",x.a.key);
    const retry=waiting();
    assert(retry);
    x.advance(30001);
    x.setModel(x.simulate);
    assert.equal(await x.cycle(),"completed");
    assert.equal(x.observed.at(-1),dailyCalls===6?"extract":"consolidate");
    if(dailyCalls===6){
      assert.equal(x.status().pendingSources,0);
      assert.equal(x.status().calls,dailyCalls);
      assert.equal(x.status().retries,0);
      assert.equal(await x.cycle(),"idle");
      assert.deepEqual(waiting(),retry);
      x.advance(midnight-x.now());
      assert.equal(await x.cycle(),"completed");
      assert.equal(x.observed.at(-1),"consolidate");
    }
    assert.equal(x.status().retries,1);
  }
});

test("M3 a timed-out revision can retry with a focused instruction but cannot cite another event",async t=>{
  for(const valid of [true,false]){
    const x=lab(t,{dailyCalls:5});
    x.turn("请在入口保留一张值班表。");
    x.request();
    assert.equal(await x.cycle(),"completed");
    const attempts:{material:string;instructions:string}[]=[];
    x.setModel(async(input,options)=>{
      attempts.push(input);options.onSend();
      if(attempts.length===1)throw new MemoryModelError("timeout");
      const {base}=JSON.parse(input.material);
      const changes=[{op:"quote",title:"值班表",kind:"topic",event:valid?"e1":"e999"}];
      return {text:JSON.stringify({base,changes}),usage:{input:1,output:1}};
    });
    assert.equal(await x.cycle(),"timeout");
    x.advance(30_001);
    assert.equal(await x.cycle(),valid?"completed":"invalid");
    assert.equal(attempts.length,2);
    assert.equal(attempts[0].material,attempts[1].material);
    assert.notEqual(attempts[0].instructions,attempts[1].instructions);
    assert.match(attempts[1].instructions,/只选一条/);
    assert.equal(x.status().pendingEvents,valid?0:1);
    assert.equal(x.graph.pages(x.a.key).length,valid?1:0);
  }
});

test("M3 a deferred fresh revision covers the final file in one call across midnight",async t=>{
  const x=lab(t,{dailyCalls:4});
  const midnight=Math.floor((x.a.auth.expires-1)/86_400_000)*86_400_000;
  x.advance(midnight-120_000-x.now());
  for(let i=0;i<3;i++)x.file("活动"+i+".txt",["桌椅","地毯","冰柜"].map(part=>
    "场地"+i+"要协调"+part+"。").join("\n\n"));
  await x.index.scan();x.request();
  for(let i=0;i<4;i++)assert.equal(await x.cycle(),"completed");
  assert.deepEqual(x.observed,["extract","consolidate","extract","extract"]);
  assert.equal(x.status().pendingSources,0);
  assert.equal(x.status().pendingEvents,6);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().calls,4);
  x.advance(midnight-x.now());
  assert.equal(await x.cycle(),"completed");
  assert.equal(x.observed.at(-1),"consolidate");
  assert.equal(x.status().pendingEvents,0);
  assert.equal(x.graph.pages(x.a.key).length,9);
  assert.equal(await x.cycle(),"idle");
  assert.equal(x.status().calls,1);
});

test("M4 an empty or held revision still leaves the last fresh evidence available for the next Chat",async t=>{
  for(const mode of ["empty","held"]){
    const x=lab(t,{dailyCalls:4});
    if(86_400_000-x.now()%86_400_000<60_000)x.advance(60_000);
    for(let i=0;i<3;i++)x.file("楼层"+i+".txt",["门卡","照明","送风"].map(part=>
      "卡号 AC-234"+i+" 关联"+part+"。").join("\n\n"));
    await x.index.scan();x.request();
    assert.equal(await x.cycle(),"completed");
    x.setModel(async(input,opt)=>{
      assert.equal(input.role,"consolidate");
      const result=await x.simulate(input,opt),data=JSON.parse(result.text);
      if(mode==="empty")data.changes=[];
      else for(const change of data.changes){change.review=true;change.title="暂留给管理页";}
      return {...result,text:JSON.stringify(data)};
    });
    assert.equal(await x.cycle(),"completed");
    x.setModel(x.simulate);
    assert.equal(await x.cycle(),"completed");
    const before=new Set(x.graph.recentEvents(x.a.key,20).map(e=>e.id));
    assert.equal(await x.cycle(),"completed");
    assert.deepEqual(x.observed,["extract","consolidate","extract","extract"]);
    assert.equal(x.status().pendingSources,0);
    assert.equal(x.status().pendingEvents,6);
    assert.equal(x.graph.pages(x.a.key).length,0);
    assert.equal(x.graph.pages(x.a.key,true).length,mode==="empty"?0:3);
    const fresh=x.graph.recentEvents(x.a.key,20).filter(e=>!before.has(e.id));
    assert.equal(fresh.length,3);
    const key=fresh[0].text.match(/AC-\d+/)![0];
    const selected=await x.runtime.recall(x.full,true).select(key,"another",new AbortController().signal);
    assert(selected.partial&&selected.records.some(r=>fresh.some(e=>e.id===r.link.id)));
    assert(!JSON.stringify(selected).includes("暂留给管理页"));
    assert.equal(x.status().calls,4);
  }
});

test("M3 a routine retry cannot strand the second fresh file when two calls remain",async t=>{
  for(const dailyCalls of [7,8]){
    const x=lab(t,{dailyCalls});
    if(86_400_000-x.now()%86_400_000<60_000)x.advance(60_000);
    for(let i=0;i<5;i++)x.file("活动"+i+".txt",["桌椅","地毯","冰柜"].map(part=>
      "场地"+i+"要协调"+part+"。").join("\n\n"));
    await x.index.scan();x.request();
    for(let i=0;i<4;i++)assert.equal(await x.cycle(),"completed");
    assert.deepEqual(x.observed,["extract","consolidate","extract","extract"]);
    x.setModel(async(input,opt)=>{
      assert.equal(input.role,"consolidate");opt.onSend();throw new MemoryModelError("timeout");
    });
    assert.equal(await x.cycle(),"timeout");
    x.advance(30001);
    x.setModel(x.simulate);
    assert.equal(await x.cycle(),"completed");
    assert.equal(x.observed.at(-1),dailyCalls===7?"extract":"consolidate");
    if(dailyCalls===7){
      assert.equal(await x.cycle(),"completed");
      assert.equal(await x.cycle(),"idle");
      assert.equal(x.status().pendingSources,0);
      assert.equal(x.status().retries,0);
      assert.equal(x.status().calls,dailyCalls);
      assert((x.status().pendingEvents??0)>0);
    }
  }
});

test("M3 only a real declaration or correction lets a retry outrank the final fresh file after a revision",async t=>{
  for(const mode of ["routine","declaration","correction"]){
    const x=lab(t,{dailyCalls:mode==="routine"?5:4});
    const rollover=86_400_000-x.now()%86_400_000;
    if(rollover<60_000)x.advance(rollover);
    x.file("安排.txt","旧的接待安排。");
    await x.index.scan();
    x.request();
    assert.equal(await x.cycle(),"completed");
    assert.equal(await x.cycle(),"completed");
    if(mode==="routine"){
      x.turn("观众从侧门入场。");x.request();
      assert.equal(await x.cycle(),"completed");
    }else{
      const put=(text:string,id?:string)=>x.runtime.controls.declare(x.a,x.revision(),text,id);
      put("志愿者在正门集合。",mode==="correction"?put("志愿者在侧门集合。"):undefined);
      x.request();
    }
    x.setModel(async(input,opt)=>{
      assert.equal(input.role,"consolidate");opt.onSend();throw new MemoryModelError("timeout");
    });
    assert.equal(await x.cycle(),"timeout");
    x.file("安排.txt","接待改在入口处搭台。");
    await x.index.scan();x.runtime.filesChanged(x.scope.id);
    x.advance(30_001);
    x.setModel(x.simulate);
    assert.equal(await x.cycle(),"completed",mode);
    assert.equal(x.observed.at(-1),mode==="routine"?"extract":"consolidate",mode);
    assert.equal(x.status().pendingSources,mode==="routine"?0:1,mode);
    assert.equal(x.status().retries,mode==="routine"?0:1,mode);
  }
});

test("M3 a normal statement cannot preempt a retrying correction on the last daily call",async t=>{
  const x=lab(t,{dailyCalls:2});
  await x.index.scan();
  const put=(text:string,id?:string)=>x.runtime.controls.declare(x.a,x.revision(),text,id);
  const correction=put("开幕改至周三。",put("周一开幕。"));
  x.request();
  x.setModel(async(_,opts)=>{opts.onSend();throw new MemoryModelError("timeout");});
  assert.equal(await x.cycle(),"timeout");
  x.advance(30001);
  put("给观众准备饮用水。");
  x.setModel(x.simulate);
  assert.equal(await x.cycle(),"completed");
  assert(x.graph.pages(x.a.key).some(v=>v.events.includes(correction)));
  assert.equal(x.status().retries,1);
  assert.equal(x.status().pendingEvents,1);
});

test("M3 an unrelated commit cannot clear a correction still waiting in backoff",async t=>{
  const x=lab(t);
  await x.index.scan();
  const put=(text:string,id?:string)=>x.runtime.controls.declare(x.a,x.revision(),text,id);
  const old=put("茶歇设在东厅。");x.request();await x.cycle();
  put("征集主持人。");
  x.setModel(async(_,opts)=>{opts.onSend();throw new MemoryModelError("timeout");});
  assert.equal(await x.cycle(),"timeout");
  x.advance(5000);
  const corrected=put("茶歇改在西厅。",old);
  assert.equal(await x.cycle(),"timeout");
  x.advance(25001);
  const pending=()=>x.queue.scope(x.a.key)!.dirty;
  const marks=()=>x.graph.db.all("SELECT 1 FROM invalidated WHERE k=?",x.a.key).length;
  assert(marks()>0);
  x.setModel(x.simulate);
  assert.equal(await x.cycle(),"completed");
  assert.equal(pending(),2);assert(marks()>0);
  assert(!x.graph.pages(x.a.key).some(v=>v.events.includes(corrected)));
  x.advance(5000);
  assert.equal(await x.cycle(),"completed");
  assert.equal(pending(),0);assert.equal(marks(),0);
  assert(x.graph.pages(x.a.key).some(v=>v.events.includes(corrected)));
});

test("M3 manually retrying an old rejected statement does not spend the last call ahead of a correction",async t=>{
  const x=lab(t,{dailyCalls:3});
  await x.index.scan();
  const put=(text:string,id?:string)=>x.runtime.controls.declare(x.a,x.revision(),text,id);
  put("准备活动时间表。");
  x.request();
  x.setModel(async(_,opts)=>{opts.onSend();return {text:"{}",usage:{input:1,output:1}};});
  assert.equal(await x.cycle(),"invalid");
  const correction=put("会议改到周三。",put("会议原定周二。"));
  x.setModel(async(_,opts)=>{opts.onSend();throw new MemoryModelError("timeout");});
  assert.equal(await x.cycle(),"timeout");
  x.setModel(x.simulate);x.request();
  assert.equal(await x.cycle(),"completed");
  assert(x.graph.pages(x.a.key).some(v=>v.events.includes(correction)));
  assert.equal(x.status().calls,3);
  assert.equal(x.status().pendingEvents,1);
});

test("project Code and Chat contribute to one partition with no duplicate saves or disabled turns",async t=>{
  const x=lab(t);
  await x.index.scan();
  x.turn(route.plan.text);
  x.advance(100);
  const code=x.saved(route.revision.text);
  code.meta.surface="code";
  x.save(code);x.runtime.saved(code);x.runtime.saved(code);
  assert.equal(x.status().pendingSources,2);
  const off=x.saved("不得记住");
  off.meta.surface="code";off.meta.memoryOff=true;
  x.save(off);x.runtime.saved(off);
  assert.equal(x.status().pendingSources,2);
  const result=await x.runtime.recall(x.full,true).select("继续","other",new AbortController().signal);
  const body=JSON.stringify(result.records);
  assert(body.includes(route.plan.text)&&body.includes(route.revision.text)&&!body.includes("不得记住"));
});

test("workspace-only conversations extract, consolidate and recall with no file discovery or manual scan wait",async t=>{
  startAtUtcNoon(t);
  const x=lab(t);
  x.runtime.interrupt(x.scope.id);
  x.catalog.revoke(x.scope.id);
  const p=x.catalog.add(x.b,x.catalog.inspect(x.b).identity,"对话项目");
  const auth=x.catalog.allow(p.id,"A","full")!;
  const a=x.runtime.bind(auth,x.policy,0);
  const probes=t.mock.method(x.sources,"reconcile");
  const saved=x.saved(route.revision.text);
  saved.meta.projectId=p.id;
  saved.meta.workspace=p.root;
  x.save(saved);
  x.runtime.saved(saved);
  assert.equal(x.queue.status(a.key).pendingSources,1);
  x.runtime.request(a,x.queue.scope(a.key)!.revision);
  assert.equal(await x.cycle(),"completed");
  assert.equal(await x.cycle(),"completed");
  const recall=await x.runtime.recall(auth,true).select("继续","current",new AbortController().signal);
  assert.deepEqual(recall.records.map(r=>r.item.kind),["overview"]);
  x.advance(600_000);
  x.runtime.filesChanged(p.id);
  x.advance(6000);
  await x.cycle();
  assert.equal(probes.mock.callCount(),0);
  assert.deepEqual(x.observed,["extract","consolidate"]);
  x.runtime.removeConversation("A",saved.meta.conversationKey!);
  assert.equal(x.graph.pages(a.key).length,0);
});
