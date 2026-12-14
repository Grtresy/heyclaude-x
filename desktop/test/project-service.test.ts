import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {renameSync,writeFileSync} from "node:fs";
import path from "node:path";
import type {UtilityProcess} from "electron";
import {Projects} from "../src/main/custom/memory/service";
import type {Request} from "../src/main/custom/memory/rpc";
import {projectLab} from "./fixtures/project-lab";

class Port extends EventEmitter {
  readonly sent:Request[]=[];
  kills=0;
  holdStart=false;
  failure:"none"|"lost"|"throw"|"fail"="none";
  postMessage(request:Request){
    this.sent.push(request);
    if(request.method==="search"||request.method==="start"&&this.holdStart)return;
    if(request.method==="stop"){
      if(this.failure==="throw")throw new Error("no port");
      if(this.failure==="lost")return;
    }
    const failure=request.method==="stop"&&this.failure==="fail"?"cleanup failed":undefined;
    queueMicrotask(()=>this.emit("message",{key:request.key,failure}));
  }
  kill(){this.kills++;return true;}
  end(){this.emit("exit",0);}
}

async function setup(t:TestContext,changed:()=>void=()=>{}){
  const {add,b,scope,safety}=projectLab(t);
  const other=add(b);
  const ports:Port[]=[];
  const service=new Projects(()=>{
    const port=new Port();
    ports.push(port);
    return port as unknown as UtilityProcess;
  },safety,()=>"test",changed);
  t.after(()=>service.stop());
  const a=scope.id,second=other.id;
  await Promise.all([service.refresh(a),service.refresh(second)]);
  return {service,a,b:second,ports,first:ports[0],safety};
}

test("queue saturation cannot prevent another project's pause or consume its stop request",async t=>{
  const {service,a,b,first}=await setup(t);
  const grant=service.catalog.allow(a,"A","full")!;
  const backlog=Promise.allSettled(Array.from({length:128},()=>service.search(a,"unchanged")));
  await assert.rejects(service.search(a,"no room"));
  assert.equal(first.sent.filter(r=>r.method==="search").length,128);
  await service.configure(b,{enabled:false});
  assert.equal(first.sent.filter(r=>r.method==="stop"&&r.project===b).length,1);
  assert(!service.catalog.get(b,true).enabled);
  assert(service.catalog.valid(grant));
  assert.equal(first.kills,0);
  service.stop();
  await backlog;
});

for(const failure of ["lost","throw","fail"] as const){
  test("no stop confirmation ("+failure+") retires one worker and never restores stale access",async t=>{
    const {service,a,b,ports,first}=await setup(t);
    const grant=service.catalog.allow(a,"A","full")!;
    t.mock.timers.enable({apis:["setTimeout"]});
    const delayed=assert.rejects(service.search(a,"wait"));
    first.failure=failure;
    await Promise.resolve();
    const rejected=assert.rejects(service.configure(b,{enabled:false}));
    t.mock.timers.tick(10_001);
    await rejected;
    assert.equal(first.kills,1);
    assert(!service.catalog.valid(grant));
    assert(!service.catalog.get(b,true).enabled);
    await delayed;
    await assert.rejects(service.refresh(a));
    assert.equal(ports.length,1);
    first.end();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(ports.length,2);
    assert.deepEqual(ports[1].sent.filter(r=>r.method==="start").map(r=>r.project),[a]);
    first.emit("message",{key:ports[1].sent[0].key,failure:"late"});
    await service.refresh(a);
    assert(!service.catalog.valid(grant));
    await service.configure(b,"remove");
    assert.throws(()=>service.catalog.get(b,true));
  });
}

test("a failed registry write stops the entire indexer even when another project is active",async t=>{
  const {service,a,b,first,ports,safety}=await setup(t);
  const guard=path.join(safety.userData,".memory-checkpoints");
  renameSync(guard,guard+"-old");
  writeFileSync(guard,"unavailable");
  await assert.rejects(service.configure(b,{enabled:false}));
  assert.equal(first.kills,1);
  await assert.rejects(service.refresh(a));
  first.end();
  service.startAll();
  assert.equal(ports.length,1);
});

test("termination requested during process startup is retried on that worker's spawn",async t=>{
  const {service,first,ports}=await setup(t);
  first.kill=()=>++first.kills>1;
  service.stop();
  assert.equal(first.kills,1);
  first.emit("spawn");
  assert.equal(first.kills,2);
  first.end();
  assert.equal(ports.length,1);
});

test("a destroyed renderer cannot interrupt an ordinary pause or a forced retirement",async t=>{
  const {service,a,b,first}=await setup(t,()=>{throw Error("destroyed");});
  await service.configure(a,{enabled:false});
  assert.equal(first.sent.filter(r=>r.method==="stop").length,1);
  first.failure="throw";
  await assert.rejects(service.configure(b,{enabled:false}),/尚未确认/);
  assert.equal(first.kills,1);
  first.end();
});
test("persistent termination failure keeps retrying only that process until exit",async t=>{
  const {service,b,first,ports}=await setup(t);
  first.failure="throw";
  first.kill=()=>{first.kills++;return false;};
  t.mock.timers.enable({apis:["setTimeout"]});
  await assert.rejects(service.configure(b,{enabled:false}),/尚未确认/);
  for(let i=0;i<12;i++)t.mock.timers.tick(5_000);
  const attempts=first.kills;
  assert(attempts>6&&attempts<20);
  first.end();
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.equal(first.kills,attempts);
  assert.equal(ports[1].kills,0);
});

test("autonomous watcher shutdown drops only its matching generation, including its read grants",async t=>{
  const {service,a,b,first}=await setup(t);
  const old=service.catalog.get(b).epoch;
  const grant=service.catalog.allow(b,"A","full")!;
  const kept=service.catalog.allow(a,"A","full")!;
  const count=()=>first.sent.filter(r=>r.method==="start"&&r.project===b).length;
  assert.equal(count(),1);
  const blocked=assert.rejects(service.search(b,"pending"));
  await new Promise(resolve=>setImmediate(resolve));
  first.emit("message",{deactivated:b,epoch:old});
  assert(!service.catalog.valid(grant));
  assert(service.catalog.valid(kept));
  await blocked;
  assert.equal(count(),1);
  await service.refresh(b);
  assert.equal(count(),2);
  await service.configure(b,"rebuild");
  const current=service.catalog.allow(b,"B","full")!;
  first.emit("message",{deactivated:b,epoch:old});
  await service.refresh(b);
  assert.equal(count(),3);
  assert(service.catalog.valid(current));
});

test("a late start and autonomous stop still revoke the exact project after the request timeout",async t=>{
  const {service,a,b,first}=await setup(t);
  const kept=service.catalog.allow(a,"A","full")!;
  t.mock.timers.enable({apis:["setTimeout"]});
  first.holdStart=true;
  const late=assert.rejects(service.configure(b,"rebuild"));
  await new Promise(resolve=>setImmediate(resolve));
  const start=first.sent.at(-1)!;
  assert.equal(start.method,"start");
  assert.equal(start.project,b);
  t.mock.timers.tick(10_001);
  await late;
  const granted=service.catalog.allow(b,"A","full")!;
  first.emit("message",{key:start.key});
  assert(service.catalog.valid(granted));
  first.emit("message",{deactivated:b,epoch:start.epoch});
  assert(!service.catalog.valid(granted));
  assert(service.catalog.valid(kept));
  first.holdStart=false;
  await service.refresh(b);
  assert.equal(first.sent.filter(r=>r.method==="start"&&r.project===b).length,3);
  assert(!service.catalog.access(b,"A"));
  await service.configure(b,"rebuild");
  const fresh=service.catalog.allow(b,"A","full")!;
  first.emit("message",{deactivated:b,epoch:start.epoch});
  assert(service.catalog.valid(fresh)&&service.catalog.valid(kept));
});
