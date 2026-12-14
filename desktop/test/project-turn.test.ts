import test from "node:test";
import assert from "node:assert/strict";
import { turnLab } from "./fixtures/turn-lab";
import { validContext } from "../../src/project-context";

test("read a long source end to end under a single explicit budget extension",async t=>{
  const {begin,index,file,root}=turnLab(t);
  const article="开篇。本次工作记录。" + "日期和地点依次安排。".repeat(1280)+"全文结论写在最后。";
  file("内部目录/全篇.txt",article);
  await index.scan();
  let requested=0;
  const turn=begin({extend:async(n,size)=>{
    requested++;
    assert(n<=6&&size<=32768);
    return true;
  }});
  assert((await turn.call(turn.grant,"0","project_list_sources",{})).isError);
  const context=await turn.prepare("开篇");
  await assert.rejects(turn.prepare("再问"));
  assert(validContext(context));
  assert(context.items.length);
  assert(!JSON.stringify(context).includes("内部目录"));
  const ref=context.items[0].ref;
  let cursor:string|undefined,body="",count=0;
  const sizes:number[]=[];
  do {
    const result=await turn.call(turn.grant,"page-"+(++count),"project_read_source",{ref,cursor});
    assert(!result.isError,result.text.slice(0,140));
    assert(!result.text.includes(root));
    sizes.push(Buffer.byteLength(result.text));
    assert(sizes.at(-1)!<=8192);
    const page=JSON.parse(result.text);
    body+=page.items.map((i:{excerpt:string})=>i.excerpt).join("");
    cursor=page.next;
  }while(cursor&&count<20);
  assert(!cursor);
  assert.equal(body,article);
  assert.equal(requested,1);
  assert.deepEqual(turn.usage,{calls:count,bytes:sizes.reduce((a,b)=>a+b)});
  assert(turn.usage.bytes>32768&&turn.usage.bytes<=65536);
  turn.end();
  assert.equal(turn.refs.size,0);
  assert((await turn.call(turn.grant,"late","project_list_sources",{})).isError);
});

test("mock dispatcher refuses reused calls, cursors, another turn, changed source or missing full grant",async t=>{
  const {file,begin,index,catalog,scope}=turnLab(t);
  for(let i=1;i<=9;i++)file("记录"+i+".md","会面安排第"+i+"天。"+"地".repeat(490));
  await index.scan();
  const a=begin(),b=begin({message:"b"});
  const context=await a.prepare("会面安排");
  assert(validContext(context)&&context.items.length>=4&&Buffer.byteLength(JSON.stringify(context))<=8192);
  await b.prepare("无匹配");
  const query={query:"会面安排",limit:1};
  const page=await a.call(a.grant,"search","project_search",query);
  const {next:cursor,items}=JSON.parse(page.text);
  assert(cursor&&items.length===1);
  assert((await a.call(a.grant,"search","project_search",query)).isError);
  assert((await a.call(b.grant,"another","project_search",query)).isError);
  assert((await a.call(a.grant,"list","project_list_sources",{cursor})).isError);
  assert((await a.call(a.grant,"query","project_search",{...query,limit:2,cursor})).isError);
  assert((await b.call(b.grant,"c","project_search",{...query,cursor})).isError);
  assert((await b.call(b.grant,"r","project_read_source",{ref:items[0].ref})).isError);
  const second=await a.call(a.grant,"page","project_search",{...query,cursor});
  assert(!second.isError&&JSON.parse(second.text).items[0].name!==items[0].name);
  assert((await a.call(a.grant,"again","project_search",{...query,cursor})).isError);
  file(items[0].name,"新内容");
  const old=await a.call(a.grant,"read","project_read_source",{ref:items[0].ref});
  assert.equal(JSON.parse(old.text).code,"source_changed");
  await assert.rejects(a.revalidate());
  const c=begin({authorized:catalog.allow(scope.id,"A","excerpts")!});
  await c.prepare("会面");
  assert(!c.canRead);
  assert((await c.call(c.grant,"list","project_list_sources",{})).isError);
  assert(!a.valid&&!b.valid);
});

test("queue charges once, rejects over-budget work, yields no data after revocation or cancellation",async t=>{
  const {begin,index,file,db,catalog,scope}=turnLab(t);
  file("目录/资料.txt","秋季交流计划");
  await index.scan();
  let approved=0;
  const a=begin({extend:async()=>{approved++;return false;}});
  await a.prepare("交流");
  const pages=await Promise.all(Array.from({length:10},(_,i)=>a.call(a.grant,"q"+i,"project_list_sources",{type:"txt"})));
  assert.equal(approved,1);
  assert.equal(a.usage.calls,6);
  assert.equal(pages.filter(p=>p.isError).length,4);
  assert(!pages[0].text.includes("目录"));
  assert.equal(JSON.parse(pages[8].text).code,"budget_exhausted");
  const b=begin();
  await b.prepare("交流");
  const abort=new AbortController();
  const validate=db.validate;
  db.validate=async(...args)=>{await validate(...args);abort.abort();};
  assert((await b.call(b.grant,"q","project_list_sources",{},abort.signal)).isError);
  db.validate=async(...args)=>{await validate(...args);catalog.revoke(scope.id);};
  const late=await b.call(b.grant,"r","project_search",{query:"交流"});
  assert(late.isError&&!late.text.includes("秋季"));
  assert.equal(b.usage.bytes,0);
});

test("endpoint, source and user revocation during preflight invalidate the entire selection",async t=>{
  const {begin,index,file,profiles,db}=turnLab(t);
  file("会议.txt","提议周六见");
  await index.scan();
  const a=begin();
  await assert.rejects(begin({owner:"B"}).prepare("见"));
  await assert.rejects(begin().prepare("见",{verify:()=>false}));
  const search=db.search;
  db.search=async(...args)=>{const value=await search(...args);profiles.set("A","other");return value;};
  await assert.rejects(a.prepare("提议"));
  assert.equal(a.refs.size,0);
});

import path from "node:path";
import { mkdirSync,renameSync } from "node:fs";
import { grantFolder } from "../src/main/custom/memory/paths";

test("a single shared index enforces per-connection directory identity on retrieval, list, validation and read",async t=>{
  const {file,begin,index,scope,catalog,root}=turnLab(t);
  const dir=path.join(root,"队伍");
  file("队伍/纪要.md","H-01 乙城方案");
  file("队伍甲/纪要.md","H-01 其他安排");
  await index.scan();
  const folder=grantFolder(scope,dir);
  const a=catalog.allow(scope.id,"A","full",folder)!;
  const b=catalog.allow(scope.id,"B","full",grantFolder(scope,dir+"甲"))!;
  assert(!catalog.valid({...a,folder:undefined}));
  assert(!catalog.valid({...a,level:"excerpts"}));
  const A=begin({authorized:a}),B=begin({authorized:b,owner:"B"});
  const left=await A.prepare("H-01"),right=await B.prepare("H-01");
  assert.deepEqual(left.items.map(i=>i.excerpt),["H-01 乙城方案"]);
  assert.deepEqual(right.items.map(i=>i.excerpt),["H-01 其他安排"]);
  assert.equal(JSON.parse((await A.call(A.grant,"1","project_list_sources",{})).text).items.length,1);
  const other=B.refs.get(right.items[0].ref)!.citation!;
  await assert.rejects(index.validate([other],folder.rel));
  assert.throws(()=>index.read(other.id,other.version,0,1,folder.rel));
  renameSync(dir,dir+"-old");
  mkdirSync(dir);
  assert(!A.valid && B.valid);
  assert.throws(()=>catalog.allow(scope.id,"A","full",folder));
});

test("no truncation or heading can invent a key, and duplicate discussion does not bury the decision",async t=>{
  const {begin,index,file}=turnLab(t);
  file("H-01.md","H-010 已完成");
  file("B.md","# H-01\n\nH-010 已完成");
  file("C.md","H-01 讨论\n\n".repeat(80));
  file("D.md","H-01 审核待定");
  await index.scan();
  const a=await begin().prepare("H-01 状态");
  assert(a.items.some(r=>r.excerpt==="H-01 审核待定"));
  assert.equal(a.items.filter(r=>r.excerpt==="H-01 讨论").length,1);
  assert(!a.items.some(r=>r.excerpt.includes("已完成")));
  const b=await begin().prepare("问".repeat(508)+"H-010 状态");
  assert(b.items.length&&b.items.every(r=>r.excerpt.includes("H-010")));
});

test("list filters before SQL paging and cursors survive unchanged scans, not changed contents",async t=>{
  const {begin,index,file,scope,catalog,root}=turnLab(t);
  for(let i=0;i<121;i++)file("队伍/a"+i+".md","讨论");
  file("队伍/z1.txt","摘要一");
  file("队伍/z2.txt","摘要二");
  await index.scan();
  const turn=begin({authorized:catalog.allow(scope.id,"A","full",grantFolder(scope,path.join(root,"队伍")))!});
  const context=await turn.prepare("未知",{records:(["user","assistant","external","decision"] as const).map(kind=>({
    item:{kind,excerpt:"无授权私有记录"},local:{kind,digest:"x",observedAt:1},
  }))});
  assert(!JSON.stringify(context).includes("无授权"));
  const list=(id:string,cursor?:string)=>turn.call(turn.grant,id,"project_list_sources",{type:"txt",limit:1,cursor});
  const first=JSON.parse((await list("first")).text);
  assert.equal(first.items[0].name,"z1.txt");
  file("别处/z.txt","其他材料");
  await index.scan();
  const next=JSON.parse((await list("next",first.next)).text);
  assert.equal(next.items[0].name,"z2.txt");
  assert(!next.next);
  const cursor=JSON.parse((await list("again")).text).next;
  file("队伍/z2.txt","新修订");
  await index.scan();
  assert((await list("stale",cursor)).isError);
});

test("abort ends outstanding budget request even without a response",async t=>{
  const {begin,index,file}=turnLab(t);
  file("x.md","例会");
  await index.scan();
  const gate=Promise.withResolvers<void>();
  const turn=begin({extend:()=>{gate.resolve();return new Promise(()=>{});}});
  await turn.prepare("例会");
  const tasks=Array.from({length:7},(_,i)=>turn.call(turn.grant,"q"+i,"project_list_sources",{}));
  await gate.promise;
  turn.end();
  assert((await tasks[6]).isError);
});

test("a long name, Markdown or Word heading can never shorten an exact identifier",async t=>{
  const {begin,index,file}=turnLab(t);
  const {makeDocx,wordParagraph}=await import("../../test/fixtures/documents");
  file("路线.md","# "+"甲".repeat(124)+"H-010\n\n方案已通过。");
  file("图表.docx",makeDocx(wordParagraph("乙".repeat(136)+"H-010",{style:"Heading1"})+wordParagraph("预算已通过。")));
  file("丙".repeat(76)+"H-010.txt","日程已通过。");
  await index.scan();
  assert.equal(index.lookup("H-01").matches.length,0);
  const turn=begin();
  const result=await turn.prepare("H-010");
  for(const key of ["方案","预算","日程"]){
    const hit=result.items.find(r=>r.excerpt.includes(key));
    assert(hit?.kind==="file",key);
    assert.match([hit.excerpt,hit.locator,hit.name].join(" "),/H-010/i);
  }
  const list=await turn.call(turn.grant,"l","project_list_sources",{});
  assert.match(list.text,/丙.*H-010\.txt/);
  const search=await turn.call(turn.grant,"s","project_search",{query:"H-01"});
  assert.deepEqual(JSON.parse(search.text).items,[]);
});

test("a crowded evidence packet reserves bytes for original and counterexample without losing conflict labels",async t=>{
  const {begin,index,file}=turnLab(t);
  file("甲.txt","住宿安排已通过。"+"甲".repeat(530));
  file("乙.txt","住宿安排有异议。"+"乙".repeat(530));
  await index.scan();
  const records=(["decision","decision","decision","user"] as const).map((kind,i)=>({
    item:{kind,excerpt:"住宿安排"+"旧".repeat(i===3?556:496),...(i<3?{status:"confirmed" as const,conflict:true}:{})},
    local:{kind,digest:"x",record:String(i),observedAt:1},
  }));
  const ctx=await begin().prepare("住宿安排",{records});
  assert(validContext(ctx));
  assert.equal(ctx.coverage,"partial");
  assert.equal(ctx.items.filter(i=>i.kind==="file").length,2);
  assert.equal(ctx.items.filter(i=>i.status==="confirmed"&&i.conflict&&i.limited).length,3);
  assert(ctx.items.some(i=>i.kind==="user"));
  assert(ctx.items.every(i=>i.limited));
  assert(Buffer.byteLength(JSON.stringify(ctx))<=8192);
});

test("a long opening with obsolete details cannot outrank the subject in the middle or at the end",async t=>{
  const {begin,index,file}=turnLab(t);
  const prefix="旧安排是住在丙城。";
  const change="第三站住宿改为回乙城过夜。";
  const long=prefix+"常规材料。".repeat(98)+change;
  file("新方案.txt",long);
  file("另一版.txt",prefix+"行程简介。".repeat(50)+change+"行程附记。".repeat(50));
  await index.scan();
  const records=(["decision","decision","decision","user"] as const).map((kind,i)=>({
    item:{kind,excerpt:long,...(i<3?{status:"confirmed" as const,conflict:true}:{})},
    local:{kind,digest:"x",record:String(i),observedAt:1},
  }));
  const ctx=await begin().prepare("第三站住宿？",{records});
  assert.equal(ctx.items.length,6);
  assert(ctx.items.every(i=>i.limited&&i.excerpt.includes(change)));
  assert(validContext(ctx));
});

test("repeated ledger entries cannot hide a final approval across both search paths",async t=>{
  const {begin,index,file}=turnLab(t);
  file("台账.md","H-01 等待审核。\n\n".repeat(90)+"H-01 审批通过。");
  await index.scan();
  const query="H-01 现在是什么状态？",turn=begin();
  const ctx=await turn.prepare(query);
  assert(ctx.items.some(i=>i.excerpt==="H-01 审批通过。"));
  assert.equal(ctx.items.length,2);
  const result=await turn.call(turn.grant,"check","project_search",{query});
  assert.match(result.text,/审批通过/);
  assert.equal(JSON.parse(result.text).items.length,2);
});

test("distinct heading contexts survive, and hitting the query ceiling is disclosed",async t=>{
  const {begin,index,file}=turnLab(t);
  file("审批.md","# 甲组\n\nH-33 待审\n\n# 乙组\n\nH-33 待审");
  file("超长台账.md","H-22 仍在讨论\n\n".repeat(1026)+"H-22 已定稿");
  await index.scan();
  const turn=begin();
  const initial=await turn.prepare("H-33");
  const sections=(items:{locator?:string}[])=>{
    assert.equal(items.length,2);
    for(const group of ["甲组","乙组"])assert(items.some(i=>i.locator?.includes(group)),group);
    assert(items.every(i=>i.locator?.includes("行")));
  };
  sections(initial.items);
  sections([...turn.refs.values()]);
  const follow=await turn.call(turn.grant,"follow","project_search",{query:"H-33"});
  sections(JSON.parse(follow.text).items);
  const result=JSON.parse((await turn.call(turn.grant,"cap","project_search",{query:"H-22"})).text);
  assert.equal(result.coverage,"partial");
  assert(result.limit);
});

test("the final byte budget still keeps an exact key in the middle of a long entry",async()=>{
  const {cut}=await import("../src/main/custom/memory/excerpt");
  const text="甲".repeat(195)+"H-010 预算不变。"+"乙".repeat(180)+"H-01 预算另议。"+"丙".repeat(210);
  const item=cut({ref:"R15",kind:"file",excerpt:text,name:"H-01.txt"},360,"H-01 预算");
  assert(item?.limited&&item.excerpt.includes("H-01 预算另议"));
  assert(!item.excerpt.includes("H-010"));
  assert(Buffer.byteLength(JSON.stringify(item))<=360);
  assert(item.excerpt.startsWith("…")&&item.excerpt.endsWith("…"));
});
