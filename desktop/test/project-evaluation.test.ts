import {test} from "node:test";
import assert from "node:assert/strict";
import {parsePlan,measure,type Source,type Question,type Labels} from "./fixtures/blind";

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
