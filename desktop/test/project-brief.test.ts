import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import path from "node:path";
import {projectBrief} from "../src/main/custom/memory/brief";
import {grantFolder} from "../src/main/custom/memory/paths";
import {Knowledge} from "../src/main/custom/memory/knowledge";
import {briefLab,handoff,materials,prompts} from "./fixtures/project-brief";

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
