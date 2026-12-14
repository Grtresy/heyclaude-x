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
  const block:TurnBlock={key:"a",settled:true,entries:[user]};
  assert.equal(delivered(block)?.id,"m");
  assert(!delivered({...block,settled:false}));
  assert(!delivered({...block,entries:[user,user]}));
  assert(!delivered({...block,entries:[{...user,item:{...user.item,delivery:"unconfirmed"}}]}));
  assert(!delivered({...block,entries:[{...user,item:{...user.item,id:"elsewhere"}}]}));
});
