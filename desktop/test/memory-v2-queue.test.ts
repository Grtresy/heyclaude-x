import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { MemoryDatabase } from "../src/main/custom/memory/v2/sqlite";
import { MemoryQueue } from "../src/main/custom/memory/v2/queue";
import { partition, spaceKey } from "../src/main/custom/memory/v2/contracts";
import { grantFolder, sha } from "../src/main/custom/memory/paths";
import { writePrivateAtomic } from "../src/main/state-files";
import { memoryLab, startAtUtcNoon } from "./fixtures/memory-v2-lab";
import { projectLab } from "./fixtures/project-lab";
import { pipelineLab, fake, predicted } from "./fixtures/memory-v2-pipeline";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";

const input=[sha("never in jobs")], usage={input:24,output:6,costUSD:0.002};

test("M1 V1 catalog and index remain usable, V2 has no implicit rights; lease survives neither rotation nor restart",async t=>{
  const x=memoryLab(t), {queue,access,catalog,scope}=x;
  x.file("索引.txt","目标是核对仪器。");
  await x.index.scan();
  const contents=readFileSync(path.join(catalog.home,"catalog.json"));
  assert.equal(statSync(x.storage.file).mode&0o077,0);
  const reopened=x.open();
  assert(!reopened.access(scope.id,"A"));
  const auth=reopened.allow(scope.id,"A","full")!;
  assert(!queue.access(auth,()=>reopened.valid(auth)));
  assert.deepEqual(contents,readFileSync(path.join(catalog.home,"catalog.json")));
  assert.equal(x.index.lookup("仪器").matches.length,1);
  const b=catalog.allow(scope.id,"B","full")!;
  assert(!queue.access(b,()=>catalog.valid(b)));
  assert(!queue.settings(spaceKey(partition(b))).policy.read);
  const folder=grantFolder(scope,path.dirname(x.file("子目录/记录.txt","一条。")));
  const limited=catalog.allow(scope.id,"A","full",folder)!;
  assert(!queue.valid(access));
  assert(!queue.access(limited,()=>catalog.valid(limited)));
  assert.throws(()=>queue.configure(limited,{...x.policy,share:true},0,()=>true));
  const excerpts=catalog.allow(scope.id,"A","excerpts")!;
  assert.throws(()=>queue.configure(excerpts,x.policy,1,()=>true));
});

test("M1 competing handles serialize, expire crashed leases, meter a sent call only once and commit once",t=>{
  const {storage,queue,access:a,catalog,now,advance}=memoryLab(t);
  const db=new MemoryDatabase(catalog.home);
  t.after(()=>db.close());
  const peer=new MemoryQueue(db,now);
  assert.equal(queue.enqueue(a,"extract",input),peer.enqueue(a,"extract",input));
  assert.equal(queue.status(a.key).pending,1);
  const l=queue.lease(a)!;
  assert(!peer.lease(a));
  assert(!JSON.stringify(storage.all("SELECT * FROM jobs")).includes("never in jobs"));
  advance(150001);
  const next=peer.lease(a)!;
  assert.equal(l.id,next.id);
  assert.notEqual(l.token,next.token);
  assert(!queue.owns(a,l));
  assert.throws(()=>queue.reserve(a,l));
  peer.reserve(a,next);
  assert.throws(()=>peer.reserve(a,next));
  peer.meter(next,usage);
  peer.meter(next,{input:3000,output:3000});
  let n=0;
  peer.finish(a,next,()=>n++);
  assert.throws(()=>peer.finish(a,next,()=>n++));
  assert.equal(n,1);
  const info=queue.status(a.key);
  assert.equal(info.calls,1);assert.equal(info.input,24);assert.equal(info.retries,1);
  assert.equal(info.pending,0);
});

test("M1 expired metered replies keep backoff and stop at three attempts without committing",async t=>{
  const x=pipelineLab(t),{queue:q,access:a}=x;
  x.addTurn("确定候车地点。");
  x.advance(3_600_000-x.now()%86_400_000);
  const slow=fake(([row])=>{
    x.advance(150_000);
    if(q.status(a.key).calls===2)throw new Error("late transport failure");
    return {events:[predicted(row)]};
  });
  for(let i=1;i<=3;i++){
    queueExtraction(x.graph,a,true);
    assert.equal(await x.step(slow),"cancelled");
    const status=q.status(a.key);
    assert.equal(status.pending,1);
    assert.equal(status.reason,"timeout");
    assert.equal(status.pendingSources,1);
    assert.equal(status.calls,i);
    assert.equal(status.retries,i-1);
    assert.equal(status.failed,Number(i===3));
    assert.equal(x.graph.recentEvents(a.key,10).length,0);
    queueExtraction(x.graph,a,true);
    x.advance(30_000*2**(i-1)-1);
    assert(!q.lease(a));
    x.advance(1);
  }
  assert(!q.lease(a));
  assert.deepEqual(x.storage.all<{error:string}>("SELECT error FROM usage").map(r=>r.error),Array(3).fill("timeout"));
});

test("M1 an expired callback cannot back off an unsent, changed, manually reset or reassigned job",t=>{
  for(const mode of ["unsent","revision","manual","peer","renew"]){
    const x=memoryLab(t),{queue:q,access:a}=x;
    q.enqueue(a,"extract",input);
    const old=q.lease(a)!;
    if(mode!=="unsent"){q.reserve(a,old);q.meter(old,usage);}
    x.advance(150_001);
    let applied=false;
    assert.throws(()=>q.finish(a,old,()=>{applied=true;}));
    assert(!applied);
    let current=a;
    if(mode==="revision")q.touch(a.key);
    if(mode==="manual")q.retry(a);
    if(mode==="renew")current=q.configure(a.auth,x.policy,1,x.current);
    const peer=mode==="peer"||mode==="renew"?q.lease(current):undefined;
    if(mode==="peer"||mode==="renew")assert(peer);
    if(peer)q.reserve(current,peer);
    q.fail(a,old,"cancelled");
    assert.equal(q.status(a.key).reason,undefined,mode);
    if(peer){
      assert(q.owns(current,peer),mode);
      q.meter(peer,usage);q.finish(current,peer,()=>{});
    }else{
      q.enqueue(current,"extract",input);
      assert.equal(q.lease(current)?.attempt,1,mode);
    }
  }
});

test("M1 revoke after enqueue, during inference and at commit; a new identity never accepts an old result",t=>{
  const x=memoryLab(t),{queue:q,access:a}=x;
  q.enqueue(a,"extract",input);
  x.profiles.set("A","other");
  assert.throws(()=>q.lease(a));
  assert.throws(()=>q.enqueue(a,"extract",input));
  const b=x.catalog.allow(x.scope.id,"A","full")!;
  const live=()=>x.catalog.valid(b);
  const next=q.configure(b,x.policy,0,live);
  q.enqueue(next,"extract",input);
  const job=q.lease(next)!;
  q.reserve(next,job);
  q.meter(job,usage);
  const changed=q.configure(b,{...x.policy,paused:true},1,live);
  assert.throws(()=>q.finish(next,job,()=>assert.fail()));
  assert(!q.valid(changed,"background"));
  assert(q.valid(changed,"read"));
  const resumed=q.configure(b,x.policy,2,live);
  q.enqueue(resumed,"extract",input);
  const second=q.lease(resumed)!;
  q.reserve(resumed,second);q.meter(second,usage);
  assert.throws(()=>q.finish(resumed,second,()=>{
    x.storage.run("UPDATE scopes SET corrections=9");
    x.catalog.revoke();
  }));
  assert.equal(q.status(resumed.key).corrections,0);
  q.revoke(x.scope.id,"A");
  assert.equal(q.status(resumed.key).pending,0);
});

test("M1 limited retries, daily cap, quota pause, delayed wake and no spend before handshake",t=>{
  const {queue:q,access:a,advance,now}=memoryLab(t,{dailyCalls:1});
  advance(-now()%86_400_000+3_600_000);
  q.enqueue(a,"consolidate",input);
  for(let i=0;i<3;i++){
    const l=q.lease(a)!;assert(l);
    q.fail(a,l,"offline");
    assert(!q.lease(a));
    advance(120000);
  }
  assert.equal(q.status(a.key).failed,1);
  assert.equal(q.status(a.key).calls,0);
  assert(!q.lease(a));
  q.retry(a);
  const l=q.lease(a)!;q.reserve(a,l);q.fail(a,l,"quota");
  assert(!q.lease(a));
  assert.equal(q.status(a.key).reason,"budget");
  advance(86_400_000-now()%86_400_000);
  const resumed=q.lease(a)!;
  assert(resumed);
  q.reserve(a,resumed);q.meter(resumed,usage);q.finish(a,resumed,()=>{});
  assert.equal(q.status(a.key).pending,0);
  advance(86_400_000);
  assert(!q.valid(a));
});

test("M1 atomic cursor rollback upon SQLITE_FULL, intact prior revision, WAL restart and stale backup refusal",t=>{
  const {catalog}=projectLab(t);
  const db=new MemoryDatabase(catalog.home);
  const q=new MemoryQueue(db);
  const auth=catalog.allow(catalog.all[0].id,"A","full")!;
  const policy={read:true,contribute:true,background:true,share:false,model:"explicit",dailyCalls:20,paused:false};
  const a=q.configure(auth,policy,0,()=>catalog.valid(auth));
  q.enqueue(a,"extract",input);
  const l=q.lease(a)!;q.reserve(a,l);q.meter(l,usage);
  const pages=db.get<{page_count:number}>("PRAGMA page_count")!.page_count;
  db.run("PRAGMA max_page_count="+pages);
  assert.throws(()=>q.finish(a,l,()=>{
    db.run("UPDATE scopes SET corrections=12");
    db.run("INSERT INTO preferences VALUES(?,zeroblob(1048576),55,NULL)",randomUUID());
  }),/full/i);
  assert.equal(q.status(a.key).corrections,0);
  assert.equal(q.scope(a.key)?.revision,1);
  db.run("PRAGMA max_page_count=100000");
  db.close();
  const old=db.file+".saved";
  copyFileSync(db.file,old);
  const again=new MemoryDatabase(catalog.home);
  const peer=new MemoryQueue(again);
  assert.equal(peer.status(a.key).pending,1);
  peer.revoke(auth.projectId,"A");
  again.close();
  copyFileSync(old,db.file);
  assert.throws(()=>new MemoryDatabase(catalog.home),/停止/);
});

test("M1 additive migration of the sidecar rolls back a failed schema change; old contents survive",t=>{
  const {catalog}=projectLab(t);
  const db=new MemoryDatabase(catalog.home);
  db.run("INSERT INTO exclusions VALUES('p','a','x','hash')");
  db.close();
  const legacy=new DatabaseSync(db.file);
  legacy.exec("DROP TABLE event_terms; DROP TABLE page_terms; DROP TABLE batches; DROP TABLE invalidated; PRAGMA user_version=1");
  legacy.close();
  // A conflicting table causes the second DDL statement to fail.
  assert.throws(()=>new MemoryDatabase(catalog.home));
  const check=new DatabaseSync(db.file);
  assert.equal(check.prepare("PRAGMA user_version").get()?.user_version,1);
  assert(!check.prepare("SELECT 1 FROM sqlite_master WHERE name='batches'").get());
  check.exec("DROP TABLE preferences");check.close();
  const upgraded=new MemoryDatabase(catalog.home);
  assert.equal(upgraded.get<{n:number}>("SELECT count(*) n FROM exclusions")?.n,1);
  assert.equal(upgraded.get<{user_version:number}>("PRAGMA user_version")?.user_version,3);
  assert(!upgraded.get("PRAGMA foreign_key_check"));
  upgraded.close();
});

test("M1 reject linked databases and a failed checkpoint without continuing writes",t=>{
  const {catalog,base}=projectLab(t);
  const home=path.join(base,"second");
  mkdirSync(home);
  symlinkSync(path.join(base,"outside"),path.join(home,"long-term.sqlite"));
  assert.throws(()=>new MemoryDatabase(home));
  let fail=false;
  const db=new MemoryDatabase(catalog.home,(file,data)=>{if(fail)throw new Error("full");writePrivateAtomic(file,data);});
  const other=new MemoryDatabase(catalog.home);
  fail=true;
  assert.throws(()=>db.transaction(()=>db.run("INSERT INTO preferences VALUES('x','x',1,NULL)"),true));
  assert.throws(()=>db.checkHead());
  assert.throws(()=>db.transaction(()=>{}));
  assert.throws(()=>other.checkHead());
  other.close();
  db.close();
  assert.throws(()=>new MemoryDatabase(catalog.home));
});

test("M1 editing a read switch does not reset provider quota or retry delay",t=>{
  const {queue:q,access:a,policy,current}=memoryLab(t);
  q.enqueue(a,"extract",input);
  const job=q.lease(a)!;
  q.reserve(a,job);
  q.fail(a,job,"quota");
  const other=q.configure(a.auth,{...policy,read:false},1,current);
  assert.equal(q.status(a.key).reason,"quota");
  assert(!q.lease(other));
});

test("M5 a new grant cannot reset a failed input's attempt count or due date after pause, revoke and reopen",t=>{
  startAtUtcNoon(t);
  const x=memoryLab(t),{queue:q,access:a}=x;
  q.enqueue(a,"extract",input);
  const l=q.lease(a)!;
  q.reserve(a,l);q.fail(a,l,"timeout");
  q.revoke(x.scope.id,"A");
  assert.equal(q.status(a.key).pending,0);
  const recovered=new MemoryDatabase(x.catalog.home);t.after(()=>recovered.close());
  const queue=new MemoryQueue(recovered,x.now);
  const auth=x.catalog.allow(x.scope.id,"A","full")!;
  const current=()=>x.catalog.valid(auth);
  const next=queue.configure(auth,x.policy,queue.scope(a.key)!.revision,current);
  queue.enqueue(next,"extract",input);
  x.advance(2000);
  assert(!queue.lease(next));
  x.advance(28_001);
  const retry=queue.lease(next)!;
  assert.equal(retry.attempt,2);assert.notEqual(retry.token,l.token);
  queue.reserve(next,retry);queue.fail(next,retry,"invalid");
  const rev=()=>queue.scope(a.key)!.revision;
  queue.configure(auth,{...x.policy,paused:true},rev(),current);
  assert.equal(queue.status(a.key).pending,0);
  const resumed=queue.configure(auth,x.policy,rev(),current);
  queue.enqueue(resumed,"extract",input);
  x.advance(600_000);assert(!queue.lease(resumed));
  const status=queue.status(a.key);
  assert.equal(status.failed,1);assert.equal(status.retries,1);assert.equal(status.pending,1);
  queue.retry(resumed);const manual=queue.lease(resumed)!;
  queue.reserve(resumed,manual);queue.meter(manual,usage);queue.finish(resumed,manual,()=>{});
  assert.equal(queue.status(a.key).pending,0);
  assert.equal(queue.status(a.key).calls,3);
});

test("background cache meters count reported input only, by job, scope and UTC day",t=>{
  startAtUtcNoon(t);
  const {queue:q,access:a,catalog,now,advance}=memoryLab(t);
  for(const [kind,total,cache] of [
    ["extract",900,{read:720,write:100}],
    ["consolidate",100,{read:0,write:0}],
    ["extract",1500,undefined],
  ] as const){
    q.enqueue(a,kind,[randomUUID()]);
    const job=q.lease(a)!;q.reserve(a,job);
    q.meter(job,{input:total,output:99,cache});
    q.meter(job,{input:123,output:2,cache:{read:123,write:0}});
    q.finish(a,job,()=>{});
  }
  q.enqueue(a,"consolidate",[randomUUID()]);
  const lost=q.lease(a)!;q.reserve(a,lost);q.fail(a,lost,"timeout");
  const status=q.status(a.key);
  assert.equal(status.input,2500);
  assert.deepEqual(status.cache,{
    total:{calls:4,reports:2,input:1000,read:720,write:100},
    extract:{calls:2,reports:1,input:900,read:720,write:100},
    consolidate:{calls:2,reports:1,input:100,read:0,write:0}
  });
  const reopened=new MemoryDatabase(catalog.home);
  t.after(()=>reopened.close());
  assert.deepEqual(new MemoryQueue(reopened,now).status(a.key).cache,status.cache);
  assert.equal(q.status("other").cache?.total.reports,0);
  advance(12*60*60*1000);
  assert.equal(q.status(a.key).cache?.total.calls,0);
});
