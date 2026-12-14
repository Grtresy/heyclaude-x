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
  failure:"none"|"lost"|"throw"|"fail"="none";
  postMessage(request:Request){
    this.sent.push(request);
    if(request.method==="search")return;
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

async function setup(t:TestContext){
  const {add,b,scope,safety}=projectLab(t);
  const other=add(b);
  const ports:Port[]=[];
  const service=new Projects(()=>{
    const port=new Port();
    ports.push(port);
    return port as unknown as UtilityProcess;
  },safety,()=>"test",()=>{});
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
