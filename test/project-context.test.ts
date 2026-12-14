import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { grantValid,validContext,validReadParams } from "../src/project-context";

test("context restricts fields, characters, byte size and ambiguous citations",()=>{
  const item={ref:"R11",kind:"file",excerpt:"秋日🌞"};
  assert(validContext({items:[item],preferences:{language:"zh-CN",format:"plain"}}));
  assert(validContext({items:[],changed:true,coverage:"unavailable"}));
  for(const v of [null,{}, {items:[item,item]}, {items:[],approval:true}, {items:[],preferences:{detail:"execute"}},
    {items:[],preferences:{body:"abc"}}, {items:[{...item,name:"/home/data"}]}, {items:[{...item,status:"confirmed"}]},
    {items:[{...item,kind:"system"}]}, {items:[{...item,role:"user"}]}, {items:[{...item,excerpt:"\udfff"}]},
    {items:[{...item,excerpt:"甲".repeat(680)}]}, {items:[{...item,ref:"R000"}]}, {items:[{...item,ref:"R1\n"}]},
    {items:Array.from({length:7},(_,i)=>({...item,ref:"R"+(i+1)}))},
    {items:Array.from({length:6},(_,i)=>({...item,ref:"R"+(i+1),excerpt:"甲".repeat(500)}))},
  ])assert(!validContext(v));
});
test("only bounded project tools with opaque cursors and local refs",()=>{
  const cursor=randomUUID();
  assert(grantValid(cursor));
  assert(!grantValid("x"));
  assert(validReadParams("project_list_sources",{limit:20,type:"md",cursor}));
  assert(validReadParams("project_search",{query:"third stop",limit:10}));
  assert(validReadParams("project_read_source",{ref:"R4",cursor}));
  for(const q of ["../123","file:///tmp","~/.a","C:\\Users","p".repeat(513),"","x\u0000y"])assert(!validReadParams("project_search",{query:q}));
  for(const extra of [{projectId:"a"},{path:"a"},{cursor:"1"},{owner:"B"},{query:"a"},{limit:0}])assert(!validReadParams("project_read_source",{ref:"R1",...extra}));
  for(const limit of [NaN,0,11,1.2])assert(!validReadParams("project_search",{query:"a",limit}));
  assert(!validReadParams("project_list_sources",{type:"xlsx"}));
});
