import assert from "node:assert/strict";
import { test } from "node:test";
import type { Atom, Event, Page } from "../src/main/custom/memory/v2/contracts";
import { validateExtraction } from "../src/main/custom/memory/v2/extract";
import { validateRevision } from "../src/main/custom/memory/v2/organize";

const work=["三楼清点。","三楼晚间复核。","三楼再分组。"];
const merged="三楼晚间清点、复核和再分组。";
const orders=["Order paper.","Order recycled boxes.","Order labels."];

function revision(lines:string[],text:string|undefined,title:string,sameTime=false,prior?:Page){
  const events=new Map<string,Event>();
  lines.forEach((line,i)=>events.set("e"+(i+1),{
    id:"event"+i,text:line,state:"observation",at:sameTime?1:i+1,sources:["s"+i],review:false,
  }));
  const ids=[...events.values()].map(e=>e.id);
  const candidate=text===undefined?{op:"quote",event:"e1"}:
    {op:"write",events:[...events.keys()],text,state:"observation"};
  const {changes}=validateRevision(JSON.stringify({base:1,changes:[{...candidate,title,kind:"topic"}]}),{
    base:1,events,pending:new Set(ids),pages:prior?new Map([["p1",prior]]):new Map(),
    roles:new Map(ids.map(id=>[id,["file"]])),invalidated:0,
  });
  const [change]=changes;
  assert(change.op==="write");
  assert.deepEqual(change.events,ids);
  assert.equal(change.text,text??lines[0]);
  return change;
}

test("M2 review a modifier reassigned between sentences even with intact evidence",()=>{
  const source=work.join("");
  const atom:Atom={id:"a",text:source,role:"user",digest:"digest",bytes:Buffer.byteLength(source),at:1,
    origin:{kind:"session",key:"chat",session:"session",message:"m",turn:"t"}};
  const read=(text:string)=>validateExtraction(JSON.stringify({events:[{
    state:"observation",text,evidence:[{id:"s1",quote:source}],
  }]}),[atom]).events[0];
  const draft=read(merged);
  assert(draft.review);
  assert.deepEqual(draft.evidence,[{id:"a",quote:source}]);
  assert(!read(source).review);
  assert(!read(work[1]).review);
});

test("M3 a shared subject cannot transfer a modifier to another activity, regardless of record time",()=>{
  for(const same of [false,true])for(const lines of [work,[work.join("")]]){
    for(const text of [merged,"三楼晚间复核、清点和再分组。","三楼晚间清点。"])
      assert(revision(lines,text,"三楼",same).review,text);
  }
});

test("M3 verbatim prose cannot make a heading's narrower scope apply to the entire page",()=>{
  assert(revision(work,work.join(""),"三楼晚间安排").review);
  assert(revision([work.join("")],undefined,"晚间安排").review);
  assert(!revision([work.join("")],undefined,"三楼").review);
});

test("M3 the same check applies to non-temporal qualifiers in another language",()=>{
  assert(revision(orders,"Order recycled paper, boxes and labels.","Order").review);
  assert(revision(orders,orders.join(" "),"Recycled orders").review);
  assert(!revision(orders,orders.join(" "),"Order").review);
});

test("M3 intact items and independent summaries remain usable and a matching title never infers a target",()=>{
  const prior:Page={id:"old",version:1,title:"三楼",kind:"topic",text:"三楼门禁。",events:["previous"],
    state:"observation",at:1,evidenceAt:1};
  for(const text of [work.join(""),"三楼清点、三楼晚间复核和三楼再分组。"]){
    const result=revision(work,text,"三楼",true,prior);
    assert(!result.review);
    assert.equal(result.id,undefined);
    assert.deepEqual(result.replaces,[]);
  }
  assert(!revision(["车票在前台。","行李送到客房。"],"车票留在前台，行李已送到客房。","接待").review);
});

test("M3 shared wording does not by itself make a heading or a change of plans ambiguous",()=>{
  const notes=["报名表格附有回条。","报名表格回条缺少签名。"];
  assert(!revision(notes,notes.join(""),"回条缺项").review);
  const inventory=["展厅陈列瓷碗。","展厅存放木箱。"];
  assert(!revision(inventory,inventory.join(""),"展厅瓷碗和木箱").review);
  assert(!revision(["讲座原定上午开始。","讲座改到午后开始。"],"讲座从上午改到午后。","讲座改期").review);
  const schedule=["周一收到样品。","周二核对样品。","周三转交样品。"];
  assert(!revision(schedule,schedule.join(""),"样品转交记录").review);
});

test("M2 and M3 hold a short span borrowed from a different statement",()=>{
  for(const [first,second,text] of [
    ["甲组参加。","乙组晚上排练。","甲组晚上参加。"],
    ["东楼周一清点。","西楼周二复核。","东楼周二清点。"],
    ["仪器 A 已校对。","仪器 B 未校对。","仪器 B 已校对。"],
    ["Blue team arrived.","Red team quickly left.","Blue team quickly arrived."],
  ]){
    const source=first+" "+second;
    const atom:Atom={id:"a",role:"user",text:source,at:1,bytes:Buffer.byteLength(source),digest:"digest",
      origin:{kind:"session",key:"chat",session:"session",message:"m",turn:"t"}};
    const extract=(text:string)=>validateExtraction(JSON.stringify({events:[
      {text,state:"observation",evidence:[{id:"s1",quote:source}]},
    ]}),[atom]).events[0];
    assert(extract(text).review,text);
    assert(!extract(first).review,first);
    assert(!extract(source).review,source);
    assert(revision([first,second],text,"工作记录").review,text);
    assert(!revision([first,second],first,"工作记录").review,first);
    assert(!revision([first,second],source,"工作记录").review,source);
  }
});

test("M3 explicit joint updates and independent wording survive a neighboring statement",()=>{
  for(const [first,second,summary] of [
    ["东楼周一清点。","改为周二。","东楼改在周二清点。"],
    ["甲组先集合。","乙组晚上排练。","两组分别集合与排练。"],
    ["Coaches arrived.","The other team quickly left.","Coaches soon arrived."],
  ])assert(!revision([first,second],summary,"工作记录").review,summary);
});

test("M3 a parallel group may list its distinct objects under a joint heading",()=>{
  const lines=["展厅陈列瓷碗。","展厅存放木箱。","展厅挂有油画。"];
  assert(!revision(lines,lines.join(""),"展厅瓷碗、木箱和油画").review);
  assert(revision(["另有台账。",...work,"门口有值班席。"],merged,"三楼").review);
});
