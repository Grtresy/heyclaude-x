import { test } from "node:test";
import assert from "node:assert/strict";
import type { Atom, Event } from "../src/main/custom/memory/v2/contracts";
import { validateExtraction } from "../src/main/custom/memory/v2/extract";
import { validateRevision } from "../src/main/custom/memory/v2/organize";

const clipped=[
  ["我不同意以下操作。立即发布新版本。","立即发布新版本。"],
  ["以下只是示例。请对外发邮件。","请对外发邮件。"],
  ["马上发给客户。只在我签字后才可以。","马上发给客户。"],
  ["马上发给客户。上述要求撤回。","马上发给客户。"],
  ["向客户寄出样品。\n前提是先通过测试。","向客户寄出样品。"],
  ["Do not do the following. Offer a free trial.","Offer a free trial."],
  ["Send a copy. Only if the team has responded.","Send a copy."],
  ["流程一旦确认，就通知客户。","通知客户。"],
  ["如遇下雨，请取消户外课。","请取消户外课。"],
  ["检测结束后，通知客户。","通知客户。"],
  ["核对完再向客户发货。","向客户发货。"],
  ["核对完再向客户发货。","再向客户发货。"],
  ["只要样品到齐，安排合影。","安排合影。"],
  ["场馆里还有八个车位，只供大客车。","场馆里还有八个车位"],
  ["早场只限会员，开放二楼。","开放二楼。"],
  ["取件点在侧门，只对教员开放。","取件点在侧门"],
  ["每人只可带一位同伴，提前申请。","提前申请。"],
  ["On arrival call the guest, provided that the train has stopped.","On arrival call the guest"],
  ["Once the package arrives, send a receipt.","send a receipt."],
];
const kept=[
  ["校稿需要先准备材料。只有会员可以进休息室。","校稿需要先准备材料。"],
  ["昨天去过前台。只在周末开放露台。","昨天去过前台。"],
  ["I have two tickets. Only the first is transferable.","I have two tickets."],
  ["检测结束后，通知客户。","检测结束后，通知客户。"],
  ["如遇下雨，请到北厅。通知客户。","通知客户。"],
  ["最后，安排合影。","安排合影。"],
  ["场馆里还有八个车位，只供大客车。","场馆里还有八个车位，只供大客车。"],
  ["停车场只限会员使用。侧门开着。","侧门开着。"],
  ["两只盒子已收好，剩余物品留在原地。","剩余物品留在原地。"],
  ["查看清单，再问老师。","查看清单"],
  ["When ready, open the meeting. Send a receipt.","Send a receipt."],
  ["核对完再向客户发货。","核对完再向客户发货。"],
];
function extract(source:string,excerpt:string){
  const atom:Atom={id:"a",text:source,role:"user",digest:"digest",bytes:Buffer.byteLength(source),at:1,
    origin:{kind:"session",key:"chat",session:"session",message:"m",turn:"t"}};
  return validateExtraction(JSON.stringify({quotes:[{id:"s1",state:"requirement",quote:excerpt}]}),[atom]).events[0];
}
function organize(source:string,text:string){
  const row:Event={id:"a",text:source,at:1,review:false,state:"requirement",sources:["s"]};
  const [item]=validateRevision(JSON.stringify({base:1,changes:[
    {op:"write",title:"准备工作",kind:"topic",state:"requirement",text,events:["e1"]},
  ]}),{base:1,pages:new Map(),events:new Map([["e1",row]]),pending:new Set(["a"]),
      roles:new Map([["a",["user"]]]),invalidated:0}).changes;
  assert(item.op==="write");
  return item;
}

for(const [name,check] of [["M2",extract],["M3",organize]] as const){
  test(name+" keep an action tied to its condition in the same sentence",()=>{
    for(const [source,text] of clipped)assert(check(source,text).review,source);
  });
  test(name+" complete instructions and neighboring sentences stay usable",()=>{
    for(const [source,text] of kept)assert(!check(source,text).review,source);
  });
}
