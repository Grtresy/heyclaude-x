import type { MemoryModelInput, MemoryModelResult } from "../../../../../../src/memory-model";
import type { MemoryPolicy, MemoryState, Original, PageKind } from "../../../../shared/memory-v2";
import type { Citation } from "../../../../shared/projects";
import type { Authorization } from "../catalog";
import { sha } from "../paths";

export type Origin =
  | { kind:"file"; citation:Citation; locator:string; marks?:string[] }
  | { kind:"session"; session:string; key:string; message:string; turn:string }
  | { kind:"declaration"; statement:string; correction?:true };
/** Only declarations store their own text. Other kinds point into a separately authorized original. */
export type SourceRef = {
  id:string; origin:Origin; digest:string; role:Original["role"]; at:number; outcome?:"success"|"failure"; bytes:number;
  keys?:string[]; // hashes of exact identifiers for bounded lookup before fetching recent turns
};
export type Atom = SourceRef & { text:string };
export type Extraction = { events: {text:string; state:MemoryState; evidence:{id:string;quote:string}[]; review?:boolean}[] };
export type Event = {
  id:string; text:string; state:MemoryState; at:number; sources:string[];
  review:boolean; replaced?:boolean; archived?:boolean;
};
export type Write = {
  op:"write"; id?:string; title:string; kind:PageKind; text:string; state:MemoryState;
  events:string[]; replaces?:string[]; conflict?:boolean; review?:boolean;
};
export type Page = Omit<Write,"op"|"id"> & {
  id:string; version:number; at:number; evidenceAt:number; update?:string; expected?:{id:string;version:number}[];
  /** Locally recorded increment for a proposed edit. Older drafts only carry a warning. */
  increments?:string[];
};
export type Revision = { base:number; changes:(Write|{op:"archive";id:string;events:string[]})[] };
export type MemoryModel = (input:MemoryModelInput, options:{
  signal:AbortSignal; valid:()=>boolean; onSend:()=>void; model:string;
})=>Promise<MemoryModelResult>;

export type Partition = { project:string; owner:string; identity:string; folder?:string };
export const partition = (auth:Authorization):Partition => ({
  project:auth.projectId,owner:auth.owner,identity:auth.destination,
  ...(auth.folder?{folder:sha(JSON.stringify([auth.folder.rel,auth.folder.identity]))}:{}),
});
export const spaceKey = (p:Partition) => sha(JSON.stringify([p.project,p.owner,p.identity,p.folder??""]));
export type Access = {
  auth:Authorization;
  key:string;
  generation:number;
  policy:MemoryPolicy;
  /** Must include the actual catalog, destination, active connection and master switch. */
  current:()=>boolean;
};
export type JobKind = "extract"|"consolidate";
export type Lease = {
  id:string; key:string; kind:JobKind; token:string; generation:number;
  base:number; ids:string[]; attempt:number; until:number; queued:number;
};
export const originKey = (ref:SourceRef) => {
  const o=ref.origin;
  return o.kind==="session"?"s:"+o.key:o.kind==="file"?"f:"+o.citation.id:"d:"+ref.id;
};
export const sourceId = (origin:Origin,digest:string,ordinal=0) => sha(JSON.stringify([
  origin.kind, origin.kind==="session"?[origin.key,origin.message]:
    origin.kind==="file"?[origin.citation.id,ordinal]:null, digest,
]));
/** Match prose after moving a file or changing its heading. Store hashes only, scoped by the exclusions table. */
export function fileMarks(text:string){
  const value=text.normalize("NFKC").toLowerCase();
  const marks=new Set([sha("passage:"+value.trim())]);
  for(const sentence of value.split(/[。！？!?；;\n]/u)) {
    const line=sentence.replace(/\s+/gu,"").replace(/^#+/,"");
    if(line.length>=5)marks.add(sha("fragment:"+line));
  }
  return [...marks];
}
export const validPolicy = (v:MemoryPolicy) => !!v && typeof v==="object" &&
  Object.keys(v).every(k=>["read","contribute","background","share","paused","dailyCalls","model"].includes(k)) &&
  [v.read,v.contribute,v.background,v.share,v.paused].every(b=>typeof b==="boolean") &&
  typeof v.model==="string" && ((!v.background&&!v.model)||/^[a-zA-Z0-9][\w./:-]{0,199}$/.test(v.model)) &&
  Number.isSafeInteger(v.dailyCalls) && v.dailyCalls>=0 && v.dailyCalls<=1000;
