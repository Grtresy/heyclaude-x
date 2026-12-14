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
export function requireValid(value:unknown):asserts value {
  if(!value)throw new Error("Invalid evaluation input or unexpected runtime output");
}
export function loadCorpus(directory:string){
  const read=(name:keyof typeof manifest)=>{
    const bytes=readFileSync(path.join(directory,name));
    requireValid(sha(bytes)===manifest[name]);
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

// The corpus has one passage per file. Requiring the actual interval prevents credit for titles or partial snippets.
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
