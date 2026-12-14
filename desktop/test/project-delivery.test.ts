import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdirSync,writeFileSync} from "node:fs";
import path from "node:path";
import type {SessionMeta} from "../src/shared/types";
import {turnLab} from "./fixtures/turn-lab";
import {ConversationEvidence} from "../src/main/custom/memory/delivery";
import {PrivateHistory} from "../src/main/custom/memory/history";
import {Knowledge} from "../src/main/custom/memory/knowledge";
import {grantFolder} from "../src/main/custom/memory/paths";

const statement="第三站为丙城，当日返回乙城过夜。";
function lab(t:TestContext) {
  const x=turnLab(t);
  const db={catalog:x.catalog,...x.db},book=new Knowledge(db),bank=new PrivateHistory("A",x.userData);
  const memory=new ConversationEvidence({db,book,bank:()=>bank,current:()=>true});
  const meta:SessionMeta={surface:"chat",id:randomUUID(),connectionId:"A",memoryIdentity:x.full.destination,conversationKey:randomUUID(),
    title:"",projectId:x.scope.id,workspace:x.root,model:"test",createdAt:1,updatedAt:1};
  const next=(patch:Partial<SessionMeta>={},read=true)=>memory.begin({id:randomUUID(),meta:{...meta,...patch},read,text:"乙城过夜",valid:()=>true});
  return {...x,db,book,bank,memory,meta,next};
}
test("15 turns reuse only a delivered original. Compaction, stale evidence and scope rotation require fresh excerpts",async t=>{
  const {file,index,next,memory,scope,catalog}=lab(t);
  file("当天.md",statement);
  await index.scan();
  const lost=next()!;
  assert.equal((await lost.prepare())?.contextV1.items[0].excerpt,statement);
  lost.end();
  let first="";
  for(let n=0;n<15;n++){
    const job=next()!,payload=(await job.prepare())!;
    const current=payload.contextV1.items[0];
    if(!n){first=current.ref;assert.equal(current.excerpt,statement);}
    else {assert.equal(current.previous,first);assert(!current.excerpt.includes(statement));}
    assert(!JSON.stringify(job.receipt("sent")).includes(statement));
    job.received();
    job.end();
  }
  memory.reset();
  const job=next()!;
  const fresh=(await job.prepare())!.contextV1;
  assert(fresh.changed&&fresh.items[0].excerpt===statement);
  job.received();job.end();
  file("当天.md","乙城过夜计划已更新。");
  await index.scan();
  const edited=next()!,updated=(await edited.prepare())!.contextV1;
  assert(updated.changed&&updated.items[0].excerpt.includes("已更新"));
  edited.received();edited.end();
  catalog.allow(scope.id,"A","local");
  const revoked=next()!,payload=(await revoked.prepare())!;
  assert(payload.contextV1.changed&&!payload.contextV1.items.length&&!payload.projectReadGrant);
  revoked.received();revoked.end();
  assert.equal(next(),undefined);
});

test("confirmation and opt-out invalidate a snapshot, including any running read",async t=>{
  const {book,next,scope,meta,index}=lab(t);
  await index.scan();
  const update=(action:Parameters<Knowledge["update"]>[0]["action"])=>book.update({request:randomUUID(),project:scope.id,action,revision:book.revision});
  await update({op:"add",data:{status:"proposal",statement}});
  const first=next()!;
  const proposal=(await first.prepare())!;
  first.received();
  assert.equal(proposal.contextV1.items[0].status,"proposal");
  await update({op:"confirm",id:(await book.list(scope.id)).records[0].id});
  assert(!first.valid);
  assert((await first.call(first.grant!,"a","project_list_sources",{},new AbortController().signal)).isError);
  const second=next()!,confirmed=(await second.prepare())!;
  assert.equal(confirmed.contextV1.items[0].status,"confirmed");
  assert(!confirmed.contextV1.items[0].previous);
  assert(confirmed.contextV1.changed);
  assert.equal(next({...meta,memoryOff:true}),undefined);
  for(const opt of [{taskId:"task"},{startedBy:{id:"s",title:"other"}},{forkedFrom:{id:"f",title:"other"}},{memoryIdentity:undefined}])
    assert(!next(opt));
});

test("only selected private history and enabled preferences, no project tools outside the authorized scope",async t=>{
  const {next,scope,catalog,meta,bank,book,root,file,index}=lab(t);
  book.saveSettings(book.revision,{enabled:true,history:true,extract:false,background:false,preferences:{language:"zh-CN"}});
  const s={owner:"A",identity:meta.memoryIdentity!};
  const save=async(projectId?:string)=>{
    const id=randomUUID(),key=randomUUID();
    mkdirSync(bank.dir,{recursive:true});
    writeFileSync(path.join(bank.dir,id+".json"),JSON.stringify({
      meta:{...meta,id,conversationKey:key,projectId},
      items:[
        {id:randomUUID(),kind:"user",text:"乙城过夜是因为"+(projectId?"次日早会":"个人事务"),at:1,memorySource:true,delivery:"delivered"},
        {id:randomUUID(),kind:"assistant",text:"知道了",at:2},
        {id:randomUUID(),kind:"turn",subtype:"success",at:3},
      ],
    }));
    await bank.include({...s,project:projectId},id,key,async()=>true);
  };
  await save();await save(scope.id);await index.scan();
  const ordinary=next({projectId:undefined})!;
  const single=(await ordinary.prepare())!;
  assert.equal(single.contextV1.preferences?.language,"zh-CN");
  assert(!single.projectReadGrant);
  assert(single.contextV1.items[0].excerpt.includes("个人事务"));
  assert(!JSON.stringify(single).includes("早会"));
  const project=next()!;
  const ctx=(await project.prepare())!;
  assert(ctx.projectReadGrant&&ctx.contextV1.items[0].excerpt.includes("早会"));
  assert(!JSON.stringify(ctx).includes("个人事务"));
  file("A/早会.txt",statement);
  await index.scan();
  catalog.allow(scope.id,"A","full",grantFolder(scope,path.join(root,"A")));
  const folder=next({},false)!;
  const limited=(await folder.prepare())!;
  assert(!limited.projectReadGrant);
  assert(!limited.contextV1.items.some(r=>r.kind!=="file"));
  assert(!project.valid);
  bank.forget({all:true});
  assert(!ordinary.valid);
  assert(folder.valid);
  book.saveSettings(book.revision,{enabled:true,history:true,extract:false,background:false,preferences:{language:"zh-CN"}},scope.id,false);
  assert(!(await next()!.prepare())?.contextV1.preferences);
});

test("a query interrupted by revocation or a changed endpoint returns no payload",async t=>{
  const {next,catalog,scope,profiles,db,index}=lab(t);
  await index.scan();
  const original=db.search;
  let release!:()=>void,reached!:()=>void;
  const barrier=new Promise<void>(r=>release=r);
  const started=new Promise<void>(r=>reached=r);
  db.search=async(...args)=>{reached();await barrier;return original(...args);};
  const a=next()!,preparing=a.prepare();
  await started;
  catalog.revoke(scope.id);
  release();
  await assert.rejects(preparing);
  catalog.allow(scope.id,"A","full");
  const b=next()!,payload=(await b.prepare())!;
  const signal=new AbortController().signal;
  assert((await b.call(payload.projectReadGrant!,"pre","project_list_sources",{},signal)).isError);
  b.received();
  profiles.set("A","new");
  assert(!b.valid);
  assert((await b.call(payload.projectReadGrant!,"post","project_list_sources",{},signal)).isError);
});
