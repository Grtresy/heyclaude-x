import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatItem } from "../src/shared/types";
import { sha } from "../src/main/custom/memory/paths";
import { conversationTurns } from "../src/main/custom/memory/v2/conversations";
import { Graph } from "../src/main/custom/memory/v2/graph";
import { Recall } from "../src/main/custom/memory/v2/recall";
import { messages, Sources } from "../src/main/custom/memory/v2/sources";
import { memoryLab } from "./fixtures/memory-v2-lab";

function fixture(t:TestContext){
  const x=memoryLab(t);
  const {queue,access:a}=x;
  const dir=path.join(x.base,"messages"),disabled=new Set<string>();
  mkdirSync(dir,{mode:0o700});
  const sources=new Sources(new Graph(queue),{
    files:{...x.db,catalog:x.catalog},history:()=>({dir,disabled:key=>disabled.has(key)}),
  });
  function session(count=1){
    const id=randomUUID(),key=randomUUID(),file=path.join(dir,id+".json");
    const meta={id,conversationKey:key,connectionId:x.full.owner,projectId:x.scope.id,
      memoryIdentity:x.full.destination,surface:"chat"};
    const items:ChatItem[]=[];
    for(let n=0;n<count;n++){
      const at=3*n+1;
      items.push({kind:"user",id:randomUUID(),at,text:"核对编号 T-"+(100+n),delivery:"delivered",memorySource:true},
        {kind:"assistant",id:randomUUID(),at:at+1,text:"尚待核对 "+n},
        {kind:"turn",id:randomUUID(),at:at+2,subtype:"success"});
    }
    const save=()=>{
      writeFileSync(file+".new",JSON.stringify({meta,items}),{mode:0o600});
      renameSync(file+".new",file);
    };
    save();
    const refs=messages(id,key,conversationTurns(items,"history").turns);
    return {key,items,refs,save};
  }
  return {...x,a,sources,session,disabled,signal:new AbortController().signal};
}

test("V2 a revision and its grant come from one fresh scope row for both management and leases",t=>{
  const {queue:q,a,storage,policy,current}=fixture(t);
  q.enqueue(a,"extract",[sha("isolated test")]);
  const lease=q.lease(a)!;
  const get=t.mock.method(storage,"get");
  const scopeReads=()=>get.mock.calls.filter(c=>/FROM scopes\b/i.test(c.arguments[0])).length;
  q.require(a,"manage",lease.base);
  assert.equal(scopeReads(),1);
  assert(q.owns(a,lease));
  assert.equal(scopeReads(),2);
  q.touch(a.key);
  assert(q.valid(a,"manage"));
  assert(!q.valid(a,"manage",lease.base));
  assert.throws(()=>q.require(a,"manage",lease.base));
  assert(!q.owns(a,lease));
  const next=q.configure(a.auth,{...policy,read:false},lease.base+1,current);
  assert(!q.valid(a,"manage",lease.base+2));
  assert(q.valid(next,"manage",lease.base+2));
  assert(!q.valid(next,"read",lease.base+2));
});

test("V2 each single-session recheck verifies the checkpoint once and detects replacements and exclusions",async t=>{
  const {sources,a,session,disabled,signal,storage}=fixture(t);
  const s=session(30),refs=s.refs.slice(-2);
  const data=await sources.recallGroup(a,refs,signal);
  assert.deepEqual([...data.atoms.values()],refs);
  const head=t.mock.method(storage,"checkHead");
  assert(data.current());
  assert.equal(head.mock.callCount(),1);
  assert(data.current());
  assert.equal(head.mock.callCount(),2);
  s.save(); // same contents, different file identity
  assert(!data.current());
  const fresh=await sources.read(a,refs);
  disabled.add(s.key);
  assert(!fresh.current());
  disabled.clear();
  assert(!fresh.current());
  let online=true;
  const transient=await sources.read({...a,current:()=>online&&a.current()},refs);
  online=false;
  assert(!transient.current());
  online=true;
  assert(!transient.current());
  const next=await sources.read(a,refs);
  writeFileSync(path.join(path.dirname(storage.file),"..",".memory-checkpoints","long-term.head"),randomUUID());
  assert(!next.current());
  await assert.rejects(sources.read(a,refs));
});

test("V2 selective materialization still checks unrelated earlier private turns and the entire reference identity",async t=>{
  const {sources,a,session,signal}=fixture(t);
  const s=session(12),[user,answer]=s.refs.slice(-2);
  assert(user.origin.kind==="session");
  const bad={...user,origin:{...user.origin,turn:randomUUID()}};
  await assert.rejects(sources.recallGroup(a,[bad],signal));
  await assert.rejects(sources.recallGroup(a,[{...user,origin:{...user.origin,message:randomUUID()}}],signal));
  await assert.rejects(sources.recallGroup(a,[{...answer,origin:{...user.origin,message:randomUUID()}}],signal));
  s.items.unshift({kind:"event",id:randomUUID(),source:"session",text:"unrelated"});
  s.save();
  await assert.rejects(sources.read(a,[user,answer]));
  const found=await sources.recallGroup(a,[user,answer],signal);
  assert.deepEqual([...found.atoms.values()],[user]);
});

test("V2 mixed originals cannot recover a failed authorization check, even after reconnection",async t=>{
  const {sources,a,session}=fixture(t);
  const refs=[...session().refs,...session().refs];
  let online=true;
  const access={...a,current:()=>online&&a.current()};
  const collected=await sources.read(access,refs);
  assert(collected.current());
  online=false;
  assert(!collected.current());
  online=true;
  assert(!collected.current());
  assert((await sources.read(access,refs)).current());
});

test("M4 only a new recall can replace a turn after an observed authorization loss",async t=>{
  const {sources,full,current,signal}=fixture(t);
  let online=true;
  const open=()=>new Recall(sources,full,()=>online&&current());
  const recall=open();
  await recall.select("跟进","outside",signal);
  assert(recall.valid());
  online=false;
  assert(!recall.valid());
  online=true;
  assert(!recall.valid());
  await assert.rejects(recall.select("跟进","outside",signal));
  assert(open().valid());
});

test("V2 mixed groups recheck every original and a grant revoked during open invalidates the read",async t=>{
  const {sources,a,session,queue,scope,signal}=fixture(t);
  const first=session(),second=session();
  const rows=await sources.read(a,[...first.refs,...second.refs]);
  assert(rows.current());
  second.save();
  assert(!rows.current());
  const pending=sources.recallGroup(a,first.refs,signal);
  queue.revoke(scope.id,a.auth.owner);
  await assert.rejects(pending);
  await assert.rejects(sources.read(a,first.refs));
});
