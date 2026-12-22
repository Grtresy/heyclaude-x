import assert from "node:assert/strict";
import { test,type TestContext } from "node:test";
import { MAX_CONTEXT,MAX_OVERVIEW,validContext,type ProjectContext } from "../../src/project-context";
import { sha } from "../src/main/custom/memory/paths";
import { bytes,type ProjectTurn } from "../src/main/custom/memory/turn";
import { queueExtraction } from "../src/main/custom/memory/v2/extract";
import { Recall,type Selection } from "../src/main/custom/memory/v2/recall";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { fake,predicted } from "./fixtures/memory-v2-pipeline";
import { turnLab } from "./fixtures/turn-lab";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

type Row=Selection["records"][number];
const query="西厅钥匙",first="西厅钥匙需清点。",body=first+"下午四点交给值班人员。";
const memory=(records:Row[]):Selection=>({records,dependencies:[],partial:false});
const event=(id:string,excerpt:string):Row=>({at:1,link:{kind:"event",id},
  item:{kind:"event",role:"file",title:"工作事件",state:"observation",excerpt}});

function checkPacket(turn:ProjectTurn,c:ProjectContext){
  assert(validContext(c)&&bytes(c)<=MAX_CONTEXT);
  assert(bytes(c.memoryV2)+(c.overview?bytes(c.overview):0)<=MAX_OVERVIEW);
  const sent=[...c.overview?.items??[],...c.memoryV2!.items,...c.items];
  assert.deepEqual(new Set(turn.refs.keys()),new Set(sent.map(i=>i.ref)));
  assert(!JSON.stringify(c).includes("originalFile"));
  return c.memoryV2!.items.map(item=>{
    const local=turn.refs.get(item.ref)!;
    assert.equal(local.memoryV2?.kind,item.kind);
    assert.equal(local.digest,sha(item.excerpt));
    return local.memoryV2!.id;
  });
}

test("M4 a random reference cannot change the byte allocation of a full V2 packet",async t=>{
  const x=turnLab(t);
  x.file("交接.txt",body);
  await x.index.scan();
  const rows=Array.from({length:16},(_,i)=>event("e"+i,"货架"+i+"项。"+"点".repeat(38)));
  const pack=async(high:boolean,v2:boolean)=>{
    const mock=t.mock.method(crypto,"randomInt",(min:number,max:number)=>high?max-1:min);
    syncBuiltinESMExports();
    try{
      const turn=x.begin();
      const c=await turn.prepare(query,v2?{memory:memory(rows)}:{});
      assert(c.items.length>0&&mock.mock.callCount()>0);
      const refs=[...turn.refs.keys()];
      const ids=v2?checkPacket(turn,c):[];
      turn.end();
      return {refs,ids,length:bytes(c)};
    }finally{mock.mock.restore();syncBuiltinESMExports();}
  };
  const small=await pack(false,true),large=await pack(true,true);
  assert(small.ids.length>1&&small.ids.length<rows.length);
  assert.notEqual(small.refs[0],large.refs[0]);
  assert([...small.refs,...large.refs].every(ref=>/^R[1-9]\d{8}$/.test(ref)));
  assert.equal(small.length,large.length);
  assert.deepEqual(small.ids,large.ids);
  assert.equal((await pack(false,false)).refs[0],"R1000001");
  assert.equal((await pack(true,false)).refs[0],"R999999001");
});

test("M4 one delivered file original preserves both file reads and the versioned overview basis",async t=>{
  const x=organizeLab(t);
  x.file("交接.txt",body);await x.index.scan();await x.sources.reconcile(x.a);
  queueExtraction(x.graph,x.a,true);
  assert.equal(await x.step(fake(rows=>({events:[predicted(rows[0],"observation",first)]}))),"completed");
  assert.equal(await x.run(({events})=>[{
    op:"write",kind:"overview",title:query,text:"西厅钥匙清点事项。",state:"observation",events:[events[0].id],
  }]),"completed");
  const recall=new Recall(x.sources,x.full,x.current),turn=x.begin();
  const data=await recall.select(query,"other",new AbortController().signal,undefined,undefined,true);
  const original=data.records.find(r=>r.item.kind==="source")!;
  assert(original.originalFile&&original.item.excerpt===body);
  const reads=t.mock.method(x.db,"read"),search=t.mock.method(x.db,"search"),validate=t.mock.method(x.db,"validate");
  const c=await turn.prepare(query,{memory:data,dependencies:data.dependencies,verify:()=>recall.valid(),
    inspect:async()=>({records:[]}),inspectMemory:(view,q,signal,link)=>recall.select(q,"other",signal,view,link)});
  checkPacket(turn,c);
  assert.equal(search.mock.callCount(),1);
  assert.equal(reads.mock.callCount(),0);
  assert.equal(validate.mock.callCount(),1);
  const file=c.items.find(r=>r.kind==="file"&&r.excerpt===body)!;
  const overview=c.memoryV2!.items.find(r=>r.kind==="overview")!;
  assert(file&&overview,JSON.stringify(c));
  assert(!c.memoryV2!.items.some(r=>r.kind==="source"));
  assert(![...turn.refs.values()].some(r=>r.memoryV2?.id===original.link.id));
  const link=turn.refs.get(overview.ref)!.memoryV2!;
  assert.equal(link.id,x.pages()[0].id);
  assert.equal(link.version,x.pages()[0].version);
  turn.acknowledge([...turn.refs.values()]);
  const read=await turn.call(turn.grant,"read","project_read_source",{ref:file.ref});
  assert.equal(JSON.parse(read.text).items[0].excerpt,body);
  const basis=await turn.call(turn.grant,"basis","project_overview",{view:"basis",ref:overview.ref});
  assert.equal(JSON.parse(basis.text).items[0].excerpt,body);
  x.file("交接.txt","交接已调整。");
  await assert.rejects(turn.revalidate());
});

async function fixture(t:TestContext,text=body){
  const x=turnLab(t);
  x.file("交接.txt",text);await x.index.scan();
  const hits=await x.db.search(x.scope.id,query,16),hit=hits.matches[0];
  const citation={id:hit.source.id,version:hit.source.version,part:hit.part};
  const file:Row={at:1,link:{kind:"source",id:"paragraph"},originalFile:citation,
    item:{kind:"source",title:"文件原文",state:"unverified",role:"file",excerpt:text}};
  return {...x,write:x.file,hits,hit,citation,file};
}

test("M4 file reuse requires the same complete citation and exact content, never a chat or event",async t=>{
  const {begin,file,citation}=await fixture(t),turn=begin();
  const versions=[{...citation,id:"different"},{...citation,part:citation.part+1},{...citation,through:citation.part+1},
    {...citation,version:citation.version.slice(0,12)+"different"},undefined];
  const rows:Row[]=[...versions.map((originalFile,i)=>({...file,originalFile,link:{...file.link,id:"other"+i}})),
    {...file,link:{...file.link,id:"heading"},item:{...file.item,excerpt:"记录\n"+body}},
    {...file,link:{...file.link,id:"user"},item:{...file.item,role:"user"}},
    {...file,link:{...file.link,id:"conflict"},item:{...file.item,conflict:true}},
    {...event("event",body),originalFile:citation}];
  const c=await turn.prepare(query,{memory:memory([file,...rows])});
  assert.deepEqual(checkPacket(turn,c),rows.map(r=>r.link.id));
});

test("M4 no file reuse for previous pointers, absent hits, partial files or a joined search hit",async t=>{
  const {begin,db,hits,hit,file}=await fixture(t);
  const old=begin(),sent=await old.prepare(query);
  const fingerprint=old.refs.get(sent.items[0].ref)!.fingerprint!;
  const prior=begin();
  const c=await prior.prepare(query,{memory:memory([file]),prior:new Map([[fingerprint,"R1"]])});
  assert.equal(c.items[0].previous,"R1");
  assert.equal(c.memoryV2!.items[0].excerpt,body);
  for(const matches of [[],[{...hit,limited:true}],[{...hit,through:hit.part+1}],
    [{...hit,source:{...hit.source,state:"partial" as const}}]]){
    db.search=async()=>({...hits,matches});
    const turn=begin(),packet=await turn.prepare(query,{memory:memory([file])});
    checkPacket(turn,packet);
    assert.equal(packet.memoryV2!.items[0].excerpt,body);
  }
});

test("M4 reuse fills the spare slot without losing a warning, an event anchor or the actual revision link",async t=>{
  const {begin,file}=await fixture(t),turn=begin();
  const page:Row={at:1,link:{kind:"overview",id:"page",version:3},revisionLink:{kind:"event",id:"update"},
    item:{kind:"overview",title:"有修订待复核，现状需核实 · 交接",state:"observation",excerpt:"交接安排。"}};
  const anchor={...event("anchor",first),paragraph:file.link.id};
  const covered={...event("covered","下午四点交给值班人员。"),paragraph:file.link.id};
  const middle=Array.from({length:11},(_,i)=>event("item"+i,"出发记录第"+i+"项。"));
  const update=event("update","新的交接地点。"),unrelated=event("other",update.item.excerpt);
  const data=memory([page,file,anchor,covered,...middle,update,unrelated]);
  const c=await turn.prepare(query,{memory:data});
  assert(c.memoryV2!.partial);
  assert.match(c.memoryV2!.items[0].title,/现状需核实/);
  assert.deepEqual(checkPacket(turn,c),[page,anchor,...middle,update].map(r=>r.link.id));
  assert.equal(data.records[1],file);
  const other=begin(),next=await other.prepare(query,{memory:memory([page,file,anchor,covered,...middle,unrelated,update])});
  checkPacket(other,next);
  assert.match(next.memoryV2!.items[0].title,/新记录未附/);
  assert(![...other.refs.values()].some(r=>r.memoryV2?.id===update.link.id));
});

test("M4 refill cannot displace a later qualifying event or a preference when a larger row now fits",async t=>{
  const {begin,file}=await fixture(t,first+"补".repeat(175)),turn=begin();
  const one=event("one","甲".repeat(470)),two=event("two","乙".repeat(293));
  const large=event("large","丙".repeat(250)),small=event("small","另一个房间仍须等待通知。");
  const warning=event("warning","钥匙交接仍须核实。");
  warning.item.title="原文有省略 · 工作事件";
  warning.item.conflict=true;
  const data={...memory([file,one,two,large,warning,small]),preferences:["简洁表达。"]};
  const c=await turn.prepare(query,{memory:data});
  assert(c.memoryV2!.partial);
  assert.deepEqual(c.memoryV2!.preferences,data.preferences);
  assert.deepEqual(checkPacket(turn,c),["one","two","warning","small"]);
  assert.equal(c.memoryV2!.items[2].title,warning.item.title);
  assert.equal(c.memoryV2!.items[2].conflict,true);
  // The skipped large row had already consumed a number. Reuse the actual
  // original tags rather than assigning survivors by their new list index.
  const serials=c.memoryV2!.items.map(r=>Number(r.ref.slice(1)));
  assert.equal(serials[2]-serials[1],2);
});

test("M4 a short file cut by the shared context budget cannot replace the intact original",async t=>{
  const text=first+"补".repeat(239);
  const x=await fixture(t,text),turn=x.begin();
  for(let i=0;i<5;i++)x.write("另页"+i+".txt",text);
  await x.index.scan();
  const c=await turn.prepare(query,{memory:memory([x.file,event("one","甲".repeat(430)),event("two","乙".repeat(350))])});
  checkPacket(turn,c);
  assert.equal(c.items.length,6);
  assert(c.items.every(i=>i.limited&&i.excerpt!==text));
  assert(c.memoryV2!.items.some(i=>i.kind==="source"&&i.excerpt===text));
});

test("M4 a V1 overview keeps its actual byte allocation and its reference during refill",async t=>{
  const {begin,file}=await fixture(t,first+"补".repeat(200)),turn=begin();
  const records=[file,event("one","甲".repeat(315)),event("two","乙".repeat(310)),
    event("too-large","丙".repeat(265)),event("fits","丁".repeat(34))];
  const excerpt="页".repeat(165);
  const c=await turn.prepare(query,{memory:memory(records),overview:{records:[{
    section:"stage",item:{kind:"external",asOf:"2026-11-07",excerpt},
    local:{kind:"external",record:"brief",observedAt:1,digest:sha(excerpt)},
  }]}});
  assert.equal(c.overview!.items[0].excerpt,excerpt);
  assert.equal(turn.refs.get(c.overview!.items[0].ref)?.record,"brief");
  assert(c.memoryV2!.partial);
  assert.deepEqual(checkPacket(turn,c),["one","two","fits"]);
});

test("M4 earlier independent observations stay available if a file ranks below them",async t=>{
  const {begin,file}=await fixture(t),turn=begin();
  const before={...event("first",first),paragraph:file.link.id};
  const after={...event("second","下午四点交给值班人员。"),paragraph:file.link.id};
  const c=await turn.prepare(query,{memory:memory([before,after,file])});
  assert.deepEqual(checkPacket(turn,c),["first","second"]);
});
