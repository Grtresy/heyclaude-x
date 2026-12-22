import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { packMemory, Recall } from "../src/main/custom/memory/v2/recall";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake, predicted } from "./fixtures/memory-v2-pipeline";

async function setup(t:TestContext,mode:"same"|"different"|"rewrite"="same"){
  const x=organizeLab(t);
  const add=async(text:string)=>{
    const chat=x.addTurn(text);
    queueExtraction(x.graph,x.a,true);
    assert.equal(await x.step(fake(rows=>({events:[predicted(rows[0],"observation",text)]}))),"completed");
    return chat.meta.conversationKey!;
  };
  const before="灯具放南仓。",after="灯具放北仓。";
  await add(before);
  assert.equal(await x.run(()=>[{op:"quote",event:"e1",kind:"topic",title:"灯具位置"}]),"completed");
  const old=x.pages()[0];
  if(mode==="different"){
    await add(after);
    assert.equal(await x.run(()=>[{op:"quote",event:"e1",kind:"overview",title:"库房"}]),"completed");
  }
  const key=await add(after),increment=x.events()[0];
  assert.equal(await x.run(({pages})=>[
    ...mode==="same"?[{op:"quote",kind:"overview",title:"库房",event:"e1"}]:
      mode==="rewrite"?[{op:"write",kind:"overview",title:"库房",text:"灯具收在北仓。",events:["e1"],state:"observation"}]:[],
    {op:"quote",id:pages.find(p=>p.kind==="topic")!.id,kind:"topic",title:"候审标题",review:true,event:"e1"},
  ]),"completed");
  const published=x.pages().find(p=>p.kind==="overview")!;
  const pack=async(budget:number,expand=true,exclude="new")=>{
    const result=await new Recall(x.sources,x.full,x.current).select("继续吧",exclude,
      new AbortController().signal,undefined,undefined,expand);
    let next=0;
    const {refs,value}=packMemory(result,()=>"R"+(++next),undefined,budget);
    assert(!JSON.stringify(value).includes("候审标题"));
    assert.deepEqual(value.items.map(i=>i.ref),refs.map(r=>r.ref));
    return {refs:refs.map(r=>r.memoryV2!),...value};
  };
  return {x,before,after,old,key,increment,published,pack};
}

test("M4 a published exact quote may deliver the increment but does not stand in for a missing version",async t=>{
  const {x,key,old,after,published,pack}=await setup(t);
  for(const expand of [false,true]){
    const limited=await pack(286,expand);
    assert.equal(limited.refs[0]?.id,old.id);
    assert(limited.partial&&limited.items[0].title.includes("新记录未附"),JSON.stringify(limited));
    const wide=await pack(560,expand);
    assert.equal(wide.refs[0]?.id,old.id);
    assert(wide.items[0].title.includes("现状需核实"));
    assert.equal(wide.items[1].excerpt,after);
    assert.deepEqual(wide.refs[1],{kind:"overview",id:published.id,version:published.version});
  }
  const selected=await new Recall(x.sources,x.full,x.current).select("继续吧","new",new AbortController().signal);
  const [warning,update]=selected.records;
  const unrelated={...update,link:{...update.link,version:published.version+1}};
  let n=0;
  const changed=packMemory({...selected,records:[warning,unrelated]},()=>"R"+(++n));
  assert(changed.value.partial&&changed.value.items[0].title.includes("新记录未附"));
  assert(!update.item.title.includes("未附")&&!warning.item.title.includes("未附"));
  const local=await pack(560,true,key);
  assert(!local.items.some(i=>i.excerpt===after||i.title.includes("待复核")));
  x.off.add(key);
  const denied=await pack(560);
  assert(denied.partial&&!denied.items.some(i=>i.excerpt===after||i.title.includes("待复核")));
});

test("M4 a paraphrase or another source with matching text cannot take the increment's place",async t=>{
  for(const mode of ["different","rewrite"] as const){
    const {old,increment,pack}=await setup(t,mode);
    const wide=await pack(555);
    assert.equal(wide.refs[0].id,old.id);
    assert.equal(wide.refs[1].id,increment.id);
    const tight=await pack(286);
    assert(tight.partial&&tight.items[0].title.includes("新记录未附"));
  }
});
