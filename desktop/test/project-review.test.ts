import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {historyLab,makeTurn,question} from "./fixtures/history-lab";
import {Knowledge} from "../src/main/custom/memory/knowledge";
import {ReviewDesk} from "../src/main/custom/memory/review";
import type {MemoryOptions} from "../src/shared/knowledge";
import {sha} from "../src/main/custom/memory/paths";

const enabled:MemoryOptions={enabled:true,extract:true,preferences:{},history:true,background:true};
const approved=async()=>true;
const second="活动入场材料一律不公开参与者照片。";
async function setup(t:TestContext) {
  const h=historyLab(t);
  const {bank,s,catalog,include,save,data}=h;
  const project=s.project;
  const never=async()=>{throw new Error("must not retrieve files");};
  const db={catalog,authorize:()=>{throw Error();},read:never,validate:never};
  const book=new Knowledge(db);
  const settings=(patch:Partial<MemoryOptions>)=>book.saveSettings(book.revision,{...enabled,...patch});
  const control={idle:true,busy:false,grant:"old",now:0,pause:async()=>{}};
  const context=()=>({book,bank,scope:s,epoch:catalog.get(project).epoch,grant:control.grant,busy:()=>control.busy});
  const desk=new ReviewDesk({context,idle:()=>control.idle,now:()=>control.now,pause:()=>control.pause()});
  const add=(line:string)=>{data.items.push(...makeTurn(line,Date.now()+10));save();};
  const rows=()=>desk.view(project);
  const run=async()=>{await desk.run(project);return rows();};
  await include();
  return {...h,book,settings,control,desk,rows,run,add,db,project};
}

test("four explicit gates, complete snapshots, user-only results, turnover and scope identity",async t=>{
  const {desk,rows,run,project,key,settings,add,include,bank,data,s,save,control}=await setup(t);
  assert(!rows().available);
  for(const patch of [{extract:false},{history:false},{enabled:false}]){
    settings(patch);
    await assert.rejects(run);
    desk.schedule(project,key);await desk.idle();
    assert.equal(rows().state,"empty");
  }
  settings({background:false});
  desk.schedule(project,key);
  assert.equal(rows().state,"empty");
  assert.deepEqual((await run()).items.map(x=>x.text),[question]);
  assert(!JSON.stringify(rows()).includes("助手"));
  control.busy=true;
  assert.equal(rows().state,"expired");
  assert.equal((await run()).skipped,1);
  control.busy=false;
  await run();
  add("撤回上一条。");
  assert.equal(rows().total,0);
  assert.equal((await run()).skipped,1);
  await include();
  assert.equal((await run()).total,0);
  add(second);await include();await run();
  assert.equal(rows().items[0].text,second);
  s.identity=sha("other");
  assert.equal(rows().state,"expired");
  assert.equal((await run()).total,0);
  s.identity=sha("S1");
  data.items.push(makeTurn("尚未结束",Date.now())[0]);save();
  await include();
  assert.equal((await run()).skipped,1);
  bank.forget({session:data.meta.id});
  assert.equal(rows().total,0);
});
test("manual or idle repeats return the same unique statements, no writes to source, and no automatic decisions",async t=>{
  const {desk,rows,run,project,key,settings,add,include,control,book,file,db}=await setup(t);
  settings({});
  add(second);add(second);await include();
  const before=readFileSync(file);
  const existing={topic:"已知",statement:"最终方案保持原样",status:"confirmed" as const};
  await book.update({revision:book.revision,request:randomUUID(),project,action:{op:"add",data:existing}});
  const baseline=await book.list(project);
  control.idle=false;
  desk.schedule(project,key);await desk.idle();
  assert.equal(rows().state,"waiting");
  control.idle=true;await desk.idle();
  assert.equal(rows().processed,3);
  const expected=rows().items.map(r=>r.text);
  assert.equal(new Set(expected).size,2);
  for(let i=0;i<2;i++)assert.deepEqual((await run()).items.map(r=>r.text),expected);
  assert.deepEqual(await book.list(project),baseline);
  const [keep,ignore]=rows().items;
  await desk.review(project,{op:"ignore",id:ignore.id},async()=>{throw Error("no modal");});
  const action={op:"save" as const,id:keep.id,statement:"仅供复核的审核文字",topic:"已知"};
  await desk.review(project,action,async()=>false);
  assert.equal(rows().total,1);
  const states=await Promise.allSettled([desk.review(project,action,approved),desk.review(project,action,approved)]);
  assert.equal(states.filter(r=>r.status==="fulfilled").length,1);
  assert.equal((await run()).total,0);
  const records=(await new Knowledge(db).list(project)).records;
  assert.equal(records.length,2);
  assert.deepEqual(records.find(r=>r.status==="confirmed"),JSON.parse(JSON.stringify(baseline.records[0])));
  assert.equal(records.find(r=>r.status==="proposal")?.statement,action.statement);
  assert.deepEqual(readFileSync(file),before);
  const serialized=readFileSync(join(db.catalog.home,"knowledge.json"),"utf8");
  for(const original of [question,second])assert(!serialized.includes(original));
  desk.clear();
  assert.equal(rows().state,"empty");
});
test("stop, interruption, grant change, history removal, and time exhaustion do not publish partial results",async t=>{
  const {desk,rows,run,project,key,settings,control,bank,id,book}=await setup(t);
  settings({});
  control.pause=async()=>desk.stop(project);
  assert.equal((await run()).state,"stopped");
  control.pause=async()=>{control.idle=false;};
  desk.schedule(project,key);await desk.idle();
  assert.equal(rows().state,"waiting");
  assert.equal(rows().total,0);
  control.idle=true;
  control.pause=async()=>{control.now+=3000;};
  await desk.idle();
  assert.equal(rows().state,"limit");
  assert.equal(rows().total,0);
  control.pause=async()=>{control.grant="new";};
  assert.equal((await run()).state,"expired");
  control.pause=async()=>{};
  assert.equal((await run()).total,1);
  const save={op:"save" as const,id:rows().items[0].id,statement:question};
  await assert.rejects(()=>desk.review(project,save,async()=>{
    bank.forget({session:id});return true;
  }));
  assert.equal(rows().total,0);
  assert.equal((await book.list(project)).records.length,0);
});

test("cancellation can race an approval dialog, never let a stale handle write, and ignores stay private",async t=>{
  const {desk,rows,run,project,key,settings,book,control,add,include}=await setup(t);
  settings({});
  for(const alter of [()=>desk.clear(),()=>settings({history:false}),()=>{control.busy=true;},()=>{
    add("活动取消，先别处理");},()=>{control.grant=randomUUID();}]){
    control.busy=false;
    settings({});await include();
    const {items}=await run();
    const action={op:"save" as const,id:items[0].id,statement:"明确改写后的独立提议"};
    await assert.rejects(()=>desk.review(project,action,async()=>{alter();return true;}));
    assert.equal((await book.list(project)).records.length,0);
    assert.equal(rows().total,0);
  }
});

test("automatic work never reads a conversation admitted before opt-in, while two new ones are both reviewed",async t=>{
  const {data,bank,control,desk,s,rows,key,project,settings,run}=await setup(t);
  settings({});
  const more=async(text:string)=>{
    const id=randomUUID(),key=randomUUID();
    writeFileSync(join(bank.dir,id+".json"),JSON.stringify({...data,meta:{...data.meta,id,conversationKey:key},items:makeTurn(text,Date.now())}));
    assert(await bank.include(s,id,key,approved));
    desk.schedule(project,key);
  };
  const days=["周四","周五"];
  for(const day of days)await more("已经确定本项目的对外发布时间是"+day+"上午十点。");
  const read:string[]=[];
  const original=bank.approvedUsers.bind(bank);
  bank.approvedUsers=(scope,signal,busy,keys)=>original(scope,signal,k=>{read.push(k);return busy(k);},keys);
  control.pause=async()=>{control.idle=false;};
  await desk.idle();
  assert.equal(rows().state,"waiting");
  control.pause=async()=>{};
  control.idle=true;await desk.idle();
  assert.equal(rows().total,2);
  assert(rows().items.every(r=>r.check&&r.key!==key));
  assert(!read.includes(key));
  assert.equal((await run()).total,3);
});
test("declined review cannot report success on a changed source, and paging is independent of ignore",async t=>{
  const {desk,run,project,settings,add,include,book}=await setup(t);
  settings({});
  for(let i=100;i<114;i++)add("项目组确定常用预算代码为 LABEL-"+i);
  await include();
  const one=await run(),two=desk.view(project,1);
  assert.equal(one.items.length,12);
  assert.equal(one.total,15);
  assert.equal(two.items.length,3);
  assert.equal(new Set([...one.items,...two.items].map(i=>i.id)).size,15);
  assert.equal(two.page,1);
  assert.equal(desk.view(project,1000).page,1);
  const outcome=await desk.review(project,{op:"save",id:two.items[0].id,statement:"内容待审"},async()=>{
    add("决定作废。");return false;
  });
  assert.equal(outcome,"cancelled");
  assert.equal(desk.view(project).state,"expired");
  assert.equal((await book.list(project)).records.length,0);
});
test("manual deletion suppresses a later suggestion with normalized spacing",async t=>{
  const {book,project,run,settings,add,include}=await setup(t);
  settings({});
  const line="对外 发布照片必须先核对。";
  add(line);await include();
  await book.update({revision:book.revision,request:randomUUID(),project,action:{op:"add",data:{
    status:"proposal",statement:line.replace(" ","  ")}}});
  const [record]=(await book.list(project)).records;
  assert(!(await run()).items.some(i=>i.text===line));
  await book.update({revision:book.revision,request:randomUUID(),project,action:{op:"forget",id:record.id}});
  assert(!(await run()).items.some(i=>i.text===line));
});
