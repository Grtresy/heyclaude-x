import test,{ type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync,statSync,writeFileSync } from "node:fs";
import path from "node:path";
import { turnLab } from "./fixtures/turn-lab";
import { Knowledge } from "../src/main/custom/memory/knowledge";
import type { DecisionInput,DecisionOperation,DecisionRequest,MemorySettings } from "../src/shared/knowledge";
import { grantFolder,sha } from "../src/main/custom/memory/paths";

function lab(t:TestContext) {
  const turn=turnLab(t);
  const db={...turn.db,catalog:turn.catalog},id=turn.scope.id;
  const book=new Knowledge(db);
  const make=(action:DecisionOperation,project=id):DecisionRequest=>({request:randomUUID(),revision:book.revision,project,action});
  const add=(data:DecisionInput,project=id)=>book.update(make({op:"add",data},project));
  const list=async()=>(await book.list(id)).records;
  const storage=path.join(turn.catalog.home,"knowledge.json");
  return {...turn,id,book,make,record:add,list,db,storage};
}
const confirmed:DecisionInput={statement:"第三站当天返回乙城过夜",topic:"第三站住宿",status:"confirmed",asOf:"2026-12-03"};
const options=({enabled,history,preferences,background,extract}:MemorySettings)=>({enabled,history,preferences,background,extract});
test("shared decisions, private backing files, revalidated supporting passage, optional scope and changing the original",async t=>{
  const {book,file,full,index,list,record,db,storage,catalog,id,root,begin}=lab(t);
  file("议程/纪要.md","第三站为丙城，当日返回乙城过夜。\n\n不在登记正文里");
  file("其他/建议.txt","是否换到丙城？");
  await index.scan();
  const f=index.lookup("乙城").matches[0].source;
  const citation={id:f.id,version:f.version,part:0};
  await record({...confirmed,citation});
  await record({statement:"提议改为丙城",status:"proposal",topic:confirmed.topic});
  await record({statement:"第三站审批请去协作台账核对",asOf:"2026-12-04",kind:"external",status:"proposal"});
  assert.equal((await list()).length,3);
  assert.equal(statSync(storage).mode&0o777,0o600);
  assert(!readFileSync(storage,"utf8").includes("不在登记正文里"));
  const q="第三站晚上住哪";
  const q1=await new Knowledge(db).select(full,q);
  assert.equal(q1.records.length,3);
  assert.equal(q1.records[0].item.status,"confirmed");
  const a=catalog.allow(id,"B","excerpts",grantFolder(db.catalog.get(id),path.join(root,"议程")))!;
  const b=await book.select(a,q);
  assert.equal(b.records.length,1);
  const received=await begin({owner:"B",authorized:a}).prepare(q,b);
  assert(received.items.some(i=>i.kind==="decision"&&i.locator==="第 1 行"&&i.status==="confirmed"));
  assert(!JSON.stringify(received).includes("改为丙城"));
  file("议程/纪要.md","已撤回");
  assert((await list()).find(r=>r.support)?.stale);
  const after=await book.select(full,q);
  assert(after.changed);
  assert(!after.records.some(r=>r.item.status==="confirmed"));
  await assert.rejects(record({...confirmed,citation}));
  const turn=begin();
  await assert.rejects(turn.prepare(q,q1));
  assert.equal(turn.refs.size,0);
});

test("idempotent adoption, simultaneous explicit replacements, cross-project rejection and no resurrection",async t=>{
  const {book,id,add,record,list,make,b,db}=lab(t);
  const p=add(b);
  const req=make({op:"add",data:{...confirmed,status:"proposal"}});
  await Promise.all([book.update(req),book.update(req)]);
  assert.equal((await list()).length,1);
  const old=(await list())[0];
  const approve=make({op:"confirm",id:old.id});
  await book.update(approve);
  await book.update(approve);
  await record({...confirmed,statement:"同城住宿"});
  assert((await list()).every(r=>r.conflict));
  await assert.rejects(record({...confirmed,supersedes:old.id},p.id));
  const replacing=(statement:string)=>record({...confirmed,statement,supersedes:old.id});
  const both=await Promise.allSettled([replacing("改为住丙城"),replacing("改为住丁城")]);
  assert.equal(both.filter(r=>r.status==="fulfilled").length,1);
  const current=(await list()).find(r=>r.supersedes)!;
  assert.equal(current.supersedes,old.id);
  assert.equal((await list()).find(r=>r.id===old.id)?.status,"superseded");
  await assert.rejects(replacing("又一个版本"));
  await book.update(make({op:"forget",id:current.id}));
  const next=await new Knowledge(db).list(id);
  assert.equal(next.records.find(r=>r.id===old.id)?.status,"superseded");
  assert.equal((await book.list(p.id)).records.length,0);
});

test("forgetting scrubs the backup, suppresses new suggestions, invalidates a live snapshot and refuses stale restore",async t=>{
  const {book,db,id,record,storage,list,begin,full,make,index}=lab(t);
  await index.scan();
  await record(confirmed);
  const revision=book.revision;
  const old=readFileSync(storage);
  const turn=begin();
  await turn.prepare("第三站",{...await book.select(full,"第三站"),verify:()=>book.valid(revision)});
  assert(turn.valid);
  await book.update(make({op:"forget",id:(await list())[0].id}));
  assert(!turn.valid);
  assert(new Knowledge(db).suppressed(id,sha(confirmed.statement)));
  for(const file of [storage,storage+".previous"])assert(!readFileSync(file,"utf8").includes(confirmed.statement));
  writeFileSync(storage,old);
  assert.throws(()=>new Knowledge(db),/停用/);
});

test("global and per-project preferences, explicit disable, bad content and failure to write",async t=>{
  const {record,db,id,book,list,full}=lab(t);
  await record(confirmed);
  const defaults=options(book.settings(id));
  const opts={...defaults,preferences:{language:"zh-CN",detail:"brief"} as const};
  book.saveSettings(book.revision,opts);
  assert.deepEqual(book.preferences(id),opts.preferences);
  book.saveSettings(book.revision,opts,id,false);
  assert(!book.preferences(id));
  assert.deepEqual(book.preferences(),opts.preferences);
  assert.throws(()=>book.saveSettings(book.revision,{...opts,preferences:{...opts.preferences,content:"私事"}} as any));
  await assert.rejects(record({...confirmed,statement:"密码 = 不可发送"}));
  await assert.rejects(record({...confirmed,asOf:"2026-02-30"}));
  await assert.rejects(record({...confirmed,kind:"external"}));
  book.saveSettings(book.revision,{...opts,enabled:false});
  assert(!book.preferences());
  assert.equal((await book.select(full,"第三站")).records.length,0);
  const broken=new Knowledge(db,undefined,()=>{throw new Error("full disk");});
  await assert.rejects(broken.update({project:id,revision:broken.revision,request:randomUUID(),action:{op:"forget",id:(await list())[0].id}}));
  assert.throws(()=>broken.preferences(id));
  assert.throws(()=>new Knowledge(db));
});

test("topic expansion never adds other ticket numbers or labels them conflicting",async t=>{
  const {book,index,begin,full,record,list}=lab(t);
  await index.scan();
  for(const statement of ["H-010 已完成","H-011 已完成","H-012 已完成","H-01 仍待审核"])
    await record({statement,topic:"进度",status:"confirmed"});
  assert(!(await list()).some(d=>d.conflict));
  const q="H-01 现在完成了吗？";
  const context=await begin().prepare(q,await book.select(full,q));
  assert.equal(context.items.length,1);
  assert.match(context.items[0].excerpt,/仍待审核/);
});

test("a bulk restore of the knowledge directory cannot silently undo a deletion",async t=>{
  const {record,book,db,storage,list,make}=lab(t);
  await record(confirmed);
  const files=[storage,storage+".previous",storage+".head"];
  const old=files.map(f=>readFileSync(f));
  await book.update(make({op:"forget",id:(await list())[0].id}));
  files.forEach((file,i)=>writeFileSync(file,old[i]));
  assert.throws(()=>new Knowledge(db),/停用/);
});
test("an old topic with many unrelated proposals still retains the actual hit",async t=>{
  const {record,book,full}=lab(t);
  for(let i=0;i<12;i++)await record({topic:"工作安排",status:"proposal",statement:"申请课桌 "+i});
  await record({topic:"工作安排",status:"confirmed",statement:"采购灯具"});
  const result=await book.select(full,"采购灯具");
  assert(result.records[0].item.excerpt.includes("采购灯具"));
});

test("a why question follows an explicit replacement across topics in both directions",async t=>{
  const {record,list,book,full}=lab(t);
  await record({statement:"在蓝城住一晚",status:"confirmed"});
  const old=(await list())[0];
  await record({statement:"午后转去翠湖",status:"confirmed",supersedes:old.id});
  for(const q of ["之前为什么转去翠湖","当时为何在蓝城"]) {
    const result=await book.select(full,q);
    assert.deepEqual(result.records.map(r=>r.item.status).sort(),["confirmed","superseded"]);
  }
  assert(!(await book.select(full,"在蓝城住一晚")).records.some(r=>r.item.status==="superseded"));
});

test("an old name locates the current decision across a chain, never bridging an absent link or a similar key",async t=>{
  const {record,list,book,full,make,index}=lab(t);
  await index.scan();
  let supersedes:string|undefined;
  for(const statement of ["榆树里","白杨酒店","西山宾馆"]){
    await record({statement,status:"confirmed",supersedes});
    supersedes=(await list())[0].id;
  }
  const [latest,mid]=await list();
  const q="榆树里还算数吗？";
  const now=await book.select(full,q);
  assert.deepEqual(now.records.map(r=>r.item.excerpt),["西山宾馆"]);
  assert(!now.partial);
  for(const old of ["榆树里经过变更后现在去哪？","之前为什么选西山宾馆？","白杨酒店原来怎么定的？"]){
    const result=await book.select(full,old);
    assert.deepEqual(result.records.map(r=>r.item.status).sort(),["confirmed","superseded","superseded"]);
    assert.equal(result.records[0].item.excerpt,"西山宾馆");
  }
  for(const action of [{op:"toggle",id:mid.id,enabled:false},{op:"forget",id:mid.id}] as const) {
    await book.update(make(action));
    const gap=await book.select(full,q);
    assert(gap.partial&&gap.changed);
    assert(!gap.records.length);
    assert.equal((await book.select(full,"西山宾馆")).records[0].local.record,latest.id);
  }
  await record({statement:"H-01 入场",status:"confirmed"});
  await record({statement:"H-010 离场",status:"confirmed",supersedes:(await list())[0].id});
  const old=await book.select(full,"H-01 如何安排？");
  assert(old.partial&&!old.records.length);
});

test("a replacement through an out-of-scope or modified source is never a route to a fact",async t=>{
  const {record,list,book,full,catalog,root,index,file,id,begin}=lab(t);
  const names=["榆树里","白杨酒店","西山宾馆"];
  const paths=names.map((name,i)=>(i===1?"其他/":"议程/")+name+".md");
  paths.forEach((p,i)=>file(p,names[i]));
  await index.scan();
  for(const statement of names) {
    const {id,version}=index.lookup(statement).matches[0].source;
    await record({statement,status:"confirmed",supersedes:(await list())[0]?.id,citation:{id,version:version!,part:0}});
  }
  const q="榆树里还算数吗？";
  const a=catalog.allow(id,"B","full",grantFolder(catalog.get(id),path.join(root,"议程")))!;
  const result=await book.select(a,q);
  assert(result.partial&&!result.records.length);
  const limited=begin({owner:"B",authorized:a});
  const context=await limited.prepare(q,result);
  assert.equal(context.coverage,"partial");
  assert(!/西山|白杨/.test(JSON.stringify(context)));
  const tool=await limited.call(limited.grant,"1","project_search",{query:"榆树里"});
  assert.equal(JSON.parse(tool.text).coverage,"partial");
  const turn=begin();
  const all=await turn.prepare(q,await book.select(full,q));
  assert(all.items.some(i=>i.excerpt==="西山宾馆"&&i.status==="confirmed"));
  assert(!JSON.stringify(all).includes("白杨酒店"));
  file(paths[1],"中间的纪要已经改变");
  await assert.rejects(turn.revalidate());
  const changed=await book.select(full,q);
  assert(changed.changed&&changed.partial&&!changed.records.length);
});

test("verification and delivery limits on decisions are explicit, and conflicts with the current entry take priority",async t=>{
  const {record,list,book,full}=lab(t);
  let supersedes:string|undefined;
  for(const statement of ["花溪","兰溪","水口","南岭"]){
    await record({statement,status:"confirmed",supersedes,topic:statement==="南岭"?"会议":undefined});
    supersedes=(await list())[0].id;
  }
  const first=await book.select(full,"花溪当时是怎么定的");
  assert(first.partial&&first.records.length===3);
  await record({statement:"柏林",status:"confirmed",topic:"会议"});
  const result=await book.select(full,"花溪当时是怎么定的");
  assert.equal(result.records.filter(r=>r.item.conflict).length,2);
  assert(result.records.some(r=>r.item.excerpt==="花溪"));
  for(let i=0;i<10;i++) {
    await record({statement:"站点"+i,status:"confirmed",supersedes});
    supersedes=(await list())[0].id;
  }
  const many=await book.select(full,"花溪");
  assert(many.partial&&!many.records.length);
});

test("repeat adoption across distinct requests is a no-op; supporting records stay distinct without a false conflict",async t=>{
  const {record,list,book,file,index,id,make,full}=lab(t);
  await record(confirmed);
  const revision=book.revision;
  await record({...confirmed,statement:"　"+confirmed.statement+"  "});
  assert.equal(book.revision,revision);
  assert.equal((await list()).length,1);
  file("甲.txt",confirmed.statement);
  file("乙.txt",confirmed.statement);
  await index.scan();
  const matches=index.lookup(confirmed.statement).matches;
  assert.equal(matches.length,2);
  for(const {source} of matches){
    const citation={id:source.id,version:source.version!,part:0};
    await record({...confirmed,citation},id);
    await record({...confirmed,citation},id);
  }
  const copies=await list();
  assert.equal(copies.length,3);
  assert(!copies.some(d=>d.conflict));
  await record({...confirmed,status:"proposal"});
  const proposal=(await list())[0];
  await assert.rejects(book.update(make({op:"confirm",id:proposal.id})),/已有相同/);
  await record({...confirmed,supersedes:copies[0].id});
  assert.equal((await list()).find(r=>r.id===copies[0].id)?.status,"superseded");
  await record({...confirmed,statement:"改在戊城过夜"});
  assert.equal((await list()).filter(d=>d.conflict).length,4);
  const result=await book.select(full,"返回乙城过夜");
  assert(result.records.some(d=>d.item.excerpt.includes("戊城")&&d.item.conflict));
});

test("forgotten intermediate evidence leaves no identity behind and marks reverse history as partial after reopen",async t=>{
  const {book,record,list,db,storage,index,full,make,begin}=lab(t);
  await index.scan();
  for(const statement of ["甲地","乙地已忘","丙地"]){
    await record({status:"confirmed",statement,supersedes:(await list())[0]?.id});
  }
  const [last,mid]=await list();
  assert(!(await book.select(full,"之前为什么改到丙地？")).partial);
  await book.update(make({op:"forget",id:mid.id}));
  for(const name of [storage,storage+".previous"]){
    const text=readFileSync(name,"utf8");
    assert(!text.includes(mid.id)&&!text.includes(mid.statement));
  }
  for(const target of [book,new Knowledge(db)]){
    const now=await target.select(full,"丙地");
    assert(!now.partial&&now.records[0].local.record===last.id);
    for(const question of ["之前为什么改到丙地？","怎么改到丙地的？","改到丙地的原因是什么？",
      "丙地最初是怎么定下来的？","原定丙地吗？","What was the reason for switching to 丙地?"]){
      const earlier=await target.select(full,question);
      assert(earlier.partial,question);
      assert.deepEqual(earlier.records.map(r=>r.item.excerpt),["丙地"]);
    }
  }
  await record({status:"confirmed",statement:"丁城",supersedes:last.id});
  const later=await book.select(full,"丁城原来怎么定的？");
  assert(later.partial);
  assert.equal(later.records.length,2);
  assert(!JSON.stringify(later.records).includes(mid.id));
  const turn=begin();
  const packet=await turn.prepare("丁城原来怎么定的？",later);
  assert.equal(packet.coverage,"partial");
  const search=await turn.call(turn.grant,"1","project_search",{query:"丁城原来怎么定的？"});
  assert.equal(JSON.parse(search.text).coverage,"partial");
  assert(!search.text.includes(mid.statement));
});

test("every topic in a multi-subject question expands verified conflicting claims before trimming",async t=>{
  const {record,book,full,begin,index}=lab(t);
  await index.scan();
  const add=(topic:string,statement:string)=>record({status:"confirmed",topic,statement});
  await add("开幕式场地","海岛国际交流中心");
  await add("过夜安排","红杉营地");
  await add("过夜安排","玉桂宾馆");
  const q="海岛国际交流中心和红杉营地定了吗？";
  const result=await book.select(full,q);
  assert.equal(result.records.length,3);
  assert(!result.partial&&!result.changed);
  assert.deepEqual(result.records.filter(r=>r.item.conflict).map(r=>r.item.excerpt).sort(),
    ["【过夜安排】红杉营地","【过夜安排】玉桂宾馆"].sort());
  const first=begin();
  const initial=await first.prepare(q,result);
  assert.equal(initial.items.filter(i=>i.conflict).length,2);
  first.end();
  await add("开幕式场地","青山剧院");
  const current=await book.select(full,q);
  assert(current.partial);
  assert.equal(current.records.length,3);
  assert(current.records.every(r=>r.item.conflict));
  const next=begin();
  assert.equal((await next.prepare(q,current)).coverage,"partial");
  const extra=await next.call(next.grant,"a","project_search",{query:q});
  assert.equal(JSON.parse(extra.text).coverage,"partial");
  next.end();
});

test("exclude with forget resolves the stored path and survives interruption without deleting first",async t=>{
  const {id,db,index,book,file,make,full,list,record,catalog,open}=lab(t);
  const name="会议/行程.md";
  file(name,"第三站为丙城，当日返回乙城过夜。");
  await index.scan();
  const src=index.lookup("乙城").matches[0].source;
  await record({...confirmed,citation:{id:src.id,version:src.version,part:0}});
  const chosen=(await list())[0];
  const request=make({op:"forget",id:chosen.id,excludeSource:true});
  const other=catalog.allow(id,"B","full")!;
  let release!:()=>void;
  const cleanup=new Promise<void>(r=>{release=r;});
  const pending=book.update(request,async(project,path)=>{
    assert.equal(project,id);
    assert.equal(path,name);
    catalog.configure(project,{enabled:false,exclude:path});
    await cleanup;
    throw Error("worker stopped");
  });
  assert(!catalog.valid(full)&&!catalog.valid(other));
  assert.deepEqual(open().get(id,true).excluded,[name]);
  assert(!open().get(id,true).enabled);
  assert.equal((await new Knowledge(db).list(id)).records[0].id,chosen.id);
  release();
  await assert.rejects(pending,/worker stopped/);
  assert.equal((await list())[0].id,chosen.id);
  // A fresh process can finish the same intent even with the original no longer indexed.
  const next=new Knowledge(db);
  await next.update(request,async(project,exclude)=>{catalog.configure(project,{exclude});});
  assert.equal((await next.list(id)).records.length,0);
  assert(next.suppressed(id,sha(confirmed.statement)));
  catalog.configure(id,{enabled:true});
  const later=catalog.allow(id,"A","full")!;
  await next.update(request,async()=>assert.fail("duplicate cleanup"));
  assert(catalog.valid(later));
});

test("missing source, malformed intent, concurrent edits or a reversed exclusion cannot authorize deletion",async t=>{
  const {id,index,book,file,make,list,record,catalog}=lab(t);
  await record(confirmed);
  await assert.rejects(book.update(make({op:"forget",id:(await list())[0].id,excludeSource:true}),
    async()=>assert.fail("no bound source")));
  file("行程.md","第三站为丙城，当日返回乙城过夜。");
  await index.scan();
  const src=index.lookup("乙城").matches[0].source;
  await record({...confirmed,statement:"新纪要",citation:{id:src.id,version:src.version,part:0}});
  const ref=(await list())[0].id;
  for(const excludeSource of [null,"file",1])await assert.rejects(book.update(
    make({op:"forget",id:ref,excludeSource} as unknown as DecisionOperation),async()=>assert.fail("bad intent")));
  const forget=make({op:"forget",id:ref,excludeSource:true});
  await assert.rejects(book.update(forget));
  await assert.rejects(book.update(forget,async()=>{}));
  await assert.rejects(book.update(forget,async(project,exclude)=>{
    catalog.configure(project,{exclude});
    await record({statement:"另一项记录",status:"proposal"});
  }));
  await assert.rejects(book.update(forget,async()=>assert.fail("stale revision")));
  assert((await list()).some(r=>r.id===ref));
  assert.deepEqual(catalog.get(id).excluded,["行程.md"]);
});

test("topic identifiers fill in missing statement IDs but never override a different number",async t=>{
  const {book,index,full,record,list}=lab(t);
  await index.scan();
  const topic="H-01 进度";
  for(const statement of ["已完成","H-01 仍待审","H-010 正在整理"])await record({topic,statement,status:"confirmed"});
  const rows=await list();
  assert.deepEqual(rows.filter(r=>r.conflict).map(r=>r.statement).sort(),["已完成","H-01 仍待审"].sort());
  const result=await book.select(full,"H-01 进度");
  assert.equal(result.records.length,2);
  assert(result.records.every(r=>r.item.conflict===true&&!r.item.excerpt.includes("H-010")));
});

test("past answers cannot commit stale decisions or changed supporting passages",async t=>{
  for(const change of ["toggle","replace","conflict","forget","rewrite"]){
    const {record,book,file,index,id,list,begin,full,make}=lab(t);
    file("纪要.txt",confirmed.statement);await index.scan();
    const {source}=index.lookup("乙城").matches[0];
    const citation={id:source.id,version:source.version,part:0};
    await record({...confirmed,citation});
    const turn=begin();
    await turn.prepare("乙城",await book.select(full,"乙城"));
    const [row]=[...turn.refs.values()].filter(r=>r.kind==="decision");
    const original=(await list())[0].id;
    const snapshot=await book.list(id);
    assert.equal(row.record,original);
    assert.deepEqual(row.citation,citation);
    assert.deepEqual(snapshot.records.find(d=>d.id===row.record)?.support?.citation,citation);
    const request=make({op:"add",data:{status:"confirmed",statement:"过去的回答",citation:row.citation}});
    assert.equal(request.revision,snapshot.revision);
    if(change==="rewrite"){file("纪要.txt","已修订");await index.scan();}
    else if(change==="toggle")await book.update(make({op:"toggle",enabled:false,id:original}));
    else if(change==="forget")await book.update(make({op:"forget",id:original}));
    else await record({...confirmed,statement:"改住甲城",supersedes:change==="replace"?original:undefined});
    const current=await book.list(id);
    const live=current.records.find(d=>d.id===original);
    assert(!live || !live.enabled || live.stale || live.conflict || live.status==="superseded",change);
    await assert.rejects(book.update(request),change);
    assert(!(await list()).some(d=>d.statement==="过去的回答"));
  }
});
