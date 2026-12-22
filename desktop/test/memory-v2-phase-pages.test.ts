import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event } from "../src/main/custom/memory/v2/contracts";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { organizer, queueOrganization, validateRevision } from "../src/main/custom/memory/v2/organize";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake } from "./fixtures/memory-v2-pipeline";
import { packMemory, Recall } from "../src/main/custom/memory/v2/recall";

test("M3 preserve assignments needed to interpret a short continuation, not an explicit replacement",async t=>{
  for(const [after,hold] of [
    ["继续照上次的办，一边一位。",true],
    ["讨论过了，还是一边一位。",true],
    ["验票仍按原来的安排。",true],
    ["验票仍然按原方案。",true],
    ["照上次的安排。",true],
    ["按照之前的办。",true],
    ["还是换个顺序。",true],
    ["东口改由小秦验票。",true],
    ["还是定为东口小秦，西口小汪。",false],
    ["东口依旧小夏，西口改为小秦。",false],
    ["东口还是小夏，西口换成小叶。",false],
    ["还是改成统一网上验票。",false],
    ["This part remains as before.",true],
    ["我们把验票员换成小吴和小夏。",false],
    ["验票改为东口小吴，西口小夏。",false],
  ] as const){
    const x=organizeLab(t),before="验票东口小夏，西口小吴。";
    for(const text of [before,after]){
      x.addTurn(text);await x.extract();
      assert.equal(await x.run(({pages,events})=>[{
        op:"quote",kind:"topic",title:"验票记录",event:events.find(e=>e.increment)!.id,
        ...pages.length?{id:pages[0].id}:{},
      }]),"completed");
    }
    assert.equal(x.pages()[0].text,hold?before:after,after);
    const context=await new Recall(x.sources,x.full,x.current).select("继续吧","other",
      new AbortController().signal,undefined,undefined,true);
    let n=0;
    const sent=packMemory(context,()=>"R"+(++n)).value.items;
    if(hold)assert(sent.some(i=>i.title.includes("待复核")&&i.excerpt===before),after);
    else assert(!sent.some(i=>i.excerpt===before));
    assert(sent.some(i=>i.excerpt===after));
  }
});

test("M3 file observation order alone cannot retire a user's account of the project",()=>{
  const older="套装数量缩减两套，其他要求照旧。",note="样件包含在总数里。";
  const attempt=(before:string,after:string,op:"quote"|"archive"|"write")=>{
    const ctx={
      base:7,pending:new Set(["n"]),invalidated:0,
      pages:new Map([["p",{id:"prior",version:4,at:20,evidenceAt:10,events:["o"],
        title:"套装",kind:"overview" as const,state:"observation" as const,text:older}]]),
      events:new Map<string,Event>([["e1",{id:"n",at:30,sources:["f"],text:note,state:"observation",review:false}],
        ["e2",{id:"o",at:10,sources:["s"],text:older,state:"observation",review:false}]]),
      roles:new Map([["o",[before]],["n",[after]]]),
    };
    const change=op==="archive"?{op,id:"p",events:["e1"]}:op==="quote"?
      {op,id:"p",kind:"overview",event:"e1",title:"样件"}:
      {op,kind:"overview",title:"样件",state:"observation",text:note,events:["e1"],replaces:["p"]};
    const result=validateRevision(JSON.stringify({base:7,changes:[change]}),ctx).changes[0];
    return result.op==="write"&&!!result.review;
  };
  for(const op of ["quote","write"] as const){
    assert(attempt("user","file",op));
    assert(!attempt("file","file",op));
    assert(!attempt("user","user",op));
  }
  assert.throws(()=>attempt("user","file","archive"),/invalid/);
  assert(!attempt("file","file","archive"));
});

test("M3 an archive cannot omit the earlier statement on which its evidence depends",()=>{
  const text="东门由小夏负责，西门由小吴负责。";
  for(const update of ["仍然按原计划办。","东西门负责人对调。","西门改成小林。","按照上次的来。"]){
    const ctx={
      base:7,pending:new Set(["n"]),invalidated:0,
      pages:new Map([["p",{id:"p0",version:4,at:20,evidenceAt:10,events:["o"],title:"门岗",
        kind:"overview" as const,state:"observation" as const,text}]]),
      events:new Map<string,Event>([["e1",{id:"n",at:30,sources:["n"],text:update,state:"observation",review:false}],
        ["e2",{id:"o",at:10,sources:["o"],text,state:"observation",review:false}]]),
      roles:new Map([["o",["user"]],["n",["user"]]]),
    };
    for(const events of [["e1"],["e1","e2"]]){
      const archive={op:"archive",id:"p",events};
      assert.throws(()=>validateRevision(JSON.stringify({base:7,changes:[archive]}),ctx),/invalid/,update);
    }
  }
});

test("M3 later file evidence cannot retire a personal report by adding incidental references",()=>{
  const text="现场已经清点过了。",note="现场还需要清点。",extra="场地刚打扫过。";
  for(const [role,at] of [["assistant",30],["user",30],["user",5]] as const){
    const ctx={
      base:7,pending:new Set(["n","u"]),invalidated:0,
      pages:new Map([["p",{id:"p0",version:4,at:20,evidenceAt:10,events:["o"],
        title:"现场",kind:"overview" as const,state:"observation" as const,text}]]),
      events:new Map<string,Event>([["e1",{id:"n",at:30,sources:["f"],text:note,state:"observation",review:false}],
        ["e2",{id:"o",at:10,sources:["s"],text,state:"observation",review:false}],
        ["e3",{id:"u",at,sources:["t"],text:extra,state:role==="assistant"?"proposal":"observation",review:false}]]),
      roles:new Map([["o",["user"]],["n",["file"]],["u",[role]]]),
    };
    for(const events of [["e1","e2"],["e1","e3"],["e1","e2","e3"]]){
      const edit={op:"write",id:"p",kind:"overview",events,state:"observation",text:note,title:"现场"};
      const apply=(change:unknown)=>validateRevision(JSON.stringify({base:7,changes:[change]}),ctx).changes[0];
      const result=apply(edit);
      assert(result.op==="write"&&result.review);
      assert.throws(()=>apply({op:"archive",id:"p",events}),/invalid/);
      if(role==="user"&&events.includes("e3")){
        const user=ctx.events.get("e3")!;
        user.text=note;
        const confirmed=apply(edit);
        assert(confirmed.op==="write");
        assert.equal(!!confirmed.review,at<10);
        user.text=extra;
      }
    }
  }
});

test("M3 a file imported after a user report is separate evidence at the next handoff",async t=>{
  const x=organizeLab(t),user="采购把数量减了一半。",file="样品算入总数。";
  x.addTurn(user);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(()=>({quotes:[{id:"s1",quote:user,state:"observation"}]}))),"completed");
  assert.equal(await x.run(({events})=>[{op:"quote",kind:"topic",title:"采购",event:events[0].id}]),"completed");
  x.file("说明.txt",file);
  await x.index.scan();
  assert.equal((await x.sources.reconcile(x.a))?.added,1);
  await x.extract();
  assert.equal(await x.run(({pages,events})=>{
    const row=events.find(e=>e.increment)!;
    assert.deepEqual(row.roles,["file"]);
    assert.deepEqual((pages[0] as {quoteWith?:string[]}).quoteWith,[]);
    return [{op:"quote",id:pages[0].id,kind:"topic",title:"样品",event:row.id}];
  }),"completed");
  assert.deepEqual(x.pages().map(p=>p.text),[user]);
  const next=await new Recall(x.sources,x.full,x.current).select("采购量", "other",new AbortController().signal);
  let id=0;
  const sent=packMemory(next,()=>"R"+(++id)).value.items;
  assert(sent.some(i=>i.excerpt===user&&i.title.includes("待复核")));
  assert(sent.some(i=>i.excerpt===file&&i.role==="file"));
});

test("M3 an unexplained swap must carry the old assignment and the new direction together",async t=>{
  for(const [update,needsPrior] of [
    ["两个窗口的经办人对调。",true],
    ["窗口次序倒过来。",true],
    ["Swap the two counters.",true],
    ["两个窗口的经办人对调，一号窗口提前开门，二号窗口延后关门。",true],
    ["一号窗口改由小林接待，二号窗口改由小夏接待。",false],
    ["两个窗口的经办人对调，一号窗口小林，二号窗口小夏。",false],
    ["两台电脑已经换好。",false],
  ] as const){
    const x=organizeLab(t);
    const before="一号窗口小夏，二号窗口小林。";
    for(const text of [before,update]){
      x.addTurn(text);await x.extract();
      assert.equal(await x.run(({pages,events})=>[{
        op:"quote",kind:"topic",title:"窗口安排",event:events.find(e=>e.increment)!.id,
        ...pages.length?{id:pages[0].id}:{},
      }]),"completed");
    }
    assert.equal(x.pages().length,1);
    assert.equal(x.pages()[0].text,needsPrior?before:update,update);
    if(!needsPrior)continue;
    const data=await new Recall(x.sources,x.full,x.current).select("这两个窗口分别由谁接待？","other",
      new AbortController().signal,undefined,undefined,true);
    let n=0;
    const rows=packMemory(data,()=>"R"+(++n)).value.items;
    assert(rows.some(i=>i.title.includes("待复核")&&i.excerpt===before),update);
    assert(rows.some(i=>i.kind==="event"&&i.excerpt===update),update);
  }
});

function page(lines:string[],title:string,text?:string,shared=false){
  const events=new Map<string,Event>();
  lines.forEach((line,i)=>events.set("e"+(i+1),{
    text:line,id:"event"+i,state:"observation",sources:[shared?"s":"s"+i],at:shared?1:i+1,review:false,
  }));
  const ids=[...events.values()].map(e=>e.id);
  const candidate=text===undefined?{op:"quote",event:"e1"}:{op:"write",events:[...events.keys()],text,state:"observation"};
  const [item]=validateRevision(JSON.stringify({base:1,changes:[{...candidate,title,kind:"topic"}]}),{
    base:1,pages:new Map(),events,pending:new Set(ids),invalidated:0,roles:new Map(ids.map(id=>[id,["file"]])),
  }).changes;
  assert(item.op==="write");
  assert.equal(item.text,text??lines[0]);
  return item;
}

test("M3 a subject heading is not a historical claim but an obsolete assignment still needs review",()=>{
  assert(!page(["钥匙改由小陈保管。"],"钥匙").review);
  assert(page(["原先钥匙归小李，后来改交小陈。"],"钥匙归小李").review);
});

test("M3 neither a heading nor a rewrite may silently strip a negative from a statement",()=>{
  for(const [source,claim,topic] of [
    ["东库尚未解封。","东库已解封","东库记录"],
    ["楼梯不再开放。","楼梯开放","楼梯记录"],
    ["The annex is not open.","The annex is open","Annex log"],
  ]){
    assert(page([source],claim).review,claim);
    assert(page([source],topic,claim).review,claim);
    assert(!page([source],topic).review,topic);
  }
});

test("M3 a heading cannot assign a quoted event to a different named object in its evidence",()=>{
  for(const [one,other,bad,good] of [
    ["东楼闭馆。","西楼继续开放。","西楼","东楼"],
    ["XZ-412 负责登记。","XZ-418 负责接待。","XZ-418","XZ-412"],
    ["Dahlia was seated.","Clover was absent.","Clover","Dahlia"],
  ]){
    assert(page([one,other],bad,one).review,bad);
    assert(!page([one,other],good,one).review,good);
    assert(!page([one,other],"值勤记录",one+other).review);
  }
  assert(page(["东楼闭馆。","西楼继续开放。"],"西楼记录",undefined,true).review);
  assert(!page(["东楼闭馆。","西楼继续开放。"],"东楼记录",undefined,true).review);
});

test("M3 a former plan is not evidence that work is still pending",()=>{
  for(const [source,current,topic] of [
    ["原计划翻修门廊。","目前仍待翻修门廊","门廊"],
    ["窗帘原定交付。","窗帘仍需交付","窗帘"],
    ["The mural was scheduled for repainting.","The mural is still pending repainting","The mural"],
  ]){
    assert(page([source],current).review,current);
    assert(page([source],topic,current).review,current);
    assert(!page([source],topic).review,source);
    assert(!page([source,current+"。"],topic,current+"。").review,current);
  }
});

test("M3 an explicit later decision in the same source qualifies an earlier open question, in either event order",()=>{
  const initial="帷幕配色尚未敲定。",decision="后来帷幕配色已敲定为银灰。",topic="帷幕配色记录";
  assert(page([initial,decision],topic,undefined,true).review);
  for(const rows of [[initial,decision],[decision,initial],[initial+decision]]){
    assert(page(rows,topic,"帷幕配色仍未敲定。",true).review);
    assert(page(rows,"帷幕配色仍未敲定",initial+decision,true).review);
    assert(!page(rows,topic,decision,true).review);
    assert(!page(rows,topic,initial+decision,true).review);
  }
  assert(!page([initial,"后来地毯配色已敲定为银灰。"],topic,undefined,true).review);
  assert(!page([initial,"后来帷幕配色仍未敲定。"],topic,undefined,true).review);
  assert(!page([initial,"提议帷幕配色定为银灰。"],topic,undefined,true).review);
  assert(!page(["剧团尚未决定是否加演。","后来剧团已决定调整巡演路线。"],"剧团记录",undefined,true).review);
  assert(page(["舞台高度尚未确认。","舞台高度最终确定为齐平。"],"舞台高度记录",undefined,true).review);
  assert(page(["售票点尚未决定。","售票点现已选定。"],"售票点记录",undefined,true).review);
});

test("M3 keep a standalone reply preference out of published project pages and retain project constraints",async t=>{
  const x=organizeLab(t),style="以后请默认用简体中文回答。",rule="以后展品介绍默认用简体中文。";
  x.addTurn(style);x.addTurn(rule);await x.extract();
  assert.equal(await x.run(({events})=>[
    {op:"quote",kind:"topic",title:"回答记录",event:events[0].id},
    {op:"quote",kind:"preference",title:"语言习惯",event:events[0].id},
    {op:"quote",kind:"overview",title:"展品介绍记录",event:events[1].id},
  ]),"completed");
  assert.deepEqual(x.pages().map(p=>p.text),[rule]);
  assert.deepEqual(new Set(x.graph.pages(x.a.key,true).filter(p=>p.review).map(p=>p.kind)),new Set(["topic","preference"]));
});

test("M3 style adverbs do not turn a reply preference into a project page",async t=>{
  for(const style of ["以后都用中文回复。","以后请你都用中文回答。"]){
    const x=organizeLab(t);
    x.addTurn(style);await x.extract();
    assert.equal(await x.run(({events})=>[
      {op:"quote",kind:"topic",title:"答复格式",event:events[0].id},
    ]),"completed");
    assert.equal(x.pages().length,0);
    assert.equal(x.graph.pages(x.a.key,true).find(p=>p.review)?.text,style);
  }
});

test("M3 show which new quotes are eligible for an edit, never suggest replacing a requirement with progress",async t=>{
  const x=organizeLab(t),fact="舞台踏板装好了。",change="舞台踏板改铺防滑垫。";
  x.addTurn("舞台踏板要铺地毯。");await x.extract();
  assert.equal(await x.run(({events})=>[{op:"quote",kind:"topic",title:"舞台踏板",event:events[0].id}]),"completed");
  x.addTurn(fact);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(()=>({quotes:[{id:"s1",quote:fact,state:"observation"}]}))),"completed");
  x.addTurn(change);await x.extract();
  queueOrganization(x.graph,x.a,true);
  const lease=x.queue.lease(x.a)!;
  const work=organizer(x.graph)(x.a,lease),data=JSON.parse(work.input.material);
  const [page]=data.pages;
  const id=(text:string)=>data.events.find((e:Event)=>e.text===text).id;
  assert.deepEqual(page.quoteWith,[id(change)]);
  assert.match(work.input.instructions,/quoteWith/);
  const edit=(text:string)=>work.validate(JSON.stringify({base:lease.base,changes:[
    {op:"quote",id:page.id,kind:"topic",title:"舞台踏板",event:id(text)},
  ]}));
  assert.throws(()=>edit(fact),/invalid/);
  assert.doesNotThrow(()=>edit(change));
});

test("M3 identify shared source evidence without exposing a source ID or assigning a date to a decision",async t=>{
  const x=organizeLab(t),earlier="新厅布景尚未选定。",change="后来新厅布景已选定为竹林。";
  x.addTurn("新厅布景先用山水。");await x.extract();
  assert.equal(await x.run(({events})=>[{op:"quote",kind:"topic",title:"新厅布景",event:events[0].id}]),"completed");
  x.addTurn(earlier+change);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(()=>({quotes:[change,earlier].map(quote=>({id:"s1",quote,state:"observation"}))}))),"completed");
  queueOrganization(x.graph,x.a,true);
  const lease=x.queue.lease(x.a)!;
  const {input,refs}=organizer(x.graph)(x.a,lease),data=JSON.parse(input.material);
  assert.deepEqual(data.sameSource,[["e1","e2"]]);
  assert.deepEqual(data.events.map((e:Event)=>e.text),[change,earlier,"新厅布景先用山水。"]);
  assert(!input.instructions.includes(change));
  for(const ref of refs)assert(!input.material.includes(ref.id));
  assert.match(input.instructions,/sameSource/);
  assert.match(input.instructions,/"id":"p1"/);
  assert.match(input.instructions,/kind.*overview.*topic.*experience.*preference/);
  assert.equal(data.base,lease.base);
  assert.match(input.instructions,/照抄输入顶层/);
  const retry=organizer(x.graph)(x.a,{...lease,attempt:2}).input;
  assert.equal(retry.material,input.material);
  assert.match(retry.instructions,/只选一条/);
  assert(Buffer.byteLength(retry.instructions)<Buffer.byteLength(input.instructions));
});

test("M3 invented kinds, states and fields cannot displace a page, while a new decision can",async t=>{
  const x=organizeLab(t),first="迎宾区先铺草席。",next="迎宾区改为铺木地板。",title="迎宾区记录";
  x.addTurn(first);await x.extract();
  assert.equal(await x.run(()=>[{op:"quote",kind:"overview",title,event:"e1"}]),"completed");
  const [old]=x.pages();
  x.addTurn(next);await x.extract();
  const update={op:"quote",kind:"overview",id:"p1",title,event:"e1"};
  for(const bad of [{...update,kind:"project"},{...update,project:"preference"},
    {op:"write",kind:"overview",id:"p1",title,text:next,state:"current",events:["e1"]}]){
    assert.equal(await x.run(()=>[bad]),"invalid");
    assert.deepEqual(x.pages(),[old]);
    x.queue.retry(x.a);
  }
  assert.equal(await x.run(()=>[update]),"completed");
  const [current]=x.pages();
  assert.equal(x.pages().length,1);
  assert.equal(current.id,old.id);
  assert.equal(current.text,next);
  assert.equal(x.graph.page(x.a.key,old.id,old.version)?.text,first);
});

test("stable history cannot become an increment or bypass a stale version check",async t=>{
  const x=organizeLab(t);
  for(const site of ["北院","南院","东院","西院","花园"]){
    x.addTurn(site+"保留原有布局。");await x.extract();
    assert.equal(await x.run(({events})=>[{op:"quote",event:events.find(e=>e.increment)!.id,kind:"topic",title:site+"布局"}]),"completed");
  }
  x.addTurn("正厅保留原有走廊。");await x.extract();
  queueOrganization(x.graph,x.a,true);
  const lease=x.queue.lease(x.a)!,work=organizer(x.graph)(x.a,lease);
  const data=JSON.parse(work.input.material);
  assert.equal(data.events[0].id,"e101");
  assert.equal(data.events.at(-1).id,"e1");
  assert.equal(new Set(data.events.map((e:Event)=>e.id)).size,data.events.length);
  const attempt=(base:number,event:string)=>work.validate(JSON.stringify({base,changes:[{op:"quote",event,kind:"topic",title:"正厅走廊"}]}));
  assert.throws(()=>attempt(data.base,"e101"));
  assert.throws(()=>attempt(data.base-1,"e1"));
  assert.doesNotThrow(()=>attempt(data.base,"e1"));
});
