import test from "node:test";
import assert from "node:assert/strict";
import {createElement,useContext} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import Markdown from "react-markdown";
import {AnswerEvidence,rowsFor,delivered} from "../src/renderer/src/custom/Evidence";
import {ReferenceDisplay} from "../src/renderer/src/custom/reference-tags";
import type {TurnBlock} from "../src/renderer/src/presentation";
import type {EvidenceReceipt,LocalEvidence} from "../src/shared/projects";

const file:LocalEvidence={kind:"file",ref:"R13",digest:"x",observedAt:1,citation:{id:"a",version:"v1",part:2}};
const receipt:EvidenceReceipt={id:"m",phase:"received",calls:3,bytes:240,refs:[
  file,{...file,ref:"R14"},{...file,ref:"R15",catalogue:true},{...file,ref:"R16",digest:"y",limited:true},
]};
function Source({text}:{text:string}){
  const ctx=useContext(ReferenceDisplay)!;
  return createElement(Markdown,{rehypePlugins:[ctx.plugin],components:ctx.components,children:text});
}

test("only live references in prose are numbered, one number per identical passage",()=>{
  const text="结果 [R14] 后文 [R13] [R16] [R15] [R88] [R16](https://example.org) `[R15]`\n\n    [R13]";
  const html=renderToStaticMarkup(createElement(AnswerEvidence,{
    receipt,owner:"a",project:"p",answer:text,open:()=>{},children:createElement(Source,{text}),
  }));
  assert.equal(html.match(/data-testid="citation-gone"/g)?.length,3);
  assert.equal(html.match(/data-testid="citation-unavailable"/g)?.length,3);
  assert.equal(html.match(/引用 1 · 项目原文 · 原文已不可查看/g)?.length,2);
  assert.match(html,/引用 2 · 项目原文 · 部分内容 · 原文已不可查看/);
  assert(!html.includes("href="));
  assert.match(html,/<code>\[R15\]<\/code>/);
  assert.match(html,/<pre><code>\[R13\]/);
  assert.equal(rowsFor(receipt).valid.size,0);
  assert.equal(rowsFor(receipt,"p").counts.get("R13"),2);
});

test("pending, ambiguous and unacknowledged turns are never clickable",()=>{
  const user={children:[],kind:"item" as const,item:{kind:"user" as const,text:"q",id:"m",memoryReceipt:receipt,delivery:"delivered" as const}};
  const end={kind:"item" as const,children:[],item:{kind:"turn" as const,subtype:"success",id:"end"}};
  const block:TurnBlock={key:"a",settled:true,entries:[user,end]};
  assert(!delivered({...block,entries:[user,{...end,item:{...end.item,subtype:"interrupted"}}]}));
  assert.equal(delivered(block)?.id,"m");
  assert(!delivered({...block,settled:false}));
  assert(!delivered({...block,entries:[user,user,end]}));
  assert(!delivered({...block,entries:[{...user,item:{...user.item,delivery:"unconfirmed"}},end]}));
  assert(!delivered({...block,entries:[{...user,item:{...user.item,id:"elsewhere"}},end]}));
});

test("formatted citation links are inert, and removing a prose reference leaves table and code syntax intact",async()=>{
  const text="正文 [R13] 和 `a[R13]`。 [**[R88]**](https://example.invalid) [[R88] 和 [R14]](https://example.invalid)\n\n    [R13]";
  const html=renderToStaticMarkup(createElement(AnswerEvidence,{
    receipt,owner:"a",project:"p",answer:text,open:()=>{},children:createElement(Source,{text}),
  }));
  assert(!html.includes("href="));
  assert.equal(html.match(/data-testid="citation-unavailable"/g)?.length,3);
  const {annotateReferences}=await import("../src/renderer/src/custom/reference-tags");
  const source="文 [R13] `a[R13]`";
  const result=annotateReferences({type:"root",children:[{type:"element",tagName:"p",properties:{},children:[
    {type:"text",value:"文 [R13] ",position:{start:{line:1,column:1,offset:0},end:{line:1,column:9,offset:8}}},
    {type:"element",tagName:"code",properties:{},children:[{type:"text",value:"a[R13]"}]},
  ]}]},new Map([["R13","R13"]]),source);
  assert.equal(result.statement,"文  `a[R13]`");
});

test("bracket padding maps only exact delivered prose references and never turns a disguised link into a link",()=>{
  const text="文 [ R13 ] [R13  ] [ R14] [ R88 ] [R 13] [   R13] R13 \n\n[ R13 ](https://example.invalid) `[ R13 ]`";
  const html=renderToStaticMarkup(createElement(AnswerEvidence,{
    receipt,owner:"a",project:"p",answer:text,open:()=>{},children:createElement(Source,{text}),
  }));
  assert.equal(html.match(/data-testid="citation-gone"/g)?.length,3);
  assert.equal(html.match(/data-testid="citation-unavailable"/g)?.length,2);
  assert(!html.includes("href="));
  assert.match(html,/<code>\[ R13 \]<\/code>/);
  assert(html.includes("记下来"));
});

test("visible receipt states distinguish an external observation and unreferenced confirmed records",()=>{
  const render=(text:string,refs:LocalEvidence[])=>renderToStaticMarkup(createElement(AnswerEvidence,{
    receipt:{...receipt,refs},owner:"a",project:"p",answer:text,open:()=>{},children:createElement(Source,{text}),
  }));
  const observed:LocalEvidence={kind:"external",ref:"R21",digest:"x",observedAt:1,asOf:"2026-12-03",record:"snapshot"};
  const confirmed:LocalEvidence={...observed,kind:"decision",ref:"R22",record:"actual",status:"confirmed"};
  const mixed=render("已知 [R21]",[observed,confirmed]);
  assert.match(mixed,/外部信息 · 2026-12-03/);
  assert.match(mixed,/现在的情况可能不同/);
  assert.match(mixed,/参考了 2 条记忆 · 回答引用了 1 条/);
  assert.match(mixed,/记下来/);
  assert(!mixed.includes("确认采用"));
  assert.match(render("已有 [R22]",[confirmed]),/已确认.*记下来/);
  assert.match(render("未知",[file]),/回答没有引用/);
  const conflict=render("有两份 [R22] [R23]",[{...confirmed,conflict:true},{...confirmed,ref:"R23",conflict:true},observed]);
  assert.equal(conflict.match(/决定有冲突/g)?.length,2);
  assert.match(conflict,/查看全部 3 条/);
  assert(!conflict.includes("确认采用"));
});

test("the aggregate replay requires real visible identifiers, with the same GFM and math rules",async()=>{
  const {renderedEvidence}=await import("./fixtures/rendered-evidence");
  const parse=(text:string)=>renderedEvidence(text,["R13","R17"]);
  assert.deepEqual(parse("正文 [ R13 ] [R13] [  R17 ]"),{used:["R13","R17"],missing:0});
  assert.deepEqual(parse("`[R13]` ~~[R17]~~\n\n```\n[R13]\n```\n\n$$[R17]$$"),{used:[],missing:0});
  assert.deepEqual(parse("[R17](https://example.invalid) [R0] [R90] [R13]"),{used:["R13"],missing:3});
  assert.deepEqual(parse("出发地 | 归宿\n---|---\n甲|乙 [ R13 ]"),{used:["R13"],missing:0});
});
