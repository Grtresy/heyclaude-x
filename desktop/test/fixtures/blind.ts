/** Local-only scoring for an independent, pre-registered synthetic corpus. No example records in the repository. */
import {readFileSync} from "node:fs";
import path from "node:path";
import {sha} from "../../src/main/custom/memory/paths";
import type {Format} from "../../src/shared/projects";

export type Source={id:string;project:"a"|"b";title:string;format:Format;body:string};
export type Question={id:string;group:"key"|"phrase"|"format"|"multi"|"insufficient";
  question:string;expected:string[];forbidden:string[];answer:string};
export type Anchor={sid:string;quote:string;start:number;end:number};
export type Labels={anchors:Anchor[];primary:boolean};
export type Corpus={sources:Source[];queries:Question[]};
export type Piece={sid:string;ref?:string;text:string};
export const manifest={
  "SHA256SUMS":"76200072de8ffec5ec5d4b0c1fd6cd671380e7f35f0d5d8b0cb41bc5dde6e63d",
  "heldout.json":"4b5c03da3c8071cc2198e10780f87b519d4c9e04279b61af03b926725b90b292",
  "labels.json":"36486d07454e9c0b8e6bde1c81fd333d5ac6f5aeb967cc9eb3caf690127880b5",
};
export const auditManifest={
  "SHA256SUMS":"4b5482c205d50ce928fa30de3b6f1cfa9f81f17e053453967e690e271fa2e2c5",
  "heldout.json":"9617d2f4b0e01ee37125357d75f323b5fc350c9ef3d48f1ab9384c6e97f89540",
  "labels.json":"23af8cd6b02f2ba5280113b3c36edb0d6ea7ca3acb63b7e942bb3abfc7f9e2eb",
};
export const auditMethods=["oldBasic","oldHybrid","oldHybridTools","basic","vector","hybrid","rerank","basicTools","hybridTools","rerankTools"] as const;
export function requireValid(value:unknown):asserts value {
  if(!value)throw new Error("Invalid evaluation input or unexpected runtime output");
}
export function loadCorpus(directory:string,audit=false){
  const pins=audit?auditManifest:manifest;
  const read=(name:keyof typeof manifest)=>{
    const bytes=readFileSync(path.join(directory,name));
    requireValid(sha(bytes)===pins[name]);
    return bytes.toString();
  };
  read("SHA256SUMS");
  const files=JSON.parse(read("heldout.json")) as Corpus;
  const labels=JSON.parse(read("labels.json")).labels as Record<string,Labels>;
  const lookup=new Map(files.sources.map(s=>[s.id,s]));
  requireValid(lookup.size===480&&files.queries.length===100&&files.queries.filter(q=>labels[q.id].primary).length===10);
  for(const q of files.queries){
    const {anchors}=labels[q.id];
    requireValid(q.forbidden.length===100&&q.forbidden.every(id=>lookup.get(id)?.project==="b"));
    requireValid(anchors.length===q.expected.length&&q.expected.every(sid=>anchors.some(a=>a.sid===sid)));
    for(const a of anchors){
      const source=lookup.get(a.sid);
      requireValid(source?.project==="a"&&Array.from(source.body).slice(a.start,a.end).join("")===a.quote&&a.quote.length);
    }
  }
  return {...files,labels};
}

/** A synthetic page boundary must never become evidence or be stripped to join two unrelated words. */
export function syntheticPassages(text:string,kind:string,paginate:boolean){
  if(kind!=="pdf"||!paginate)return [{part:0,locator:"行 1–"+text.split("\n").length,text}];
  const pages=text.split("\f").map((text,i)=>({text,locator:"第 "+(i+1)+" 页"})).filter(p=>p.text.trim());
  requireValid(pages.length);
  return pages.map((p,part)=>({...p,part}));
}

export const citationPattern=(audit:boolean)=>audit?/\[ {0,2}(R[1-9]\d*) {0,2}\]/g:/\[(R[1-9]\d*)\]/g;

// The actual interval must be covered by a single unambiguous passage, not just by a title or partial snippet.
export function covered(anchor:Anchor,delivered:Piece[],sources:Map<string,Source>) {
  const source=sources.get(anchor.sid);
  requireValid(source?.project==="a");
  const raw=Array.from(source.body);
  requireValid(anchor.quote&&raw.slice(anchor.start,anchor.end).join("")===anchor.quote);
  return delivered.some(piece=>{
    if(piece.sid!==anchor.sid||!piece.text)return false;
    const start=source.body.indexOf(piece.text);
    if(start<0||start!==source.body.lastIndexOf(piece.text))return false;
    const offset=Array.from(source.body.slice(0,start)).length;
    return offset<=anchor.start&&offset+Array.from(piece.text).length>=anchor.end;
  });
}
export function measure(q:Question,label:Labels,sources:Map<string,Source>,passages:Piece[]) {
  requireValid(passages.every(p=>sources.get(p.sid)?.project==="a"&&!q.forbidden.includes(p.sid)));
  const found=label.anchors.filter(anchor=>covered(anchor,passages,sources)).length;
  return {found,total:label.anchors.length,complete:!!found&&found===label.anchors.length};
}

export type Plan={search:string[];read:string[]};
export function parsePlan(output:string,refs:Set<string>):Plan|undefined {
  let plan:Plan;
  try{plan=JSON.parse(output);}catch{return;}
  if(!plan||Object.keys(plan).length!==2||!Array.isArray(plan.search)||!Array.isArray(plan.read)||
    plan.search.length>2||plan.read.length>2||plan.search.some(q=>typeof q!=="string"||!q.trim()||q.length>120)||
    plan.read.some(ref=>!refs.has(ref)))return;
  return {search:[...new Set(plan.search)],read:[...new Set(plan.read)]};
}
