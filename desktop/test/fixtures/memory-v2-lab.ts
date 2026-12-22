import type { TestContext } from "node:test";
import { MemoryDatabase } from "../../src/main/custom/memory/v2/sqlite";
import { MemoryQueue } from "../../src/main/custom/memory/v2/queue";
import { disabledPolicy, type MemoryPolicy } from "../../src/shared/memory-v2";
import { turnLab } from "./turn-lab";

// Start before creating the grant and queue so their clocks agree. Only tests
// asserting a single UTC day's usage opt in. advance() still drives the queue.
export function startAtUtcNoon(t:TestContext) {
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,1,4,12)});
}

export function memoryLab(t:TestContext,options:Partial<MemoryPolicy>={}) {
  const x=turnLab(t);
  const db=new MemoryDatabase(x.catalog.home);
  t.after(()=>db.close());
  let time=Date.now();
  const now=()=>time, advance=(ms:number)=>{time+=ms;};
  const queue=new MemoryQueue(db,now);
  const policy={...disabledPolicy,read:true,contribute:true,background:true,model:"test-explicit",...options};
  const current=()=>x.catalog.valid(x.full);
  const access=queue.configure(x.full,policy,0,current);
  return {...x,storage:db,queue,access,policy,now,current,advance};
}
