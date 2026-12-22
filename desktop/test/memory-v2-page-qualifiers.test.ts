import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event } from "../src/main/custom/memory/v2/contracts";
import { validateRevision } from "../src/main/custom/memory/v2/organize";

function needsReview(source:string,options:{
  title?:string; rewrite?:string; related?:string; separate?:boolean; state?:Event["state"];
}={}){
  const events=new Map<string,Event>([["e1",{
    id:"original",text:source,state:"observation",sources:["first"],at:1,review:false,
  }]]);
  if(options.related)events.set("e2",{
    id:"related",text:options.related,state:options.state??"observation",
    sources:[options.separate?"second":"first"],at:1,review:false,
  });
  const change=options.rewrite===undefined?{op:"quote",event:"e1"}:
    {op:"write",events:["e1"],text:options.rewrite,state:"observation"};
  const [page]=validateRevision(JSON.stringify({base:1,changes:[{
    ...change,title:options.title??"项目记录",kind:"topic",
  }]}),{
    base:1,pages:new Map(),events,pending:new Set(["original"]),invalidated:0,
    roles:new Map([...events.values()].map(e=>[e.id,["file"]])),
  }).changes;
  assert(page.op==="write");
  return page.review;
}

test("M3 a current-time modifier cannot hide a dropped negative in a heading or rewrite",()=>{
  for(const source of ["东门暂未开放。","东门还未开放。","东门目前尚未开放。","目前东门仍未开放。"]){
    assert(needsReview(source,{title:"东门已开放"}),source);
    assert(needsReview(source,{rewrite:"东门已开放。"}),source);
    assert(!needsReview(source,{title:"东门记录"}),source);
    assert(!needsReview(source,{rewrite:"东门尚未开放。"}),source);
    assert(!needsReview(source+"西门已开放。",{title:"西门已开放"}),source);
    assert(!needsReview(source+"东门已开放售票。",{rewrite:"东门已开放售票。"}),source);
  }
});

const initial="帷幕配色尚未敲定。",decision="帷幕配色已敲定为银灰。";
test("M3 an explicit later decision can follow a comma and coexist with a separate question",()=>{
  for(const related of ["后来，"+decision,"最终, "+decision,"随后，"+decision+"地毯改吗？",
    "地毯改吗？后来"+decision,"后来"+decision+"地毯改吗？"]){
    assert(needsReview(initial,{related}),related);
    assert(needsReview(initial+related,{rewrite:initial}),related);
    assert(needsReview(initial+related,{title:"帷幕配色仍未敲定"}),related);
    assert(!needsReview(initial+related),related);
    assert(!needsReview(initial,{related,separate:true}),related);
  }
});

test("M3 link a temporary lack of decision only to the same subject",()=>{
  for(const source of ["帷幕配色暂未敲定。","帷幕配色目前尚未敲定。","当前帷幕配色依然未敲定。"]){
    assert(needsReview(source,{related:"后来，"+decision}),source);
    assert(!needsReview(source,{related:"后来，地毯配色已敲定为银灰。"}),source);
    assert(!needsReview(source+"后来，"+decision),source);
  }
});

test("M3 keep transition words within their sentence and decisions within their subject and state",()=>{
  for(const related of [
    "后来，帷幕配色已敲定为银灰吗？","后来，帷幕配色已敲定为银灰，还是继续改？",
    "后来，地毯配色已敲定为银灰。","后来，帷幕配色仍未敲定。","后来。"+decision,
    "后来，地毯换了。"+decision,
  ])assert(!needsReview(initial,{related}),related);
  for(const state of ["proposal","unverified","superseded"] as const)
    assert(!needsReview(initial,{related:"后来，"+decision,state}),state);
  assert(!needsReview("剧团尚未决定是否加演。",{related:"后来，剧团已决定调整巡演路线。"}));
});
