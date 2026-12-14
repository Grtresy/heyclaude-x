import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { existsSync, renameSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { makeDocx,makePdf,wordParagraph } from "../../test/fixtures/documents";
import { projectLab } from "./fixtures/project-lab";
import { dbFile, clearIndex, ProjectIndex } from "../src/main/custom/memory/project-index";
import { parseDocument } from "../src/main/custom/memory/parse";

test("actual SQLite: mixed formats, CJK short words, exact keys, source paging and isolated projects",async t=>{
  const {scope,catalog,file,add,b}=projectLab(t);
  file("record.md","# 名单\nH-01 负责人是林澈。\n\n接待和午餐。");
  file("long-key.txt","H-010 不同组的行前报告");
  file("notes.docx",makeDocx(wordParagraph("行前例会")+wordParagraph("第三站为丙城，当日返回乙城过夜。")));
  file("brief.pdf",makePdf([["Engineering brief"],["Nightly progress"]]));
  file("notes.pptx","skip");
  file("data.xlsx","skip");
  file(".env","not permitted");
  file("record.md","H-01 由别人负责",b);
  const other=add(b);
  const index=new ProjectIndex(scope,catalog.home);
  const alt=new ProjectIndex(other,catalog.home);
  t.after(()=>{index.close();alt.close();});
  await Promise.all([index.scan(),alt.scan()]);
  assert.equal(index.coverage().complete,4);
  assert.equal(index.coverage().skipped,2);
  assert.equal(index.coverage().ignored,1);
  assert.deepEqual(index.lookup("H-01 行前报告").matches.map(m=>m.source.name),["record.md"]);
  assert.equal(index.lookup("Ｈ－０１０").matches[0].source.name,"long-key.txt");
  assert.equal(index.lookup("H-02").matches.length,0);
  assert.equal(index.lookup("林澈").matches[0].source.name,"record.md");
  assert.equal(index.lookup("林").matches[0].source.name,"record.md");
  assert.equal(index.lookup("过夜").matches[0].locator,"第 2 段");
  const pdf=index.lookup("progress").matches[0];
  assert.equal(pdf.locator,"第 2 页");
  const p=index.read(pdf.source.id,pdf.source.version,0,1);
  assert.equal(p.next,1);
  assert.equal(index.read(pdf.source.id,pdf.source.version,p.next).passages[0].text,"Nightly progress");
  assert.throws(()=>index.read(pdf.source.id,pdf.source.version,-1));
  assert.throws(()=>alt.read(pdf.source.id,pdf.source.version));
  assert(!JSON.stringify(index.lookup("H-01")).includes("别人"));
  assert(!index.lookup(' " OR * OR ""').matches.length);
  await assert.doesNotReject(index.validate([pdf.source]));
  assert.equal(index.list(2,2).sources.length,2);
});

test("missed edits, replacements, moves, deletion, cold scans, revocation and reindex cannot revive an old reference",async t=>{
  const {scope,catalog,file,root}=projectLab(t);
  const original=file("计划.md","蓝色草案");
  let db=new ProjectIndex(scope,catalog.home);
  t.after(()=>db.close());
  await db.scan();
  const old=db.lookup("蓝色").matches[0].source;
  writeFileSync(original,"橙色安排");
  assert(!db.lookup("蓝色").matches.length);
  assert.throws(()=>db.read(old.id,old.version));
  await db.scan();
  const next=db.lookup("橙色").matches[0].source;
  assert.notEqual(next.version,old.version);
  assert.equal(next.id,old.id);
  const moved=path.join(root,"移动.md");
  renameSync(original,moved);
  writeFileSync(original,"橙色安排");
  await assert.rejects(db.validate([next]));
  await db.scan();
  assert.equal(db.lookup("橙色").matches.length,2);
  unlinkSync(moved);
  db.close();
  db=new ProjectIndex(scope,catalog.home);
  assert.throws(()=>db.lookup("橙色"));
  await db.scan();
  await db.scan();
  assert.equal(db.coverage().total,1);
  assert.equal(db.lookup("橙色").matches.length,1);
  db.close();
  const revoked=catalog.configure(scope.id,{exclude:"计划.md"});
  db=new ProjectIndex(revoked,catalog.home);
  await db.scan();
  db.purge();
  await db.scan();
  assert.equal(db.coverage().total,0);
  assert(!db.lookup("橙色").matches.length);
});

test("a slow worker cannot overwrite newer text or commit after purge",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const input=file("file.txt","old-version");
  let release!:()=>void;
  let started!:()=>void;
  let ready=new Promise<void>(r=>started=r);
  const db=new ProjectIndex(scope,catalog.home,async(bytes,kind)=>{
    const content=Buffer.from(bytes).toString();
    if(content.startsWith("old")) {
      started();
      await new Promise<void>(r=>release=r);
    }
    return parseDocument(bytes,kind);
  });
  t.after(()=>db.close());
  const one=db.scan();
  await ready;
  assert.equal(db.coverage().pending,1);
  writeFileSync(input,"new-version");
  await db.scan();
  release();
  await one;
  assert(!db.lookup("old").matches.length);
  assert.equal(db.lookup("new").matches[0].text,"new-version");
  writeFileSync(input,"old-again");
  ready=new Promise<void>(r=>started=r);
  const two=db.scan();
  await ready;
  db.purge();
  release();
  await two;
  assert.equal(db.coverage().total,0);
  assert.throws(()=>db.lookup("old"));
});

test("corruption stops the affected index only. Explicit recovery keeps exclusions and source material",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const visible=file("source.md","保留原文");
  file("excluded.md","不应恢复");
  const next=catalog.configure(scope.id,{exclude:"excluded.md"});
  const name=dbFile(catalog.home,next.id);
  writeFileSync(name,"corrupt");
  assert.throws(()=>new ProjectIndex(next,catalog.home),/损坏/);
  assert.equal(readFileSync(name,"utf8"),"corrupt");
  const old=name+".damaged-"+randomUUID();
  writeFileSync(old,"obsolete copy");
  writeFileSync(old+"-wal","old pages");
  writeFileSync(name+".other","unrelated");
  clearIndex(catalog.home,next.id);
  assert(!existsSync(old) && !existsSync(old+"-wal") && existsSync(name+".other"));
  const db=new ProjectIndex(next,catalog.home);
  t.after(()=>db.close());
  await db.scan();
  assert.equal(db.list().total,1);
  assert.equal(db.lookup("原文").matches.length,1);
  assert.equal(readFileSync(visible,"utf8"),"保留原文");
});

test("no cross-page snippets, intact identifiers, short words, and only real same-paragraph bridges",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("1.pdf",makePdf([["flightconfirmation"],["other"]]));
  file("2.docx",makeDocx(wordParagraph("橙色晚霞")+wordParagraph("无关事项")));
  file("3.md","段".repeat(556)+"H-010 乙组");
  file("4.txt","行".repeat(559)+"火车票");
  file("5.txt","A-H-01 北");
  file("6.txt","H-01 北京出发");
  const db=new ProjectIndex(scope,catalog.home);
  t.after(()=>db.close());
  await db.scan();
  assert.deepEqual(db.lookup("flightconfirmation").matches.map(m=>m.locator),["第 1 页"]);
  assert.deepEqual(db.lookup("晚霞").matches.map(m=>m.locator),["第 1 段"]);
  assert.deepEqual(db.lookup("H-010").matches.map(m=>m.source.name),["3.md"]);
  assert.deepEqual(db.lookup("H-01").matches.map(m=>m.source.name),["6.txt"]);
  assert.deepEqual(db.lookup("A-H-01").matches.map(m=>m.source.name),["5.txt"]);
  assert.equal(db.lookup("北").matches.length,2);
  const [hit]=db.lookup("火车").matches;
  assert.match(hit.text,/火车票/);
  assert.equal(db.read(hit.source.id,hit.source.version).passages.map(p=>p.text).join(""),"行".repeat(559)+"火车票");
});

test("an earlier file changed while checking a later reference invalidates the whole set",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const original=file("1.txt","甲地集合");
  file("2.txt","乙地解散");
  const db=new ProjectIndex(scope,catalog.home);
  t.after(()=>db.close());
  await db.scan();
  const refs=db.list().sources;
  const prior=db["requireSource"].bind(db);
  let changed=false;
  db["requireSource"]=(id:string,v:string)=>{
    if(!changed && id===refs[1].id) {writeFileSync(original,"集合安排有变");changed=true;}
    return prior(id,v);
  };
  await assert.rejects(db.validate(refs));
  assert(changed);
});

test("refresh after parser upgrade discards stale postings and preserves only matching location identities",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("1.md","正常材料");
  const db=new ProjectIndex(scope,catalog.home,async()=>({state:"ready",passages:[{part:0,text:"旧版残留",locator:"第 1 行"}]}));
  await db.scan();
  const old=db.list().sources[0];
  db.close();
  const raw=new DatabaseSync(dbFile(catalog.home,scope.id));
  raw.exec("UPDATE meta SET parser='obsolete'");
  raw.close();
  const fresh=new ProjectIndex(scope,catalog.home);
  t.after(()=>fresh.close());
  await fresh.scan();
  assert.equal(fresh.lookup("旧版残留").matches.length,0);
  assert.equal(fresh.lookup("正常材料").matches[0].source.id,old.id);
});

test("a damaged excerpt, gap or locator invalidates the source before rendering or sending",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("1.md","H-01 待审\n\n第二段");
  const db=new ProjectIndex(scope,catalog.home);
  const raw=new DatabaseSync(dbFile(catalog.home,scope.id));
  t.after(()=>{raw.close();db.close();});
  for(const sql of ["UPDATE parts SET body='H-01 已完成'","UPDATE parts SET locator='第 2 页'","DELETE FROM parts WHERE part=0"]) {
    await db.scan();
    const s=db.list().sources[0];
    assert.equal(db.lookup("H-01").matches[0].text,"H-01 待审");
    raw.exec(sql);
    if(sql.includes("body"))assert.throws(()=>db.lookup("H-01"),/损坏/);
    else assert.throws(()=>db.read(s.id,s.version),/损坏/);
    assert.equal(db.list().coverage.pending,1);
    await assert.rejects(db.validate([s]));
  }
});

test("an ordinary code edit cannot blank the project, scoped ranking and counters ignore a sibling",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("public/a.txt","alpha");
  file("public/b.txt","omega");
  const db=new ProjectIndex(scope,catalog.home,undefined,undefined,async()=>new Float32Array(384).fill(0.25));
  t.after(()=>db.close());
  await db.scan();
  await db.encoded();
  const before=db.lookup("alpha omega",5,"public");
  db.invalidate("helper.ts");
  assert.equal(db.list().total,2);
  for(let i=0;i<6;i++)file("other/"+i+".txt","alpha");
  await db.scan();
  await db.encoded();
  const after=db.lookup("alpha omega",5,"public");
  assert.deepEqual(before.matches,after.matches);
  assert.deepEqual(after.coverage.semantic,{total:2,done:2,state:"ready"});
  db.invalidate("public");
  assert(!db.lookup("alpha omega",5,"public").matches.length);
});

test("no additional unverified tail row and no parent folder as evidence for short queries",async t=>{
  const {file,scope,catalog}=projectLab(t);
  file("甲方/记录.md","计划待审");
  const index=new ProjectIndex(scope,catalog.home);
  t.after(()=>index.close());
  await index.scan();
  assert(!index.lookup("甲方").matches.length);
  const source=index.list().sources[0];
  const raw=new DatabaseSync(dbFile(catalog.home,scope.id));
  raw.prepare("INSERT INTO parts(source,part,locator,body,fingerprint) VALUES (?,1,'第 2 行','计划已通过','bad')").run(source.id);
  raw.close();
  assert.throws(()=>index.read(source.id,source.version),/损坏/);
  assert.equal(index.list().coverage.pending,1);
});

test("adjoining partial spans never synthesize a shorter ticket number",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("车票.txt","a ".repeat(279)+" 火车"+"次".repeat(91)+"H-010 已完成");
  const db=new ProjectIndex(scope,catalog.home);
  t.after(()=>db.close());
  await db.scan();
  const hit=db.lookup("火车").matches[0];
  assert(hit.limited);
  assert(!hit.text.includes("H-01"));
  assert(hit.text.includes("火车"));
});

test("a worker with a lost stop command cannot publish across revocation",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const {indexPermission}=await import("../src/main/custom/memory/catalog");
  const check=indexPermission(catalog.home,scope);
  file("stable.txt","synthetic material");
  const index=new ProjectIndex(scope,catalog.home,async(...args)=>{
    const result=await parseDocument(...args);
    catalog.configure(scope.id,{enabled:false});
    return result;
  },undefined,undefined,check);
  t.after(()=>index.close());
  await assert.rejects(index.scan());
  file("after.txt","cannot be read by this process");
  await assert.rejects(index.scan());
  assert.throws(()=>index.lookup("synthetic"));
  const db=new DatabaseSync(dbFile(catalog.home,scope.id),{readOnly:true});
  try{
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM parts").get()!.n,0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE rel='after.txt'").get()!.n,0);
  } finally {db.close();}
});

test("editing one known document cannot starve another or let a notified parser publish stale bytes",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const note=file("typing.md","original draft");
  let pause="slow",release!:()=>void,start!:()=>void;
  let ready=new Promise<void>(resolve=>start=resolve);
  const db=new ProjectIndex(scope,catalog.home,async(bytes,kind,signal)=>{
    if(Buffer.from(bytes).toString().startsWith(pause)){
      start();
      await new Promise<void>(resolve=>release=resolve);
    }
    return parseDocument(bytes,kind,signal);
  });
  t.after(()=>db.close());
  await db.scan();
  file("stable.txt","slow evidence");
  const scan=db.scan();
  await ready;
  for(let i=0;i<6;i++){
    writeFileSync(note,"editing "+i);
    db.invalidate("typing.md");
  }
  assert(!db.lookup("original").matches.length);
  release();await scan;
  assert.equal(db.lookup("evidence").matches.length,1);
  pause="editing";
  ready=new Promise<void>(resolve=>start=resolve);
  const retry=db.scan();
  await ready;
  db.invalidate("typing.md"); // even a notification without a stamp change withdraws this parse
  release();await retry;
  assert.equal(db.lookup("editing").matches.length,0);
  assert.equal(db.coverage().pending,1);
  pause="nevermind";
  await db.scan();
  assert.equal(db.lookup("editing").matches[0].text,"editing 5");
});

test("revocation inside the SQLite transaction rolls back every already inserted passage",async t=>{
  const {catalog,scope,file}=projectLab(t);
  const {indexPermission}=await import("../src/main/custom/memory/catalog");
  const check=indexPermission(catalog.home,scope);
  const index=new ProjectIndex(scope,catalog.home,undefined,undefined,undefined,check);
  t.after(()=>index.close());
  file("large.md",Array.from({length:260},(_,i)=>"Paragraph "+i+" repeated test text").join("\n\n"));
  let changed=false;
  // Simulate the separate main process recording revocation immediately after the first SQLite insert.
  const run=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,"prepare",function(this:DatabaseSync,sql:string){
    const stmt=run.call(this,sql);
    if(sql.startsWith("INSERT INTO parts ")){
      const insert=stmt.run.bind(stmt);
      stmt.run=((...params:import("node:sqlite").SQLInputValue[])=>{
        const result=insert(...params);
        if(!changed){changed=true;catalog.configure(scope.id,{enabled:false});}
        return result;
      }) as typeof stmt.run;
    }
    return stmt;
  });
  await assert.rejects(index.scan());
  assert(changed);
  const read=new DatabaseSync(dbFile(catalog.home,scope.id),{readOnly:true});
  try {
    for(const table of ["parts","ft"])assert.equal(read.prepare("SELECT count(*) AS n FROM "+table).get()!.n,0);
    assert.equal(read.prepare("SELECT state FROM sources").get()!.state,"pending");
  }finally{read.close();}
});

test("handoff positions survive restarts without cached excerpts. A damaged position invalidates only its own source",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("可读/进度.md","下一步：文稿复核。\n\n~~~md\n\n已完成：不存在。\n\n~~~");
  file("内部/进度.md","当前阶段：审核中。");
  const first=new ProjectIndex(scope,catalog.home);
  await first.scan();
  const match=first.outline("可读").matches[0];
  first.close();
  const db=new ProjectIndex(scope,catalog.home);
  const raw=new DatabaseSync(dbFile(catalog.home,scope.id));
  t.after(()=>{raw.close();db.close();});
  await db.scan();
  assert.equal(db.outline("可读").matches.length,1);
  assert.deepEqual(db.outline("可读").matches[0],match);
  raw.prepare("UPDATE parts SET body=? WHERE source=? AND part=?").run("下一步：不应显示。",match.source.id,match.part);
  assert.throws(()=>db.outline("可读"),/损坏/);
  assert.equal(db.outline("可读").matches.length,0);
  assert.equal(db.outline("内部").matches[0].text,"当前阶段：审核中。");
  await db.scan();
  assert.equal(db.outline("可读").matches[0].text,"下一步：文稿复核。");
});

test("a cold start verifies unselected context and repairs only the corrupted file before handing off",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const name="可读/本周.md";
  file(name,"以下为已作废的模板：\n\n已完成：获准公开照片。\n\n## 当前阶段\n撰写文稿。");
  file("另一个目录/进展.md","已完成：阶段检查。");
  let db=new ProjectIndex(scope,catalog.home);
  await db.scan();
  assert.deepEqual(db.outline("可读").matches.map(r=>r.text),["撰写文稿。"]);
  db.close();
  for(const damage of ["UPDATE parts SET body='普通说明'","DELETE FROM parts","UPDATE parts SET part=233"]) {
    const raw=new DatabaseSync(dbFile(catalog.home,scope.id));
    try {
      const result=raw.prepare(damage+" WHERE source=(SELECT id FROM sources WHERE rel=?) AND part=0").run(name);
      assert.equal(result.changes,1);
    } finally {raw.close();}
    let calls=0;
    db=new ProjectIndex(scope,catalog.home,async(...args)=>{calls++;return parseDocument(...args);});
    try {
      await db.scan();
      assert.deepEqual(db.outline("可读").matches.map(r=>r.text),["撰写文稿。"]);
      assert.equal(db.coverage().complete,2);
      assert.equal(calls,1);
    } finally {db.close();}
  }
});
