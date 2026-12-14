import {test} from "node:test";
import assert from "node:assert/strict";
import {parsePlan,measure,syntheticPassages,citationPattern,type Source,type Question,type Labels} from "./fixtures/blind";

const sources=new Map<string,Source>([
  ["one",{id:"one",project:"a",title:"A",format:"md",body:"🌎按决定返回乙城过夜，乙城"}],
  ["two",{id:"two",project:"a",title:"A",format:"pdf",body:"后来有提议"}],
  ["outside",{id:"outside",project:"b",title:"A",format:"md",body:"🌎按决定返回乙城过夜，乙城"}],
]);
const q:Question={id:"Q",group:"multi",question:"哪里",expected:["one","two"],forbidden:["outside"],answer:""};
const label:Labels={primary:false,anchors:[
  {sid:"one",start:6,end:10,quote:"乙城过夜"},{sid:"two",start:3,end:5,quote:"提议"},
]};
test("scoring requires complete original intervals, not titles, a partial term, duplicates, foreign text or a blank key",()=>{
  const grade=(texts:string[])=>measure(q,label,sources,texts.map((text,i)=>({sid:i?"two":"one",text})));
  assert.deepEqual(grade(["乙城","提议","提议"]),{complete:false,found:1,total:2});
  assert.deepEqual(grade(["返回乙城过夜","提议"]),{complete:true,found:2,total:2});
  assert.equal(grade(["乙城过夜……","提"]).found,0);
  assert.equal(measure(q,{...label,anchors:[]},sources,[]).complete,false);
  assert.throws(()=>measure(q,label,sources,[{sid:"outside",text:sources.get("outside")!.body}]));
});
test("the offline planner may use only known references and two bounded alternatives",()=>{
  const parse=(search:unknown[],read:unknown[])=>parsePlan(JSON.stringify({search,read}),new Set(["R44"]));
  assert.equal(parse([],["R45"]),undefined);
  assert.equal(parse(["a","b","c"],[]),undefined);
  assert.equal(parse([""],[]),undefined);
  assert.equal(parsePlan("bad",new Set()),undefined);
  assert.deepEqual(parse(["甲","甲"],["R44"]),{search:["甲"],read:["R44"]});
});

test("the second evaluation uses page boundaries without changing original Unicode offsets or accepting cross-page spans",()=>{
  const body="🌍上页\f\f下页";
  const parts=syntheticPassages(body,"pdf",true);
  assert.deepEqual(parts,[{part:0,locator:"第 1 页",text:"🌍上页"},{part:1,locator:"第 3 页",text:"下页"}]);
  assert.equal(syntheticPassages(body,"pdf",false)[0].text,body);
  assert.equal(syntheticPassages(body,"txt",true)[0].text,body);
  assert.throws(()=>syntheticPassages("\f ","pdf",true));
  const documents=new Map(sources);
  documents.set("two",{...sources.get("two")!,body});
  const anchors=[{sid:"two",start:1,end:6,quote:"上页\f\f下"},{sid:"two",start:5,end:7,quote:"下页"}];
  const rows=parts.map(p=>({sid:"two",text:p.text}));
  assert.deepEqual(measure(q,{anchors,primary:false},documents,rows),{complete:false,found:1,total:2});
  documents.set("two",{...sources.get("two")!,body:"下页\f下页"});
  assert.equal(measure(q,{anchors:[{sid:"two",start:0,end:2,quote:"下页"}],primary:false},documents,rows).found,0);
});

test("the second evaluation measures the bounded bracket convention separately from the strict control",()=>{
  const text="[R1] [ R2 ] [  R3 ] [ R4   ] [R5 R6] R7 [R8\n] [R09]";
  const refs=(audit:boolean)=>Array.from(text.matchAll(citationPattern(audit)),m=>m[1]);
  assert.deepEqual(refs(false),["R1"]);
  assert.deepEqual(refs(true),["R1","R2","R3"]);
});
