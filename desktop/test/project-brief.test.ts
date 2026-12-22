import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import path from "node:path";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {validContext,validProjectReply} from "../../src/project-context";
import type {SessionMeta} from "../src/shared/types";
import {lineKey,lineBasis} from "../src/main/custom/memory/outline";
import {projectBrief} from "../src/main/custom/memory/brief";
import {grantFolder} from "../src/main/custom/memory/paths";
import {Knowledge} from "../src/main/custom/memory/knowledge";
import {briefLab,handoff,materials,prompts} from "./fixtures/project-brief";

test("the editable Trial handoff matches the synthetic nine-item comparison",()=>{
  assert.equal(readFileSync(new URL("../../docs/v1/sample-project/handoff.md",import.meta.url),"utf8").trim(),handoff);
});

test("B0 no keywords, negotiated file tools only. Measure first context separately from an informed search",async t=>{
  const {meta,file,scope,open,index,db,addRecord}=briefLab(t);
  assert(!scope.semantic&&!scope.rerank);
  file("本期/小组.md",handoff);
  await index.scan();
  await addRecord({topic:"交付",status:"confirmed",statement:materials[2][1]});
  const results=[];
  for(const text of prompts){
    const job=open().begin({meta,id:randomUUID(),text,valid:()=>true,read:true})!;
    const {contextV1:c,projectReadGrant:grant}=(await job.prepare())!;
    job.received();
    const hits=materials.filter(([,value])=>JSON.stringify(c).includes(value)).length;
    assert.equal(hits,0);
    const controller=new AbortController();
    const found=await job.call(grant!,randomUUID(),"project_search",{query:"图注"},controller.signal);
    assert(!found.isError&&found.text.includes(materials[4][1]));
    results.push({hits,bytes:Buffer.byteLength(JSON.stringify(c)),informedSearch:Buffer.byteLength(found.text)});
    job.end();
  }
  assert.match((await db.search(scope.id,"图注")).method,/词法/);
  t.diagnostic(JSON.stringify(results));
});

test("B1 file-only warm start uses labelled quotes with versioned positions, never infers an approval",async t=>{
  const {file,scope,index,db,book,full}=briefLab(t);
  file("甲.md",handoff);
  file("最新已完成.md","尚未完成，下一步是否可行需要再议。");
  await index.scan();
  const {records}=await projectBrief(db,book,full);
  assert.equal(records.length,9);
  assert.equal(new Set(records.map(r=>r.section)).size,9);
  for(const {item,local} of records) {
    assert.equal(item.kind,"file");
    assert(!item.status&&local.citation&&item.name==="甲.md"&&item.locator);
    const {passages}=await db.read(scope.id,local.citation,1);
    assert.equal(passages[0].text,item.excerpt);
  }
  file("甲.md","## 下一步\n核对回执\n\n## 已完成\n寄出印样");
  await index.scan();
  const newer=await projectBrief(db,book,full);
  assert.deepEqual(newer.records.map(r=>[r.section,r.item.excerpt]),[["done","寄出印样"],["next","核对回执"]]);
  await assert.rejects(db.validate(scope.id,[records[0].local.citation!]));
  file("甲.md","一句没有任何标记的话。");
  await index.scan();
  assert.deepEqual((await projectBrief(db,book,full)).records,[]);
});

test("B1 records precede suggestions, show conflicts and proposals, and respect scope, corrections and the project switch",async t=>{
  const {file,scope,root,project,addRecord,add,b,index,db,book,catalog,full}=briefLab(t);
  file("可读/笔记.md",handoff);
  file("私有/笔记.md","下一步：其他小组的未公开材料。");
  await index.scan();
  const other=add(b);
  await book.update({revision:book.revision,project:other.id,request:randomUUID(),action:{op:"add",data:{statement:"隔壁项目的行程",status:"confirmed"}}});
  const s=(await db.search(project,"图注")).matches[0];
  const citation={id:s.source.id,version:s.source.version,part:s.part};
  await addRecord({statement:"仅做校样",topic:"发布",status:"confirmed"});
  await addRecord({statement:"制作海报",topic:"发布",status:"confirmed"});
  await addRecord({statement:"考虑音频版",section:"open",status:"proposal"});
  await addRecord({statement:"暂停校对",section:"next",status:"confirmed",citation});
  const first=await projectBrief(db,book,full);
  assert.equal(first.records.filter(r=>r.item.conflict).length,2);
  assert(first.records.some(r=>r.item.status==="proposal"&&r.section==="open"));
  assert(!JSON.stringify(first.records).includes("隔壁"));
  const original=first.records.find(r=>r.section==="next")!;
  assert.equal(original.item.excerpt,"暂停校对");
  const narrow=catalog.allow(project,"A","full",grantFolder(scope,path.join(root,"可读")))!;
  assert.throws(()=>first.verify());
  const restricted=await projectBrief(db,book,narrow);
  assert(restricted.records.some(r=>r.item.excerpt==="暂停校对"));
  assert(!/私有|其他小组|考虑音频|仅做校样|制作海报|隔壁/.test(JSON.stringify(restricted.records)));
  const all=catalog.allow(project,"A","full")!;
  await addRecord({statement:"改为电话核对",section:"next",status:"confirmed",supersedes:original.local.record});
  const current=await projectBrief(db,book,all);
  assert.equal(current.records.find(r=>r.section==="next")!.item.excerpt,"改为电话核对");
  assert(!JSON.stringify(current.records).includes("暂停校对"));
  const opts={enabled:true,preferences:{},extract:false,history:false,background:false};
  book.saveSettings(book.revision,opts,project,true,false);
  assert.throws(()=>current.verify());
  await assert.rejects(projectBrief(db,book,all));
  const reopened=new Knowledge(db);
  assert.equal(reopened.settings(project).projectOverview,false);
  assert.equal(reopened.settings(other.id).projectOverview,true);
  reopened.saveSettings(reopened.revision,opts,project,false);
  assert.equal(reopened.settings(project).projectOverview,false);
});

function active(t:Parameters<typeof briefLab>[0]){
  const x=briefLab(t);
  const current=x.open();
  const begin=(text=prompts[0],patch:Partial<SessionMeta>={},conversation=current,brief=true)=>
    conversation.begin({meta:{...x.meta,...patch},id:randomUUID(),text,valid:()=>true,read:true,brief});
  return {...x,current,begin};
}
const size=(x:unknown)=>Buffer.byteLength(JSON.stringify(x));
const signal=new AbortController().signal;
test("B2 handoff reaches the first delivered turn, within budget and traceable. Repeat only on refresh, reset or material drift",async t=>{
  const {begin,file,open,index,scope,current,addRecord}=active(t);
  file("本期/小组.md",handoff);
  await index.scan();
  await addRecord({topic:"交付",status:"confirmed",statement:materials[2][1]});
  assert(!scope.semantic&&!scope.rerank);
  const results=[];
  for(const text of prompts) {
    const job=begin(text,{},open())!;
    const start=performance.now();
    const {contextV1:c,projectReadGrant:grant}=(await job.prepare())!;
    const elapsed=Math.round(performance.now()-start);
    assert(validContext(c)&&c.overview&&c.overviewRead&&size(c)<=8192&&size(c.overview)<=3584);
    const hits=materials.filter(([,value])=>JSON.stringify(c).includes(value)).length;
    assert.equal(hits,9);
    assert.equal(c.items.length,0);
    assert.equal(c.overview.items.filter(r=>r.status==="confirmed").length,1);
    const receipt=job.receipt("sent");
    assert.equal(receipt.overview?.count,c.overview.items.length);
    assert(!JSON.stringify(receipt).includes(materials[4][1]));
    const ref=c.overview.items.find(i=>i.section==="next")!.ref;
    assert((await job.call(grant!,"pre","project_overview",{view:"brief"},signal)).isError);
    job.received();
    const document=await job.call(grant!,"original","project_read_source",{ref},signal);
    assert(!document.isError&&document.text.includes(materials[4][1]));
    const call=await job.call(grant!,"again","project_overview",{view:"brief"},signal);
    const body=JSON.parse(call.text);
    assert(validProjectReply("project_overview",body,"brief"));
    assert(body.items.every((i:{ref:string})=>!receipt.refs.some(j=>i.ref===j.ref)));
    job.reported(call);
    assert(job.receipt("received").refs.length>receipt.refs.length);
    results.push({hits,bytes:size(c),overview:size(c.overview),elapsedMs:elapsed});
    job.end();
  }
  t.diagnostic(JSON.stringify(results));
  const turn=async(ask:string,has:boolean,ack=true)=>{
    const j=begin(ask)!;
    const packet=(await j.prepare())!;
    assert.equal(!!packet.contextV1.overview,has);
    if(ack)j.received();
    j.end();
    return packet.contextV1;
  };
  await turn("你好",true,false);
  await turn("你好",true);
  await turn("图注在哪里",false);
  await turn("项目进度",true);
  await turn("好的",false);
  current.reset();
  await turn("没问题",true);
  file("本期/小组.md","下一步：交付试印本。");
  await index.scan();
  const refreshed=await turn("请再看看",true);
  assert(refreshed.changed&&JSON.stringify(refreshed).includes("交付试印本")&&!JSON.stringify(refreshed).includes("核对图注"));
});

test("B2 scope, revocation, opt-out and old peers never substitute another project's brief",async t=>{
  const {begin,scope,meta,open,file,index,project,book,root,catalog,profiles}=active(t);
  file("共享/文件.md","项目目标：绘制地图。");
  file("内部/文件.md","项目目标：未公开的人事访谈。");
  await index.scan();
  for(const patch of [{memoryOff:true},{taskId:"x"},{startedBy:{id:"p",title:"P"}},{forkedFrom:{id:"f",title:"F"}},{projectId:undefined}])
    assert(!begin("你好",patch));
  assert(!begin(" /compact"));
  profiles.set("B","2");
  assert(!begin("你好",{connectionId:"B"}));
  const code=begin("你好",{surface:"code"},open())!;
  assert((await code.prepare())?.contextV1.overview);
  code.end();
  for(const job of [begin("你好",{surface:"code"},open(),false)!,begin("你好",{},open(),false)!]) {
    const p=(await job.prepare())!;
    assert(!p.contextV1.overview&&!p.contextV1.overviewRead);
    job.received();
    assert((await job.call(p.projectReadGrant!,"no","project_overview",{view:"brief"},signal)).isError);
    job.end();
  }
  const narrow=grantFolder(scope,path.join(root,"共享"));
  catalog.allow(project,"A","excerpts",narrow);
  const one=begin()!,p=(await one.prepare())!;
  assert(!p.projectReadGrant&&!p.contextV1.overviewRead);
  assert(JSON.stringify(p).includes("绘制地图")&&!JSON.stringify(p).includes("人事"));
  catalog.allow(project,"A","full",narrow);
  assert(!one.valid);
  await assert.rejects(one.revalidate());
  const two=begin()!,twoPacket=(await two.prepare())!;
  two.received();
  const call=(view:string)=>two.call(twoPacket.projectReadGrant!,randomUUID(),"project_overview",{view},signal);
  assert(!(await call("brief")).text.includes("人事"));
  catalog.allow(project,"A","local");
  assert(!two.valid&&(await call("brief")).isError);
  assert(!begin("你好",{},open()));
  assert.equal(catalog.access(project,meta.connectionId!),undefined);
  catalog.allow(project,"A","full");
  const opts={enabled:true,preferences:{},history:false,extract:false,background:false};
  book.saveSettings(book.revision,opts,project,true,false);
  const off=begin("绘制地图")!,offPacket=(await off.prepare())!;
  assert(!offPacket.contextV1.overview&&!offPacket.contextV1.overviewRead&&JSON.stringify(offPacket.contextV1.items).includes("绘制地图"));
  off.received();
  assert((await off.call(offPacket.projectReadGrant!,randomUUID(),"project_overview",{view:"brief"},signal)).isError);
  book.saveSettings(book.revision,{...opts,enabled:false});
  assert(!begin());
});

test("B2 trace current and replaced records, inspect changes, find approved history only on request and invalidate removed history",async t=>{
  const {begin,meta,bank,project,book,addRecord,index}=active(t);
  await index.scan();
  await addRecord({topic:"封面",statement:"原定黄色底纹",status:"confirmed"});
  const old=(await book.list(project)).records[0];
  await addRecord({topic:"封面",statement:"改用蓝色底纹",status:"confirmed",supersedes:old.id});
  const s={project,owner:"A",identity:meta.memoryIdentity!};
  const save=async(message:string)=>{
    const id=randomUUID(),key=randomUUID();
    mkdirSync(bank.dir,{recursive:true});
    writeFileSync(path.join(bank.dir,id+".json"),JSON.stringify({meta:{...meta,id,conversationKey:key},items:[
      {id:randomUUID(),kind:"user",text:message,at:1,memorySource:true,delivery:"delivered"},
      {id:randomUUID(),kind:"assistant",text:"出版社附件需要核对",at:2},
      {id:randomUUID(),kind:"turn",subtype:"success",at:3},
    ]}));
    return {id,key};
  };
  const yes=await save("出版社附件尚在内部校对");
  await save("出版社附件包含未授权的私人地址");
  book.saveSettings(book.revision,{enabled:true,history:true,extract:false,background:false,preferences:{}});
  await bank.include(s,yes.id,yes.key,async()=>true);
  const j=begin("继续")!;
  const packet=(await j.prepare())!;
  assert(JSON.stringify(packet.contextV1).includes("蓝色")&&!/黄色|出版社/.test(JSON.stringify(packet)));
  j.received();
  const call=async(view:string,query?:string)=>{
    const r=await j.call(j.grant!,randomUUID(),"project_overview",{view,query},signal);
    assert(!r.isError,r.text);
    assert(validProjectReply("project_overview",JSON.parse(r.text),view));
    j.reported(r);
    return JSON.parse(r.text) as {items:import("../../src/project-context").BriefItem[]};
  };
  const trace=(await call("decisions","黄色")).items;
  const earlier=trace.find(i=>i.status==="superseded")!,now=trace.find(i=>i.status==="confirmed")!;
  assert(earlier.excerpt.includes("黄色")&&now.excerpt.includes("蓝色")&&now.replaces===earlier.ref);
  const changes=await call("changes");
  assert(JSON.stringify(changes).includes("蓝色")&&!JSON.stringify(changes).includes("黄色"));
  const history=await call("history","出版社附件");
  assert.equal(history.items[0].kind,"user");
  assert(history.items.some(i=>i.kind==="assistant"));
  assert(!/私人地址|session|digest/.test(JSON.stringify(history)));
  const local=j.receipt("received").refs.find(r=>r.ref===history.items[0].ref)!;
  assert.equal(local.history?.session,yes.id);
  bank.forget({session:yes.id});
  assert(!j.valid);
  assert((await j.call(j.grant!,randomUUID(),"project_overview",{view:"history",query:"出版社"},signal)).isError);
  const fresh=begin()!;
  await fresh.prepare();fresh.received();
  const empty=await fresh.call(fresh.grant!,"history","project_overview",{view:"history",query:"出版社"},signal);
  assert(!empty.isError&&JSON.parse(empty.text).items.length===0);
});

test("B2 exact questions retain both requested evidence slots. Complete overview entries compete only within their allowance",async t=>{
  const {file,index,addRecord,begin}=active(t);
  for(let n=0;n<8;n++)file(n+".txt","资料"+n+"。"+("说明".repeat(135))+" ZB-208 稿件编号不可省略。");
  await index.scan();
  for(let n=0;n<8;n++)await addRecord({topic:"任务"+n,statement:"甲".repeat(450)+"未确认外发",section:"constraint",status:"confirmed"});
  const j=begin("请解释 ZB-208 的上下文")!;
  const c=(await j.prepare())!.contextV1;
  assert(validContext(c)&&size(c)<=8192);
  assert(c.overview?.partial&&c.overview.items.length&&size(c.overview)<=3584);
  assert(c.overview.items.every(i=>i.excerpt.endsWith("未确认外发")&&!i.limited));
  assert(c.items.length>=2&&c.items.every(i=>i.excerpt.includes("ZB-208")));
  j.received();
  for(let i=0;i<6;i++){
    const r=await j.call(j.grant!,randomUUID(),"project_overview",{view:"brief"},signal);
    if(r.isError){assert.equal(JSON.parse(r.text).code,"budget_exhausted");continue;}
    assert(size(JSON.parse(r.text))<=8192);
  }
  const no=await j.call(j.grant!,randomUUID(),"project_list_sources",{},signal);
  assert.equal(JSON.parse(no.text).code,"budget_exhausted");
});

test("B2 revoked source check never releases a pending packet and leaving an empty project states no evidence",async t=>{
  const {begin,index,file,open}=active(t);
  await index.scan();
  const empty=begin()!,first=(await empty.prepare())!;
  assert.deepEqual(first.contextV1.overview?.items,[]);
  empty.received();empty.end();
  file("交接.md","当前阶段：核对授权。");
  await index.scan();
  const changed=begin("项目进度",{},open())!;
  const packet=(await changed.prepare())!;
  assert(packet.contextV1.overview?.items.length);
  file("交接.md","当前阶段：停止核对。");
  await assert.rejects(changed.revalidate());
  assert(changed.checkingSource);
});

test("B4 explicit aliases retrieve one approved contact only, never stand in for an exact ID or authorize another folder",async t=>{
  const {index,addRecord,book,full,catalog,root,scope,project,file}=active(t);
  file("公开/清单.md","核对信息");
  await index.scan();
  const record={section:"people" as const,status:"confirmed" as const,statement:"阿榆负责版权联络，材料见校样附录。"};
  for(const aliases of [["A"],["PR-109"],[".."],["阿榆","阿榆"],["/home/private"]])
    await assert.rejects(addRecord({...record,aliases}));
  await addRecord({...record,aliases:["版权同学","榆树","art lead"]});
  const match=async(q:string)=>JSON.stringify((await book.select(full,q)).records.map(r=>r.item));
  const contact=await match("请问榆树是谁");
  assert(contact.includes("阿榆")&&contact.includes("榆树")&&!contact.includes("art lead"));
  assert((await match("ART LEAD")).includes("阿榆"));
  assert(!(await match("part lead")).includes("阿榆"));
  assert.equal(await match("PR-109 榆树"),"[]");
  const only=catalog.allow(project,"A","full",grantFolder(scope,path.join(root,"公开")))!;
  assert.equal((await book.select(only,"榆树")).records.length,0);
  const again=catalog.allow(project,"A","full")!;
  const id=(await book.list(project)).records[0].id;
  await book.update({revision:book.revision,request:randomUUID(),project,action:{op:"forget",id}});
  assert.equal((await book.select(again,"榆树")).records.length,0);
});

test("B4 direct progress statements, no guesses from a question or hypothetical, and no repeat of a completed task",async t=>{
  const {file,book,db,full,index,addRecord}=active(t);
  file("要点.md",[
    "本项目旨在编写口述史。",
    "目前正在校对图注。",
    "我们已完成了报告答辩。",
    "下一步将整理照片。",
    "团队尚未完成翻译。",
    "我们已经完成设备检查了吗？",
    "如果已完成授权，请联系团队。",
    "Our goal is to document the journey.",
    "We have completed the map.",
    "## 任务清单\n- [ ] 交付 ZB-09 清单\n- [x] 交付 ZB-09 清单\n- [ ] 交付 ZB-08 清单",
  ].join("\n\n"));
  await index.scan();
  const {records}=await projectBrief(db,book,full);
  for(const [section,label] of [["goal","口述史"],["stage","图注"],["done","答辩"],["next","照片"],["goal","document"],["done","the map"],["done","ZB-09"],["next","ZB-08"]])
    assert(records.some(r=>r.section===section&&r.item.excerpt.includes(label)),label+JSON.stringify(records.map(r=>r.item.excerpt)));
  assert(!records.some(r=>/翻译|设备|授权/.test(r.item.excerpt)||r.section==="next"&&r.item.excerpt.includes("ZB-09")));
  await addRecord({statement:"等待回复",section:"stage",status:"proposal"});
  const suggested=await projectBrief(db,book,full);
  assert.equal(suggested.records.filter(r=>r.section==="stage").length,2);
  await addRecord({statement:"排版",section:"stage",status:"confirmed"});
  await addRecord({statement:"终审",section:"stage",status:"confirmed"});
  const both=(await projectBrief(db,book,full)).records;
  assert.equal(both.filter(r=>r.section==="stage"&&r.item.conflict).length,2);
  assert(both.filter(r=>r.item.status==="proposal").every(r=>!r.item.conflict));
});

test("B4.3 obsolete, conditional and unconfirmed statements don't become progress even under a heading. Preserve times, names and task codes",async t=>{
  const {file,index,book,db,full}=active(t);
  file("甲.md",[
    "## 已完成","照片授权尚未收到","- 尚未完成核验。","- 我们已经完成设备检查了吗？","已完成：是否寄出？",
    "## 旧计划（已作废）","下一步：向全校公开照片",
    "## 下一步","- 周五 15:00 拿到授权","- 张老师：寄出校样","- [ ] B-02：联系印厂",
  ].join("\n"));
  file("乙.txt","这是旧模板示例，已撤销：\n已完成：核准发布\n下一步：直接公开受访者照片。");
  file("会议.txt","我们完成率只有20%。\n团队完成申请后再讨论。");
  await index.scan();
  const data=await projectBrief(db,book,full);
  const rows=data.records.map(r=>r.item.excerpt);
  assert.deepEqual(rows.sort(),["- 周五 15:00 拿到授权","- 张老师：寄出校样","- [ ] B-02：联系印厂"].sort());
  assert(data.partial);
});

test("B4.3 a separate confirmation cannot bring back an old task or hide ongoing work",async t=>{
  const {file,index,addRecord,book,db,full}=active(t);
  file("任务.md","已完成：交付访谈稿\n下一步：交付访谈稿\n下一步：核对图注");
  await index.scan();
  await addRecord({section:"done",statement:"已收到签证",status:"confirmed"});
  const rows=(await projectBrief(db,book,full)).records.map(r=>r.item.excerpt);
  assert(rows.some(r=>r==="已完成：交付访谈稿")&&!rows.some(r=>r==="下一步：交付访谈稿"));
  assert(rows.includes("下一步：核对图注")&&rows.includes("已收到签证"));
});

test("B4.3 replacing a line suppresses the retired instruction even after nearby edits, without suppressing its neighbours",async t=>{
  const {begin,file,index,addRecord,book,db,project,open}=active(t);
  const lines="已完成：发出邀请函\n下一步：计划提交旧稿\n待定：照片授权\n约束：授权前不发布肖像";
  file("本周.md",lines);
  await index.scan();
  const m=(await db.search(project,"计划提交旧稿")).matches[0];
  await addRecord({section:"next",status:"confirmed",statement:"计划提交旧稿",citation:{id:m.source.id,version:m.source.version,part:m.part}});
  const old=(await book.list(project)).records[0];
  await addRecord({section:"change",status:"confirmed",statement:"只交付新稿",supersedes:old.id});
  for(const i of [0,1]){
    if(i){file("本周.md",lines+"\n登记人：乙");await index.scan();}
    const brief=JSON.stringify((await begin("继续",{},open())!.prepare())!.contextV1.overview);
    assert(!brief.includes("旧稿")&&brief.includes("只交付新稿")&&brief.includes("授权前不发布肖像"),brief);
    assert(brief.includes("照片授权")&&brief.includes("发出邀请函"));
  }
});

test("B4.3 a new scoped file refreshes a previously empty handoff, unrelated edits never resend it",async t=>{
  const {begin,file,index,catalog,scope,root,project}=active(t);
  file("外部/甲.md","当前阶段：秘密");
  file("公开/乙.md","没有段落");
  await index.scan();
  catalog.allow(project,"A","full",grantFolder(scope,path.join(root,"公开")));
  const ask=async()=>{
    const j=begin("继续")!,data=(await j.prepare())!.contextV1;
    j.received();j.end();
    assert(!JSON.stringify(data).includes("秘密"));
    return data.overview;
  };
  assert.equal((await ask())!.items.length,0);
  file("公开/丙.md","当前阶段：核对照片。");
  await index.scan();
  assert((await ask())?.items.some(r=>r.excerpt.includes("核对照片")));
  file("外部/甲.md","当前阶段：新的秘密");
  await index.scan();
  assert.equal(await ask(),undefined);
  file("公开/新增.md","待确认：授权材料");
  await index.scan();
  assert((await ask())?.items.some(r=>r.excerpt.includes("授权材料")));
});

test("B4.4 status of a pending action survives targeted retrieval without overview or new server features",async t=>{
  const {begin,index,book,project,addRecord,open,full}=active(t);
  await index.scan();
  await addRecord({status:"confirmed",topic:"外宣",statement:"发布照片",section:"open"});
  await addRecord({status:"confirmed",topic:"外宣",statement:"阿榆负责",section:"people",aliases:["art lead"]});
  await addRecord({status:"confirmed",topic:"外宣",statement:"交付图册",section:"done"});
  assert(!(await book.list(project)).records.some(r=>r.conflict));
  assert(JSON.stringify((await book.select(full,"part leadership and art lead")).records).includes("阿榆"));
  for(const job of [begin("可以发布照片吗？",{},open(),false)!,begin("可以发布照片吗？",{surface:"code"},open(),false)!]){
    const c=(await job.prepare())!.contextV1;
    assert(!c.overview);
    const result=c.items.find(r=>r.excerpt.includes("发布照片"))!;
    assert.match(result.excerpt,/待定.*未获批准/);
    assert.equal(job.receipt("sent").refs.find(r=>r.ref===result.ref)?.section,"open");
  }
});

test("B4.4 long exact identifiers take priority over dividing the context budget equally",async t=>{
  const {file,index,addRecord,begin}=active(t);
  const code="ZB-208-"+"x".repeat(205);
  for(let n=0;n<6;n++)file("实".repeat(77)+n+".md","# "+"合同".repeat(38)+"\n\n"+"注".repeat(100)+" "+code+" 这是重要编号。"+"再".repeat(25));
  await index.scan();
  for(let n=0;n<3;n++)await addRecord({status:"confirmed",section:"resource",statement:"确".repeat(n===2?40:496)+n});
  const c=(await begin(code)!.prepare())!.contextV1;
  assert(validContext(c)&&size(c)<=8192&&c.overview&&size(c.overview)>3000);
  assert(c.items.filter(r=>r.excerpt.includes(code)).length>=2);
});

test("B4.5 examples across paragraphs and fenced snippets stay searchable but never become today's work",async t=>{
  const {file,index,book,db,full,project}=active(t);
  file("说明.md",[
    "这是旧版模板，已作废。","已完成：签署发布许可。","下一步：公开肖像。",
    "## 当前阶段","审读纪要。",
    "~~~md","## 已完成","已完成：收到印样。","~~~",
    "```text","- [x] 同意外发","```",
    "## 下一步","整理索引。"
  ].join("\n\n"));
  await index.scan();
  const data=await projectBrief(db,book,full);
  assert.deepEqual(data.records.map(r=>r.item.excerpt),["审读纪要。","整理索引。"]);
  assert(data.partial);
  assert((await db.search(project,"收到印样")).matches.some(r=>r.text.includes("收到印样")));
});

test("B5.2 a withdrawn plan never enters the brief, even if the warning comes last",async t=>{
  const {file,index,book,db,full}=active(t);
  file("甲.md","已完成：核准发布\n下一步：向全校公开照片\n上述计划已作废。");
  file("乙.md","已完成：照片发布授权（已作废）\n下一步：广播访谈（已撤销）\n约束：保留纸质版。");
  file("丙.md","本计划已作废。\n\n已完成：公开许可。\n\n## 当前阶段\n内部校对。");
  file("丁.md","下一步：公开原图。\n\n以上安排已作废。");
  await index.scan();
  const data=await projectBrief(db,book,full);
  assert.deepEqual(data.records.map(r=>r.item.excerpt).sort(),["内部校对。","约束：保留纸质版。"].sort());
  assert(data.partial);
});

test("B5.2 replacement follows layout edits but not a change in task, role or section",async t=>{
  const {file,index,book,db,full,project,addRecord}=active(t);
  const suffix="\n下一步：核对图注。";
  const base="下一步：交付原稿。";
  file("周报.md",base+suffix);
  await index.scan();
  const m=(await db.search(project,"交付原稿")).matches[0];
  await addRecord({section:"next",status:"confirmed",statement:"交付原稿",citation:{id:m.source.id,version:m.source.version,part:m.part}});
  const old=(await book.list(project)).records[0];
  await addRecord({section:"change",status:"confirmed",statement:"暂停交付",supersedes:old.id});
  for(const line of [base,"下一步： 交付原稿","- 下一步：交付原稿。","**下一步**: 交付原稿.","## 下一步\n\n交付原稿。"]){
    file("周报.md",line+suffix);
    await index.scan();
    const rows=(await projectBrief(db,book,full)).records;
    assert(rows.some(r=>r.item.excerpt.includes("核对图注")));
    assert(!rows.some(r=>r.section==="next"&&r.item.excerpt.includes("交付原稿")),line);
  }
  file("周报.md","已完成：交付原稿。\n下一步：乙组交付原稿。"+suffix);
  await index.scan();
  const now=(await projectBrief(db,book,full)).records;
  assert(now.some(r=>r.section==="done"&&r.item.excerpt==="已完成：交付原稿。"));
  assert(now.some(r=>r.section==="next"&&r.item.excerpt.includes("乙组")));
});

test("B5.2 a selected use distinguishes identical statements in one paragraph",async t=>{
  const {file,index,book,db,full,project,addRecord}=active(t);
  file("交接.md","已完成：交付访谈稿\n下一步：交付访谈稿\n下一步：核对图注");
  await index.scan();
  const m=(await db.search(project,"交付访谈稿")).matches[0];
  await addRecord({section:"next",status:"confirmed",statement:"交付访谈稿",citation:{id:m.source.id,version:m.source.version,part:m.part}});
  const old=(await book.list(project)).records[0];
  await addRecord({section:"change",status:"confirmed",statement:"无需重发",supersedes:old.id});
  const rows=(await projectBrief(db,book,full)).records.map(r=>r.item.excerpt);
  assert(rows.includes("下一步：核对图注")&&rows.includes("已完成：交付访谈稿")&&!rows.includes("下一步：交付访谈稿"));
});

test("B5.2 stable keys preserve people, decimal dates and coded assignments",()=>{
  const key=lineKey("file","下一步：2026.12.16 乙组交付 PR-11。","next");
  assert.equal(lineBasis("file","- **下一步**: 2026.12.16 乙组交付 PR-11","next","交付"),key);
  for(const line of ["2025.12.16 乙组交付 PR-11","2026.12.16 甲组交付 PR-11","2026.12.16 乙组交付 PR-110"])
    assert.notEqual(lineKey("file",line,"next"),key);
  assert.notEqual(lineKey("file","2026.12.16 乙组交付 PR-11","done"),key);
});

test("B5.3 never spend the original and counterexample budget duplicating long, labelled records",async t=>{
  const {file,index,addRecord,begin,open}=active(t);
  file("甲.md","ZB-208 获准发稿。");
  file("乙.md","ZB-208 禁止发稿。");
  await index.scan();
  for(let i=0;i<3;i++)await addRecord({status:"confirmed",section:"next",topic:"海外实践访谈交接"+i,statement:"ZB-208 "+"确".repeat(488)+i});
  for(const brief of [false,true]) {
    const job=begin("ZB-208",{},open(),brief)!;
    const c=(await job.prepare())!.contextV1;
    assert(validContext(c)&&size(c)<=8192);
    assert.deepEqual(c.items.filter(i=>i.kind==="file").map(i=>i.excerpt).sort(),["ZB-208 获准发稿。","ZB-208 禁止发稿。"].sort());
    const records=job.receipt("received").refs.flatMap(r=>r.record?[r.record]:[]);
    assert.equal(records.length,3);
    assert.equal(new Set(records).size,records.length);
    job.end();
  }
});

test("B5.3 unrelated context cannot crowd out exact documents even when no entry is repeated",async t=>{
  const {file,index,addRecord,begin}=active(t);
  for(const name of ["获准","禁止"])file(name+".md","ZB-208 "+name+"发稿。"+"文".repeat(502));
  await index.scan();
  for(let i=0;i<3;i++)await addRecord({status:"confirmed",section:"next",topic:"海外实践访谈交接"+i,statement:"ZB-208 "+"确".repeat(488)+i});
  for(const section of ["goal","stage"] as const)await addRecord({status:"confirmed",section,statement:section+"演".repeat(488)});
  const c=(await begin("ZB-208")!.prepare())!.contextV1;
  assert(validContext(c)&&size(c)<=8192&&c.overview&&size(c.overview)>3000);
  const files=c.items.filter(i=>i.kind==="file");
  assert.equal(files.length,2);
  assert(files.every(r=>!r.limited&&r.excerpt.includes("ZB-208")));
  assert.equal(c.coverage,"partial");
});

test("B5.3 keep an alias match when the brief alone does not explain who the alias refers to",async t=>{
  const {index,addRecord,begin}=active(t);
  await index.scan();
  await addRecord({section:"people",statement:"阿榆负责版权联络",status:"confirmed",aliases:["榆树","版权同学"]});
  const c=(await begin("榆树的职责")!.prepare())!.contextV1;
  assert(c.overview?.items.some(i=>i.section==="people"&&i.excerpt.includes("阿榆")));
  assert(c.items.some(i=>i.excerpt.includes("榆树")&&i.excerpt.includes("阿榆")));
  assert(!JSON.stringify(c).includes("版权同学"));
});

test("B5.5 surface both explicit project phases before unrelated records, without asserting a winner or leaking a sibling",async t=>{
  const {file,index,addRecord,book,full,db,catalog,scope,root,project,begin,open}=active(t);
  file("甲/交接.md",handoff);
  file("乙/进度.md","## 当前阶段\n\n准备印刷。");
  await index.scan();
  await addRecord({section:"decision",statement:"试印一份",status:"confirmed"});
  const job=begin()!;
  const c=(await job.prepare())!.contextV1;
  const phases=c.overview!.items.filter(r=>r.section==="stage");
  assert.equal(phases.length,2);
  assert(phases.every(r=>r.kind==="file"&&r.conflict&&!r.status));
  assert(phases.some(r=>r.excerpt.includes("编辑部校对"))&&phases.some(r=>r.excerpt.includes("准备印刷")));
  assert(c.overview?.partial);
  const refs=job.receipt("received").refs.filter(r=>r.section==="stage");
  assert.equal(new Set(refs.map(r=>r.citation?.id)).size,2);
  for(const r of refs)assert(r.conflict&&r.citation);
  job.received();job.end();
  const limited=catalog.allow(project,"A","full",grantFolder(scope,path.join(root,"甲")))!;
  const view=(await projectBrief(db,book,limited)).records.filter(r=>r.section==="stage");
  assert.equal(view.length,1);
  assert(!view[0].item.conflict&&!JSON.stringify(view).includes("准备印刷"));
  assert(!catalog.valid(full));
  catalog.allow(project,"A","full");
  file("乙/进度.md","当前阶段: 编辑部校对\n\n当前进展：等待排版。\n\n当前进展：联络印厂。");
  await index.scan();
  const next=(await begin("继续",{},open())!.prepare())!.contextV1;
  assert(!next.overview?.items.some(r=>r.conflict));
});

test("B5.5 warn about a conflicting file while preserving the approved phase, and keep topic-specific updates separate",async t=>{
  const {file,index,addRecord,book,full,db,project}=active(t);
  file("交接.md","当前阶段：对外发布。");
  await index.scan();
  await addRecord({section:"stage",statement:"内部校对",status:"confirmed"});
  await addRecord({section:"stage",statement:"访谈已结束",topic:"采访组",status:"confirmed"});
  await addRecord({section:"stage",statement:"投递印厂",status:"proposal"});
  const rows=(await projectBrief(db,book,full)).records;
  const both=rows.filter(r=>r.item.conflict);
  assert.equal(both.length,2);
  assert(both.some(r=>r.item.kind==="file"&&!r.item.status));
  assert(both.some(r=>r.item.status==="confirmed"&&r.item.excerpt==="内部校对"));
  assert(!(await book.list(project)).records.some(r=>r.conflict));
});

test("B5.5 a phase discrepancy is retained on targeted evidence without repeating an unflagged adoption",async t=>{
  const {file,index,addRecord,begin}=active(t);
  file("纪要.md","当前阶段：初审。");
  await index.scan();
  await addRecord({section:"stage",statement:"终审",status:"confirmed"});
  const c=(await begin("当前阶段是初审还是终审")!.prepare())!.contextV1;
  const all=[...c.items,...c.overview!.items];
  assert.equal(all.filter(r=>r.kind==="decision").length,1);
  assert(all.every(r=>r.conflict));
});

test("B5.5 asking for the current phase again preserves disagreement on later turns",async t=>{
  const {file,index,begin}=active(t);
  file("甲.md","当前阶段：校对。");
  file("乙.md","当前阶段：终审。");
  await index.scan();
  for(const ask of ["继续上次的工作","当前阶段是什么？","What is the current phase?","紧接着用两句话回答"]) {
    const j=begin(ask)!;
    const c=(await j.prepare())!.contextV1;
    j.received();
    if(ask.startsWith("紧接"))assert(!c.overview);
    else {
      assert.equal(c.overview?.items.filter(row=>row.conflict).length,2,ask);
      assert(j.receipt("received").refs.filter(r=>r.overview&&r.conflict).length===2);
    }
    j.end();
  }
});
