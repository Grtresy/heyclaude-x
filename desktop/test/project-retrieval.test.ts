import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { projectLab } from "./fixtures/project-lab";
import { ProjectIndex } from "../src/main/custom/memory/project-index";
import { retrieve } from "../src/main/custom/memory/retrieval";
const vector=(n:number)=>{
  const a=new Float32Array(384);
  a[n]=1;
  return a;
};
test("separate vector stores, strict identifiers, no stale hit on edit, and a disabled model leaves no searchable embeddings",async t=>{
  const {scope,catalog,file,add,b}=projectLab(t);
  const a=file("A.txt","H-01 第三站当日返回乙城过夜。");
  file("B.txt","H-010 合影任务已完成");
  file("other.txt","H-01 另一队伍的过夜凭证",b);
  const encode=async(text:string,q:boolean)=>vector(q||text.includes("过夜")?0:1);
  const x=new ProjectIndex(scope,catalog.home,undefined,undefined,encode);
  const y=new ProjectIndex(add(b),catalog.home,undefined,undefined,encode);
  t.after(()=>y.close());
  await Promise.all([x.scan(),y.scan()]);
  await Promise.all([x.encoded(),y.encoded()]);
  assert.equal(x.coverage().semantic?.done,2);
  for(const method of ["vector","fusion","hybrid","rerank"] as const) {
    const r=await retrieve(x,"Where did we sleep?",5,{method});
    assert.equal(r.matches[0].source.name,"A.txt");
    assert(!r.matches.some(m=>m.source.name==="other.txt"));
    assert.deepEqual((await retrieve(x,"H-01",5,{method})).matches.map(m=>m.source.name),["A.txt"]);
    assert.equal((await retrieve(x,"H-04",5,{method})).matches.length,0);
  }
  writeFileSync(a,"更新后的预案");
  assert(!(await x.semantic("where")).some(m=>m.text.includes("过夜")));
  assert.equal(x.coverage().semantic?.done,1);
  await x.scan();
  await x.encoded();
  assert.equal(x.coverage().semantic?.done,2);
  x.close();
  const off=new ProjectIndex(scope,catalog.home);
  await off.scan();
  assert.equal(off.coverage().semantic?.state,"off");
  assert.deepEqual(await off.semantic("where"),[]);
  off.close();
  const again=new ProjectIndex(scope,catalog.home,undefined,undefined,encode);
  assert.equal(again.coverage().semantic?.done,0);
  again.close();
});

test("an encoder finishing after a purge cannot repopulate the vector table",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("late.md","测试资料");
  let finish!:(v:Float32Array)=>void;
  const x=new ProjectIndex(scope,catalog.home,undefined,undefined,()=>new Promise(r=>finish=r));
  t.after(()=>x.close());
  await x.scan();
  x.purge();
  finish(vector(0));
  await x.encoded();
  assert.equal(x.coverage().semantic?.done,0);
  assert.equal(x.coverage().total,0);
});

test("a slow model cannot block lexical lookup or revive cancelled queries",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("go.txt","当日返回乙城过夜");
  const x=new ProjectIndex(scope,catalog.home,undefined,undefined,async(_,q,signal)=>{
    if(q) return new Promise((_r,reject)=>signal?.addEventListener("abort",()=>reject(signal.reason)));
    return vector(0);
  });
  t.after(()=>x.close());
  await x.scan();await x.encoded();
  const result=await retrieve(x,"今天住哪",5,{timeout:15});
  assert.equal(result.matches[0].source.name,"go.txt");
  assert.match(result.method,/超时/);
  const c=new AbortController();
  const pending=retrieve(x,"今天住哪",5,{signal:c.signal});
  c.abort();
  await assert.rejects(pending);
});

test("directory filtering happens before lexical, short word and semantic candidate truncation",async t=>{
  const {scope,catalog,file}=projectLab(t);
  for(let i=1;i<=85;i++)file("A%_x/"+i+".md","H-01 住宿方案");
  file("A%_/行程.md","H-01 住宿方案是次日归队");
  const db=new ProjectIndex(scope,catalog.home,undefined,undefined,async(s,q)=>{const a=vector(q||s.length<10?0:1);if(a[1])a[0]=0.2;return a;});
  t.after(()=>db.close());
  await db.scan();
  await db.encoded();
  const folder="A%_";
  assert.equal(db.list(0,10,folder).total,1);
  for(const method of ["lexical","vector","fusion","hybrid","rerank"] as const) {
    for(const query of ["H-01","住","住宿方案"]) {
      const r=await retrieve(db,query,5,{method,folder});
      assert.equal(r.coverage.total,1);
      assert.deepEqual(r.matches.map(m=>m.source.name),["A%_/行程.md"]);
    }
  }
});

test("failures of the query engine surface separately and a retry can recover",async t=>{
  const {file,scope,catalog}=projectLab(t);
  file("报销.txt","报销凭证");
  let fail=true;
  const db=new ProjectIndex(scope,catalog.home,undefined,undefined,async(text,q)=>{
    if(q&&fail)throw new Error("unavailable");
    return vector(0).map(n=>q&&text.includes("绝句")?-n:n);
  });
  t.after(()=>db.close());
  await db.scan();await db.encoded();
  await retrieve(db,"报销凭证核验");
  assert.equal(db.coverage().semantic?.state,"failed");
  fail=false;
  assert.equal((await retrieve(db,"写首七言绝句")).matches.length,0);
  assert.equal(db.coverage().semantic?.state,"ready");
});

test("reranking connects section references inside a single authorized pool and still respects identifiers",async t=>{
  const {file,scope,catalog}=projectLab(t);
  file("公开/说明.md","数据归档的具体做法请参阅交接手册附录六。");
  file("公开/附录.txt","交接手册附录六规定，先对照清单再移交备份。");
  for(let i=0;i<9;i++)file("公开/其他"+i+".txt","归档操作时可能遇到另一种情况，编号 "+i);
  file("另一个范围/说明.md","交接手册附录六与外部非授权说明。");
  file("公开/编号.txt","H-01 项目通过。");
  file("公开/同前缀.txt","H-010 项目通过。");
  const x=new ProjectIndex(scope,catalog.home,undefined,undefined,async(s,q)=>{
    const a=vector(q||s.includes("请参阅")?0:1);
    if(!q&&a[1])a[0]=s.includes("交接") ? .8 : .9;
    return a;
  });
  t.after(()=>x.close());
  await x.scan();await x.encoded();
  const options={method:"rerank" as const,folder:"公开"};
  const result=await retrieve(x,"数据归档的具体做法",5,options);
  assert.equal(result.matches[0].source.name,"公开/说明.md");
  assert(result.matches.some(m=>m.source.name==="公开/附录.txt"));
  assert(!JSON.stringify(result).includes("非授权"));
  assert.deepEqual((await retrieve(x,"H-01",5,options)).matches.map(m=>m.source.name),["公开/编号.txt"]);
  assert.deepEqual((await retrieve(x,"H-02",5,options)).matches,[]);
});

test("incremental scans retain an unrelated encoder job and fill the latest source only",async t=>{
  const {scope,catalog,file}=projectLab(t);
  const update=file("draft.md","first draft");
  let entered!:()=>void,release!:()=>void,calls=0;
  const ready=new Promise<void>(resolve=>entered=resolve);
  const slow=new Promise<void>(resolve=>release=resolve);
  const db=new ProjectIndex(scope,catalog.home,undefined,undefined,async(text,q,signal)=>{
    if(!q && text.includes("stable")){
      calls++;entered();await slow;
      assert(!signal?.aborted);
    }
    return vector(text==="last revision"?1:0);
  });
  t.after(()=>db.close());
  await db.scan();await db.encoded();
  file("stable.txt","stable");
  await db.scan();await ready;
  for(const text of ["interim","last revision"]){
    writeFileSync(update,text);
    db.invalidate("draft.md");
    await db.scan();
  }
  release();await db.encoded();
  assert.equal(calls,1);
  assert.equal(db.coverage().semantic?.done,2);
  assert.deepEqual((await db.semantic("last revision")).map(r=>r.text),["last revision"]);
});

test("reranking keeps the lexical bridge when a vector hit on the same part contains only the first half of a word",async t=>{
  const {scope,catalog,file}=projectLab(t);
  file("车站.md","文".repeat(559)+"火车票"+"行".repeat(150));
  const db=new ProjectIndex(scope,catalog.home,undefined,undefined,async()=>vector(0));
  t.after(()=>db.close());
  await db.scan();await db.encoded();
  const plain=db.lookup("火车票").matches.find(m=>m.part===0)!;
  assert(plain.text.includes("火车票")&&plain.through===1&&plain.limited);
  const raw=await db.semantic("火车票");
  assert(raw.some(m=>m.part===0&&m.text.endsWith("火")));
  for(const method of ["hybrid","rerank"] as const){
    const r=await retrieve(db,"火车票",5,{method});
    const row=r.matches.find(m=>m.part===0)!;
    assert.equal(row.through,1,method);
    assert(row.text.includes("火车票")&&row.limited);
    assert.equal(row.locator,plain.locator);
  }
});
