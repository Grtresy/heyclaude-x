import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {existsSync,readFileSync} from "node:fs";
import path from "node:path";
import {projectLab} from "./fixtures/project-lab";
import {organizeLab} from "./fixtures/memory-v2-organize";
import {Knowledge} from "../src/main/custom/memory/knowledge";
import {clearIndex,dbFile,ProjectIndex} from "../src/main/custom/memory/project-index";
import {grantFolder} from "../src/main/custom/memory/paths";
import {MemoryAssist} from "../src/main/custom/memory/assist";
import {MemoryRuntime} from "../src/main/custom/memory/v2/runtime";
import {MemoryDesk} from "../src/main/custom/memory/v2/desk";
import {applyCommand,projectAction} from "../src/main/custom/memory/v2/commands";

test("migration retries interrupted cleanup, detaches citations and preserves original files and whole-project consent",async t=>{
  const x=projectLab(t),{catalog,scope}=x,project=scope.id;
  const file=x.file("资料/步长.md","温度步长为 5 K");
  const index=new ProjectIndex(scope,catalog.home);
  const book=new Knowledge({catalog,authorize:()=>{},validate:async()=>{},
    read:async(_,c)=>index.read(c.id,c.version,c.part)});
  await index.scan();
  const {id,version}=index.lookup("温度步长").matches[0].source;
  await book.update({project,revision:0,request:randomUUID(),action:{op:"add",data:{
    status:"confirmed",statement:"步长为 5 K",asOf:"2026-01-01",citation:{id,version,part:0}}}});
  index.close();
  catalog.allow(project,"A","full",grantFolder(scope,path.dirname(file)));
  catalog.allow(project,"B","full",undefined,true);
  assert.throws(()=>catalog.migrateIndexes(()=>{throw Error("interrupt");},clearIndex));
  assert(!existsSync(dbFile(catalog.home,project)));
  assert(catalog.get(project).formats.length);
  catalog.migrateIndexes(ids=>book.detachSources(ids),clearIndex);
  const next=x.open();
  next.migrateIndexes(()=>assert.fail(),()=>assert.fail());
  assert.deepEqual(next.get(project).formats,[]);
  assert(!catalog.access(project,"A"));
  assert(next.restore("B")[0].auth.conversationOnly);
  const [row]=(await book.list(project)).records;
  assert(!row.support);
  assert.equal(row.statement,"步长为 5 K");
  assert.equal(row.asOf,"2026-01-01");
  assert.equal(readFileSync(file,"utf8"),"温度步长为 5 K");
});

function setup(t:TestContext){
  const x=organizeLab(t),project=x.scope.id,owner="A";
  const book=new Knowledge({...x.db,catalog:x.catalog});
  const runtime=new MemoryRuntime(x.sources,{eligible:()=>true,available:()=>false,changed:()=>{},model:()=>undefined});
  const state={allow:true,dialogs:[] as string[],master:true};
  const desk=new MemoryDesk(runtime,{knowledge:()=>book,verify:async()=>{},destination:()=>"目标地址",
    settings:()=>({...book.settings(project),enabled:state.master}),sessions:()=>[],invalidate:()=>{},
    confirm:async(_,body)=>{state.dialogs.push(body);return state.allow;}});
  return {...x,book,runtime,project,owner,desk,state};
}
test("private declarations need individual adoption, dismissal keeps the source, shortcut works without any lease",async t=>{
  const x=setup(t),{owner,project,desk,book}=x;
  const id=x.controls.declare(x.a,x.revision(),"步长为 5 K");
  const other=x.controls.declare(x.a,x.revision(),"实验在周五");
  const view=await desk.view(owner,project);
  assert.equal(view.pendingDeclarations?.length,2);
  assert.equal(book.candidates(project).length,0);
  await desk.commit(owner,project,view.revision,{op:"dismissDeclaration",id:other});
  await desk.commit(owner,project,view.revision,{op:"adoptDeclaration",id});
  assert.deepEqual((await desk.view(owner,project)).pendingDeclarations,[]);
  assert.equal(x.events().length,2);
  assert.equal(book.candidates(project).length,1);
  x.catalog.allow(project,owner,"local");
  await applyCommand(desk,owner,project,"记住：目标温度为 90 K",[]);
  const b=x.catalog.allow(project,"B","excerpts")!;
  assert((await book.select(b,"目标温度")).records.some(r=>r.item.excerpt.includes("90 K")));
});
test("one confirmation, cancellation, validation, stale ticket and failed bind restore exact authorization",async t=>{
  const x=setup(t),{owner,project,desk,state,catalog}=x;
  const input={level:"full" as const,persistent:true,policy:x.policy};
  const enable=()=>desk.enable(owner,project,input,()=>true);
  await assert.rejects(desk.enable(owner,project,{...input,level:"excerpts",persistent:false},()=>true),/invalid/);
  state.master=false;
  await assert.rejects(enable(),/memory_off/);
  state.master=true;
  catalog.allow(project,owner,"local");
  state.allow=false;
  await assert.rejects(enable(),/cancelled/);
  assert(!catalog.access(project,owner));
  assert.equal(state.dialogs.length,1);
  state.allow=true;
  const result=await enable();
  assert(result.active&&result.persistent);
  assert.equal(state.dialogs.length,2);
  assert.match(state.dialogs[1],/目标地址/);
  const old=catalog.access(project,owner)!;
  t.mock.method(x.runtime,"bind",()=>{throw Error("bind failed");});
  await assert.rejects(desk.enable(owner,project,{...input,persistent:false},()=>true),/bind failed/);
  assert(catalog.valid(old)&&x.runtime.access(old));
  assert(x.open().restore(owner)[0].policy);
  await assert.rejects(desk.enable(owner,project,input,()=>false),/stale/);
});
test("assist validates the entire response, binds targets, preserves turns and commits only selected edits atomically",async t=>{
  const {book,project,owner}=setup(t);
  book.applyLocal(project,0,[{op:"add",data:{statement:"温度每次增加 5 K",aliases:["步长"],status:"confirmed"}}]);
  const [old]=book.candidates(project);
  const input={owner,project,text:"改成 10 K 步长"};
  const add={op:"add",status:"confirmed",kind:"decision",statement:"记录结果"};
  let permitted=true,online=true,budget=true,raw:unknown[]=[add,{...add,op:"forget",target:"fake"}];
  const assist=new MemoryAssist({book:()=>book,grant:()=>permitted?"grant":undefined,reserve:()=>budget,
    route:()=>online?async(payload,opts)=>{
      opts.onSend();
      assert.equal(opts.model,"claude-opus-5-5");
      const data=JSON.parse(payload.material);
      assert.equal(data.records.length,1);
      assert.equal(data.records[0].id,old.id);
      assert.equal(data.history.length,data.turn-1);
      assert(!payload.material.includes("support"));
      return {text:JSON.stringify({reply:"请核对",proposals:raw}),usage:{input:1,output:1}};
    }:undefined});
  permitted=false;await assert.rejects(assist.run(input),/not_authorized/);
  permitted=true;online=false;await assert.rejects(assist.run(input),/offline/);
  online=true;budget=false;await assert.rejects(assist.run(input),/limit/);
  budget=true;await assert.rejects(assist.run(input),/invalid/);
  raw=[add,{...add,asOf:"2026-02-30"}];await assert.rejects(assist.run(input),/invalid/);
  raw=[{...add,op:"supersede",target:old.id,statement:"步长改为 10 K"},add,{...add,statement:"不采纳"}];
  const {session}=await assist.run(input);
  await assist.run({...input,session});
  const view=await assist.run({...input,session});
  await assert.rejects(assist.run({...input,session}),/limit/);
  assert.equal(view.proposals[0].target?.statement,old.statement);
  const selection={owner,project,session,picks:view.proposals.slice(0,2).map(({id})=>({id}))};
  assert.throws(()=>assist.apply({...selection,picks:[...selection.picks,{id:"bad"}]}));
  assert.equal(book.revision,1);
  assert.throws(()=>book.applyLocal(project,1,[{op:"add",data:{status:"confirmed",statement:"必须回滚"}},{op:"forget",id:randomUUID()}]));
  assert.equal(book.candidates(project).length,1);
  const stale=await assist.run(input);
  assert.deepEqual(assist.apply({...selection,picks:[selection.picks[0],{...selection.picks[1],statement:"记录数据"}]}),{saved:2,revision:2});
  assert.throws(()=>assist.apply({...selection,session:stale.session}),/stale/);
  assert.deepEqual(book.candidates(project).map(r=>r.statement),["步长改为 10 K","记录数据"]);
  assert.throws(()=>assist.apply(selection));
});

test("agent project edits require no outbound grant and target exactly one local decision",async t=>{
  const {book,project,catalog}=setup(t);
  catalog.allow(project,"A","local");
  projectAction(book,project,"remember","考虑 5 K 步长",true);
  projectAction(book,project,"remember","确定 10 K 步长",false);
  const [draft,confirmed]=book.candidates(project);
  assert.equal(draft.status,"proposal");
  assert.equal(confirmed.status,"confirmed");
  projectAction(book,project,"update","确定 20 K 步长",false,confirmed.id);
  const [next,old]=(await book.list(project)).records;
  assert.equal(next.supersedes,old.id);
  assert.equal(old.status,"superseded");
  assert.throws(()=>projectAction(book,project,"forget",undefined,false,randomUUID()));
  projectAction(book,project,"forget",undefined,false,next.id);
  assert.deepEqual(book.candidates(project),[draft]);
});

test("assist is bound to a lease, expires after ten minutes, and cannot apply after close or master switch",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const {book,project,owner}=setup(t);
  let grant="a";
  const assist=new MemoryAssist({book:()=>book,grant:()=>grant,reserve:()=>true,route:()=>async()=>({
    text:JSON.stringify({reply:"请确认",proposals:[{op:"add",kind:"decision",status:"proposal",statement:"明天继续"}]}),
    usage:{input:1,output:1}})});
  const request={project,owner,text:"明天继续"};
  const {session,proposals}=await assist.run(request);
  const apply=()=>assist.apply({project,owner,session,picks:[{id:proposals[0].id}]});
  grant="b";assert.throws(apply,/not_authorized/);
  grant="a";t.mock.timers.tick(600000);assert.throws(apply,/invalid/);
  const second=await assist.run(request);
  assist.close(second.session);
  await assert.rejects(assist.run({...request,session:second.session}),/invalid/);
  book.saveSettings(0,{enabled:false,history:false,preferences:{},extract:false,background:false});
  await assert.rejects(assist.run(request),/memory_off/);
});
