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
  assert.equal(html.match(/data-testid="citation"/g)?.length,3);
  assert.equal(html.match(/data-testid="citation-unavailable"/g)?.length,3);
  assert.equal(html.match(/依据 1 · 项目原文/g)?.length,2);
  assert.match(html,/依据 2 · 已提供 2 条/);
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
