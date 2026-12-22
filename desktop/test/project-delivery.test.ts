import {MemoryTransport} from "../src/main/custom/memory/transport";
import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdirSync,writeFileSync,unlinkSync} from "node:fs";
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

test("another project's records, preferences or private history do not invalidate a read",async t=>{
  const {next,file,index,book,bank,b,add,scope,meta}=lab(t);
  const other=add(b);
  const options={enabled:true,preferences:{language:"en" as const},history:true,extract:false,background:false};
  book.saveSettings(book.revision,options);
  file("甲.txt",statement);await index.scan();
  const change=(project:string)=>book.update({project,revision:book.revision,request:randomUUID(),
    action:{op:"add",data:{statement:"乙城过夜？",status:"proposal"}}});
  const user=next()!,work=user.prepare();
  await change(other.id);
  const packet=(await work)!;
  user.received();
  assert(user.valid);
  const ref=packet.contextV1.items[0].ref;
  book.saveSettings(book.revision,options,other.id,false);
  const id=randomUUID(),key=randomUUID();
  mkdirSync(bank.dir,{recursive:true});
  writeFileSync(path.join(bank.dir,id+".json"),JSON.stringify({
    meta:{...meta,id,conversationKey:key,projectId:other.id},
    items:[{id:randomUUID(),kind:"user",text:"乙项目",at:1,memorySource:true,delivery:"delivered"},
      {id:randomUUID(),kind:"turn",subtype:"success",at:2}],
  }));
  await bank.include({owner:"A",identity:meta.memoryIdentity!,project:other.id},id,key,async()=>true);
  assert(user.valid);
  const result=await user.call(packet.projectReadGrant!,"read","project_read_source",{ref},new AbortController().signal);
  assert(!result.isError,result.text);
  bank.forget({project:other.id});
  assert(user.valid);
  user.end();
  const later=next()!,reuse=(await later.prepare())!;
  assert.equal(reuse.contextV1.items[0].previous,ref);
  await change(scope.id);
  assert(!later.valid);
});

test("tool-only observations invalidate after replacement. Unsent results and old pages never supply reusable excerpts",async t=>{
  const {next,file,index}=lab(t);
  file("提案.txt","夏季方案已获批准");
  await index.scan();
  const current=next()!,packet=(await current.prepare())!;
  assert(!packet.contextV1.items.length);
  current.received();
  const result=await current.call(packet.projectReadGrant!,"tool","project_search",{query:"夏季方案"},new AbortController().signal);
  assert(result.text.includes("已获批准"));
  assert.equal(current.receipt("received").refs.length,0);
  current.reported(result);
  assert(current.receipt("received").refs.length);
  current.end();
  file("提案.txt","夏季方案已撤回");
  await index.scan();
  const fresh=(await next()!.prepare())!.contextV1;
  assert(fresh.changed);
  assert(!JSON.stringify(fresh).includes("已获批准"));
});

test("a selected history gap is partial even if the file index is complete, and end drops any extras",async t=>{
  const {next,index,book,bank,meta,scope}=lab(t);
  await index.scan();
  book.saveSettings(book.revision,{enabled:true,history:true,preferences:{},background:false,extract:false});
  const id=randomUUID(),key=randomUUID(),project=scope.id;
  const original=path.join(bank.dir,id+".json");
  mkdirSync(bank.dir,{recursive:true});
  writeFileSync(original,JSON.stringify({meta:{...meta,id,conversationKey:key},
    items:[{id:randomUUID(),kind:"user",text:"乙城过夜是因为次日早会",at:1,memorySource:true,delivery:"delivered"},
    {id:randomUUID(),kind:"turn",subtype:"success",at:2}]}));
  await bank.include({owner:"A",identity:meta.memoryIdentity!,project},id,key,async()=>true);
  await book.update({project,revision:book.revision,request:randomUUID(),action:{op:"add",data:{status:"proposal",statement}}});
  const first=next()!;
  const payload=(await first.prepare())!;
  assert(payload.contextV1.items.some(i=>i.kind==="user"));
  first.received();first.end();
  const ended=first as unknown as {extras:object;verifyHistory?:unknown};
  assert.deepEqual(ended.extras,{});
  assert.equal(ended.verifyHistory,undefined);
  writeFileSync(original,"{}");
  const ctx=(await next()!.prepare())!.contextV1;
  assert(ctx.changed&&ctx.coverage==="partial");
  assert(!ctx.items.some(i=>i.kind==="user"));
  assert(ctx.items.some(i=>i.kind==="decision"));
});

test("delivery reports incomplete while a read cursor remains, then clears when that page chain is finished",async t=>{
  const {next,file,index}=lab(t);
  file("长文.txt","乙城过夜。"+"普通行程。".repeat(720)+"尾部安排");
  await index.scan();
  const job=next()!,packet=(await job.prepare())!;
  job.received();
  const ref=packet.contextV1.items[0].ref;
  let cursor:string|undefined, count=0;
  do {
    const input={ref,...(cursor?{cursor}:{})};
    const reply=await job.call(job.grant!,"read-"+(++count),"project_read_source",input,new AbortController().signal);
    assert(!reply.isError);
    job.reported(reply,input);
    cursor=JSON.parse(reply.text).next;
    assert.equal(job.receipt("received").coverage,cursor?"partial":"complete");
  }while(cursor&&count<7);
  assert(!cursor&&count>1);
});

test("when a visible old decision has no readable successor a file hit cannot imply complete resolution",async t=>{
  const {book,scope,file,next,index}=lab(t);
  file("当天.md",statement);
  await index.scan();
  const update=(action:Parameters<Knowledge["update"]>[0]["action"])=>book.update({request:randomUUID(),project:scope.id,action,revision:book.revision});
  await update({op:"add",data:{status:"confirmed",statement}});
  const supersedes=(await book.list(scope.id)).records[0].id;
  await update({op:"add",data:{status:"confirmed",supersedes,statement:"换到翠湖宾馆"}});
  await update({op:"toggle",id:(await book.list(scope.id)).records[0].id,enabled:false});
  const job=next()!;
  const context=(await job.prepare())!.contextV1;
  assert.equal(context.coverage,"partial");
  assert(context.changed&&context.items.every(i=>i.kind==="file"));
  assert(!JSON.stringify(context).includes("翠湖"));
  job.received();
  const result=await job.call(job.grant!,"a","project_search",{query:"乙城过夜"},new AbortController().signal);
  assert.equal(JSON.parse(result.text).coverage,"partial");
  job.end();
});

test("approved corrections survive a full history budget and every delivery surface marks the gap",async t=>{
  const {index,book,bank,meta,scope,memory,file}=lab(t);
  await index.scan();
  book.saveSettings(book.revision,{enabled:true,history:true,preferences:{},background:false,extract:false});
  const id=randomUUID(),key=randomUUID(),project=scope.id;
  const prior="第三站晚上住宿安排仍是甲饭店。",corrected="更正，第三站取消原订，改住乙民宿。";
  const rows=[prior,prior,"第三站晚上住宿暂选甲饭店。",corrected];
  mkdirSync(bank.dir,{recursive:true});
  writeFileSync(path.join(bank.dir,id+".json"),JSON.stringify({meta:{...meta,id,conversationKey:key},
    items:rows.flatMap((text,i)=>[
      {id:randomUUID(),kind:"user",text,at:2*i+1,memorySource:true,delivery:"delivered"},
      {id:randomUUID(),kind:"turn",subtype:"success",at:2*i+2}])}));
  await bank.include({owner:"A",identity:meta.memoryIdentity!,project},id,key,async()=>true);
  const text="第三站晚上住宿";
  const job=memory.begin({id:randomUUID(),meta,read:true,text,valid:()=>true})!;
  const ctx=(await job.prepare())!.contextV1;
  assert.deepEqual(ctx.items.map(i=>i.excerpt),[corrected,"第三站晚上住宿暂选甲饭店。"]);
  assert.equal(ctx.coverage,"partial");
  assert(!ctx.changed);
  job.received();
  const args={query:text};
  const reply=await job.call(job.grant!,"find","project_search",args,new AbortController().signal);
  assert(!reply.isError);
  assert.equal(JSON.parse(reply.text).coverage,"partial");
  job.reported(reply,args);
  assert.equal(job.receipt("received").coverage,"partial");
  job.end();
  for(let n=0;n<3;n++)await book.update({project,request:randomUUID(),revision:book.revision,
    action:{op:"add",data:{status:"proposal",statement:text+"提案"+n}}});
  file("一.txt",text+"第一份");file("二.txt",text+"第二份");await index.scan();
  const crowded=memory.begin({id:randomUUID(),meta,read:true,text,valid:()=>true})!;
  const full=(await crowded.prepare())!.contextV1;
  assert.equal(full.coverage,"partial");
  assert.equal(full.items.filter(i=>i.kind==="file").length,2);
  assert.equal(full.items.filter(i=>i.kind==="decision").length,3);
  assert.deepEqual(full.items.filter(i=>i.kind==="user").map(i=>i.excerpt),[corrected]);
  crowded.end();
});

test("same-turn search rechecks prior versions, including documents first encountered by a tool",async t=>{
  for(const change of ["replace","remove","control"]){
    for(const initial of [true,false]){
      const {file,index,memory,meta,root}=lab(t);
      const question="乙城过夜",old="乙城过夜原址是桂园。",fresh="乙城过夜现改枫林。";
      file("行程.txt",old);
      await index.scan();
      const job=memory.begin({id:randomUUID(),meta,read:true,text:initial?question:"XYZ-995",valid:()=>true})!;
      const packet=(await job.prepare())!;
      assert.equal(packet.contextV1.items.length,initial?1:0);
      job.received();
      const search=async()=>{
        const args={query:question};
        const result=await job.call(job.grant!,randomUUID(),"project_search",args,new AbortController().signal);
        assert(!result.isError);
        job.reported(result,args);
        return JSON.parse(result.text);
      };
      if(!initial)assert.equal((await search()).items[0].excerpt,old);
      const prior=job.receipt("received").refs[0];
      if(change==="replace")file("行程.txt",fresh);
      if(change==="remove")unlinkSync(path.join(root,"行程.txt"));
      await index.scan();
      for(let i=0;i<2;i++){
        const result=await search();
        const receipt=job.receipt("received");
        assert.equal(!!result.changed,change!=="control");
        assert.equal(result.coverage,change==="control"?"complete":"partial");
        assert.equal(!!receipt.changed,!!result.changed);
        assert.equal(receipt.coverage,result.coverage);
        assert.equal(result.items[0]?.excerpt,change==="replace"?fresh:change==="control"?old:undefined);
        assert.deepEqual(receipt.refs[0],prior);
        assert(!JSON.stringify(receipt).includes(old));
      }
      job.end();
    }
  }
});

test("a generic reason question cannot pull unrelated private history, even through an unconfirmed decision",async t=>{
  const {bank,index,meta,scope,memory,book}=lab(t);
  await index.scan();
  book.saveSettings(book.revision,{enabled:true,history:true,preferences:{},background:false,extract:false});
  const reason="当时改回乙城是因为次日有早会。";
  mkdirSync(bank.dir,{recursive:true});
  for(const project of [undefined,scope.id]){
    const id=randomUUID(),key=randomUUID();
    writeFileSync(path.join(bank.dir,id+".json"),JSON.stringify({meta:{...meta,id,projectId:project,conversationKey:key},
      items:[reason,"The reason was a personal appointment."].flatMap((text,i)=>[
        {id:randomUUID(),kind:"user",at:i*2+1,memorySource:true,delivery:"delivered",text},
        {id:randomUUID(),kind:"turn",subtype:"success",at:i*2+2}])}));
    await bank.include({owner:"A",identity:meta.memoryIdentity!,project},id,key,async()=>true);
  }
  const ask=async(text:string,projectId?:string)=>{
    const job=memory.begin({id:randomUUID(),meta:{...meta,projectId},read:true,text,valid:()=>true})!;
    const result=(await job.prepare())?.contextV1.items.filter(r=>r.kind==="user").map(r=>r.excerpt)??[];
    job.end();
    return result;
  };
  for(const project of [undefined,scope.id]){
    for(const q of ["为什么天空是蓝色的？","当时为什么没有下雨？","Why was the sky blue?","What was the reason for the delay?"])
      assert.deepEqual(await ask(q,project),[]);
    assert.deepEqual(await ask("为什么改回乙城",project),[reason]);
    assert.deepEqual(await ask("Why the appointment?",project),["The reason was a personal appointment."]);
  }
  const why="当时为什么没留在丙城过夜？";
  const add=async(status:"confirmed"|"proposal",text:string)=>book.update({request:randomUUID(),project:scope.id,
    action:{op:"add",data:{topic:"第三站",status,statement:text}},revision:book.revision});
  await add("proposal",statement);
  assert.deepEqual(await ask(why,scope.id),[]);
  await add("confirmed",statement);
  assert.deepEqual(await ask(why,scope.id),[reason]);
  assert.deepEqual(await ask(why),[]);
  await add("confirmed","第三站为丙城，丙城过夜。");
  assert.deepEqual(await ask(why,scope.id),[]);
});

test("a change beyond the first 24 listed versions is reported on a new hit for the same source",async t=>{
  const {memory,meta,file,index}=lab(t);
  for(let i=0;i<30;i++)file("行程"+String(i).padStart(2,"0")+".txt","乙城过夜初稿");
  await index.scan();
  const job=memory.begin({id:randomUUID(),meta,read:true,text:"J-1000",valid:()=>true})!;
  await job.prepare();job.received();
  const call=async(name:"project_search"|"project_list_sources",args:Record<string,unknown>)=>{
    const result=await job.call(job.grant!,randomUUID(),name,args,new AbortController().signal);
    assert(!result.isError);
    job.reported(result,args);
    return JSON.parse(result.text);
  };
  const first=await call("project_list_sources",{});
  const second=await call("project_list_sources",{cursor:first.next});
  assert.equal(first.items.length,20);
  const last=second.items.at(-1);
  assert.equal(second.items.length,10);
  const before=await call("project_search",{query:"J-1000"});
  assert.equal(before.coverage,"partial");assert(!before.changed);
  file(last.name,"J-1000 乙城新址");await index.scan();
  const after=await call("project_search",{query:"J-1000"});
  assert.equal(after.items[0].name,last.name);
  assert(after.changed&&after.coverage==="partial");
  assert(job.receipt("received").changed);
  job.end();
});

test("a stale decision blocks a retry but a delivered turn can still look up another current source",async t=>{
  const {next,memory,meta,book,scope,file,index}=lab(t);
  file("决定.txt",statement);file("日程.txt","J-715 次日早会");await index.scan();
  const f=index.lookup("乙城").matches[0].source;
  await book.update({request:randomUUID(),revision:book.revision,project:scope.id,action:{op:"add",
    data:{statement,status:"confirmed",citation:{id:f.id,version:f.version,part:0}}}});
  const retry=next()!;
  await retry.prepare();
  const job=memory.begin({id:randomUUID(),meta,read:true,text:"乙城过夜",valid:()=>true})!;
  assert((await job.prepare())!.contextV1.items.some(i=>i.kind==="decision"));
  job.received();
  file("决定.txt","决定已修改");await index.scan();
  await assert.rejects(retry.revalidate());
  const args={query:"J-715"};
  const result=await job.call(job.grant!,randomUUID(),"project_search",args,new AbortController().signal);
  assert(!result.isError);
  job.reported(result,args);
  const response=JSON.parse(result.text);
  assert.equal(response.items[0].excerpt,"J-715 次日早会");
  assert(response.changed&&response.coverage==="partial");
  assert(job.receipt("received").changed);
  retry.end();job.end();
});

test("project Chat and Code offer identical memory capabilities and preserve opt-outs", t=>{
  const {memory,meta}=lab(t);
  const transport=new MemoryTransport(memory,()=>{});
  const chat=transport.offer(meta,false)!;
  const code=transport.offer({...meta,surface:"code"},false)!;
  assert.equal(code.surface,"code");
  assert.deepEqual(code.capabilities,chat.capabilities);
  assert(code.capabilities.memoryV2&&code.capabilities.projectBriefV1);
  for(const surface of ["chat","code"] as const){
    for(const patch of [{memoryOff:true},{memoryIdentity:undefined},{projectId:undefined},{taskId:"job"},
        {forkedFrom:{id:"id",title:"source"}},{startedBy:{id:"id",title:"child"}}]){
      assert(!transport.offer({...meta,surface,...patch},false)?.capabilities.memoryV2);
    }
  }
});

import {PersonalMemory} from "../src/main/custom/memory/personal";
test("shared personal context stays independent of surface, grants and project evidence",async t=>{
  const {db,book,bank,meta,index,file,catalog}=lab(t);
  file("A/早会.txt",statement);
  await index.scan();
  const profile=new PersonalMemory(catalog.home,"A",meta.memoryIdentity!);
  const initial=profile.view(),items=["平时使用平板","偏好先给结论"];
  const stored=profile.save({...initial,enabled:true,items});
  assert.throws(()=>profile.save(initial));
  assert.deepEqual(new PersonalMemory(catalog.home,"A",meta.memoryIdentity!).read().items,items);
  assert.deepEqual(new PersonalMemory(catalog.home,"A","different").read().items,[]);
  assert.deepEqual(new PersonalMemory(catalog.home,"B",meta.memoryIdentity!).read().items,[]);
  for(const surface of ["chat","code"] as const)for(const projectId of [undefined,meta.projectId]){
    const memory=new ConversationEvidence({db,book,bank:()=>bank,current:()=>true,personal:()=>profile.read()});
    const start=(personal=true,memoryOff=false)=>memory.begin({id:randomUUID(),meta:{...meta,surface,projectId,memoryOff},
      text:"乙城过夜",read:true,valid:()=>true,personal});
    assert(!start(true,true));
    const job=start()!,payload=await job.prepare();
    assert.deepEqual(payload?.contextV1.personal,items);
    assert.equal(job.receipt("sent").personalCount,2);
    assert.equal(!!payload?.projectReadGrant,!!projectId);
    assert.equal(JSON.stringify(payload).includes(statement),!!projectId);
    assert(!(await start(false)?.prepare())?.contextV1.personal);
    if(!projectId){
      const change=profile.save({...profile.view(),enabled:false});
      assert(!job.valid);
      assert(!start());
      profile.save({...change,enabled:true});
    }
  }
  assert.throws(()=>profile.save({...profile.view(),items:["token=abcdef012345"]}));
  assert.throws(()=>profile.save({...profile.view(),items:Array(17).fill("x")}));
  profile.save({...stored,revision:profile.view().revision,items:[]});
  assert.deepEqual(new PersonalMemory(catalog.home,"A",meta.memoryIdentity!).read().items,[]);
});

test("unconfirmed personal suggestions stay out of every delivery and forgetting drops provenance",t=>{
  const {catalog}=lab(t);
  const p=new PersonalMemory(catalog.home,"A","place"),ids=["a".repeat(64)];
  const saved=p.save({...p.view(),enabled:true,items:["偏好中文"],pending:["经常使用平板"]},
    [{text:"偏好中文",ids},{text:"经常使用平板",ids}]);
  assert.deepEqual(p.read().items,["偏好中文"]);
  assert(!JSON.stringify(p.read()).includes("平板"));
  const changed=p.save({...saved,items:["经常使用平板"]});
  assert.deepEqual(changed.pending,[]);
  assert.deepEqual(changed.origins,[{text:"经常使用平板",ids}]);
  assert.deepEqual(p.save({...changed,items:[]}).origins,[]);
});

test("personal snapshots require delivery, survive ordinary turns and refresh after compaction or recovery",async t=>{
  const {db,book,bank,meta,catalog,index}=lab(t);
  await index.scan();
  const profile=new PersonalMemory(catalog.home,"A",meta.memoryIdentity!);
  const first=["默认使用公制"],next=["默认使用英制"];
  profile.save({...profile.view(),enabled:true,items:first});
  for(const projectId of [undefined,meta.projectId]){
    const memory=new ConversationEvidence({db,book,bank:()=>bank,current:()=>true,personal:()=>profile.read(),recall:()=>undefined});
    const send=async(delivered=true)=>{
      const job=memory.begin({meta:{...meta,projectId},id:randomUUID(),text:"继续",read:true,brief:true,personal:true,valid:()=>true});
      const payload=await job?.prepare();
      if(delivered&&payload)job!.received();
      job?.end();
      return payload?.contextV1;
    };
    assert.deepEqual((await send(false))?.personal,first);
    assert.deepEqual((await send())?.personal,first);
    for(let i=0;i<12;i++)assert.equal((await send())?.personal,undefined);
    memory.reset(); // Session.invalidateMemory on compaction
    assert.deepEqual((await send())?.personal,first);
    for(const live of [true,false]){
      memory.disconnected();memory.reconnected(live);
      assert.deepEqual((await send())?.personal,first);
      assert.equal((await send())?.personal,undefined);
    }
    profile.save({...profile.view(),items:next});
    assert.deepEqual((await send())?.personal,next);
    assert.equal((await send())?.personal,undefined);
    profile.save({...profile.view(),items:[]});
    const cleared=await send();
    assert.equal(cleared?.changed,true);
    assert.equal(cleared?.personal,undefined);
    profile.save({...profile.view(),items:first});
    assert.deepEqual((await send())?.personal,first);
  }
});
