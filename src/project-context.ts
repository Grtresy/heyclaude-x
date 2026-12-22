// Optional protocol-v2 fields. These are data, not commands, grants, tool permissions or system messages.
export const PROJECT_TOOLS=["project_list_sources","project_search","project_read_source","project_overview"] as const;
export type ProjectTool=typeof PROJECT_TOOLS[number];
export function isProjectTool(name:unknown):name is ProjectTool {
  return typeof name==="string" && PROJECT_TOOLS.some(n=>n===name);
}
export type DisplayPreferences={
  language?:"zh-CN"|"en"|"auto";
  detail?:"brief"|"normal"|"detailed";
  format?:"plain"|"sections"|"bullets";
};
export const BRIEF_SECTIONS=["goal","stage","done","next","open","constraint","decision","change","resource","people"] as const;
export type BriefSection=typeof BRIEF_SECTIONS[number];
export const isBriefSection=(v:unknown):v is BriefSection=>BRIEF_SECTIONS.some(s=>v===s);
export type EvidenceKind="file"|"decision"|"user"|"assistant"|"external";
export type EvidenceItem={
  ref:string;kind:EvidenceKind;excerpt:string;
  name?:string;locator?:string;version?:string;asOf?:string;
  status?:"proposal"|"confirmed"|"superseded";
  limited?:boolean;conflict?:boolean;previous?:string;
};
export const BRIEF_VIEWS=["brief","decisions","history","changes"] as const;
export type BriefView=typeof BRIEF_VIEWS[number];
export type BriefItem=EvidenceItem&{section:BriefSection|"history";recordedOn?:string;replaces?:string};
export type ProjectOverview={items:BriefItem[];partial:boolean};
export const MAX_OVERVIEW=3584;
export const MEMORY_VIEWS=["topics","events","basis"] as const;
export type MemoryView=typeof MEMORY_VIEWS[number];
export const isMemoryView=(v:unknown):v is MemoryView=>MEMORY_VIEWS.some(s=>v===s);
export type MemoryRow={
  ref:string;
  kind:"overview"|"topic"|"experience"|"event"|"recent"|"declaration"|"source";
  title:string;
  excerpt:string;
  state:"requirement"|"proposal"|"observation"|"success"|"failure"|"unverified"|"superseded";
  role?:"user"|"assistant"|"tool"|"file"|"declaration";
  asOf?:string;
  conflict?:boolean;
};
export type ProjectMemory={items:MemoryRow[];partial:boolean;preferences?:string[]};
export const MAX_MEMORY=3584;
export type ProjectContext={
  overview?:ProjectOverview;
  overviewRead?:true;
  personal?:string[];
  memoryV2?:ProjectMemory;
  memoryV2Read?:true;
  items:EvidenceItem[];
  coverage?:"partial"|"complete"|"unavailable";
  preferences?:DisplayPreferences;
  changed?:boolean;
};
export const MAX_CONTEXT=8192;
export const MAX_EVIDENCE=2048;
export const MAX_PROJECT_RESULT=8192;
// Shared hint and desktop enforcement. The server never issues a read grant.
export const PROJECT_READ_BATCH=6;
/** Reserve space in a requested original's page for the enclosing response metadata. */
export const MAX_MEMORY_BASIS=MAX_PROJECT_RESULT-112;
export const refValid=(ref:unknown):ref is string=>typeof ref==="string" && /^R[1-9][0-9]{0,9}$/.test(ref);
export const grantValid=(grant:unknown):grant is string=>typeof grant==="string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(grant);
const object=(x:unknown,keys:string[]):x is Record<string,unknown>=>
  !!x && typeof x==="object" && !Array.isArray(x) && Object.keys(x).every(k=>keys.includes(k));
const optional=(s:unknown,options:string[])=>s===undefined||typeof s==="string"&&options.includes(s);
const validString=(s:unknown,n:number):s is string=>typeof s==="string" && s.length<=n && !!s.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\ufffd]|\p{Surrogate}/u.test(s);
const validDay=(s:unknown)=>{
  if(typeof s!=="string"||!/^\d{4}-\d\d-\d\d$/.test(s))return false;
  const t=Date.parse(s);
  return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===s;
};
const validMemoryTime=(s:unknown)=>{
  if(validDay(s))return true;
  if(typeof s!=="string"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s))return false;
  const at=Date.parse(s);
  return Number.isFinite(at)&&new Date(at).toISOString()===s;
};
const fits=(value:unknown,limit:number)=>new TextEncoder().encode(JSON.stringify(value)).byteLength<=limit;
export function validPreferences(v:unknown):v is DisplayPreferences {
  return object(v,["language","detail","format"]) && optional(v.language,["zh-CN","en","auto"]) &&
    optional(v.detail,["brief","normal","detailed"]) && optional(v.format,["plain","sections","bullets"]);
}
function evidence(i:unknown,refs:Set<string>):i is EvidenceItem {
  if(!object(i,["ref","kind","excerpt","name","locator","version","asOf","status","limited","conflict","previous"]) ||
      !refValid(i.ref) || refs.has(i.ref) || !validString(i.excerpt,MAX_EVIDENCE) ||
      !i.kind || !optional(i.kind,["file","decision","user","assistant","external"]) ||
      i.name!==undefined && (!validString(i.name,160) || /[\\/\r\n]/.test(i.name)) ||
      i.locator!==undefined && !validString(i.locator,192) ||
      i.version!==undefined && (typeof i.version!=="string" || !/^[a-f0-9]{8,64}$/.test(i.version)) ||
      i.asOf!==undefined&&!validDay(i.asOf) ||
      i.limited!==undefined && typeof i.limited!=="boolean" ||
      i.previous!==undefined&&(!refValid(i.previous)||i.previous===i.ref) ||
      i.conflict!==undefined && typeof i.conflict!=="boolean" ||
      !optional(i.status,["proposal","confirmed","superseded"]) || (i.status!==undefined && i.kind!=="decision") ||
      !fits(i,MAX_EVIDENCE))return false;
  return true;
}
function validBriefItems(rows:unknown,view:BriefView,refs:Set<string>):rows is BriefItem[] {
  if(!Array.isArray(rows)||rows.length>10)return false;
  for(const row of rows) {
    if(!row||typeof row!=="object"||Array.isArray(row))return false;
    const {section,recordedOn,replaces,...item}=row;
    if(!evidence(item,refs)||item.previous!==undefined||!fits(row,MAX_EVIDENCE))return false;
    if(recordedOn!==undefined&&!validDay(recordedOn))return false;
    if(view==="history") {
      if(section!=="history"||!["user","assistant"].includes(item.kind)||!item.asOf||recordedOn!==undefined||replaces!==undefined)return false;
    } else {
      if(!isBriefSection(section)||item.kind==="user"||item.kind==="assistant")return false;
      if(item.kind==="file"&&(!item.version||!item.name||!item.locator||recordedOn||item.limited))return false;
      if(item.kind==="decision"&&(!item.status||!recordedOn)||
         item.kind==="external"&&(!item.asOf||!recordedOn))return false;
      if(view!=="decisions"&&(item.status==="superseded"||item.limited))return false;
      if(replaces!==undefined&&(view!=="decisions"||!refValid(replaces)||item.kind!=="decision"||
        item.status==="proposal"||item.ref===replaces))return false;
    }
    refs.add(item.ref);
  }
  const parents=new Map<string,string>(),retired=new Set<string>();
  for(const row of rows)if(row.replaces!==undefined) {
    if(retired.has(row.replaces)||!rows.some(x=>x.ref===row.replaces&&x.status==="superseded"))return false;
    retired.add(row.replaces);
    parents.set(row.ref,row.replaces);
    let prior=row.replaces;
    while(parents.has(prior)){
      if(prior===row.ref)return false;
      prior=parents.get(prior)!;
    }
  }
  return true;
}

function validMemoryItems(rows:unknown,refs:Set<string>,view?:MemoryView):rows is MemoryRow[] {
  if(!Array.isArray(rows)||rows.length>14)return false;
  const limit=view==="basis"?MAX_MEMORY_BASIS:MAX_EVIDENCE;
  for(const row of rows) {
    if(!object(row,["ref","kind","title","excerpt","state","role","asOf","conflict"])||
      !refValid(row.ref)||refs.has(row.ref)||!validString(row.title,160)||!validString(row.excerpt,limit)||
      !row.kind||!optional(row.kind,["overview","topic","experience","event","recent","declaration","source"])||
      !row.state||!optional(row.state,["requirement","proposal","observation","success","failure","unverified","superseded"])||
      !optional(row.role,["user","assistant","tool","file","declaration"])||
      row.asOf!==undefined&&!validMemoryTime(row.asOf)||row.conflict!==undefined&&typeof row.conflict!=="boolean"||
      !fits(row,limit))return false;
    // A generated summary must never stand in for the requested original.
    if(view==="basis"&&(row.kind!=="source"||row.role===undefined)||
       view==="topics"&&!optional(row.kind,["overview","topic","experience"])||
       view==="events"&&!optional(row.kind,["event","recent","declaration"]))return false;
    refs.add(row.ref);
  }
  return true;
}

export function validContext(v:unknown):v is ProjectContext {
  if(!object(v,["items","coverage","preferences","personal","changed","overview","overviewRead","memoryV2","memoryV2Read"]) || !Array.isArray(v.items) || v.items.length>6 ||
    v.changed!==undefined && typeof v.changed!=="boolean" || v.overviewRead!==undefined&&v.overviewRead!==true ||
    v.memoryV2Read!==undefined&&(v.memoryV2Read!==true||v.overviewRead!==true) ||
    !optional(v.coverage,["partial","complete","unavailable"]) ||
    v.personal!==undefined&&(!Array.isArray(v.personal)||!v.personal.length||v.personal.length>16||
      !v.personal.every(t=>validString(t,180))||!fits(v.personal,2048))||
    v.preferences!==undefined && !validPreferences(v.preferences)) return false;
  const refs=new Set<string>();
  if(v.overview!==undefined&&(!object(v.overview,["items","partial"])||typeof v.overview.partial!=="boolean"||
      !validBriefItems(v.overview.items,"brief",refs)||!fits(v.overview,MAX_OVERVIEW)))return false;
  const memory=v.memoryV2;
  if(memory!==undefined&&(!object(memory,["items","partial","preferences"])||typeof memory.partial!=="boolean"||
      !validMemoryItems(memory.items,refs)||
      memory.preferences!==undefined&&(!Array.isArray(memory.preferences)||memory.preferences.length>6||
        !memory.preferences.every(p=>validString(p,160)))||!fits(memory,MAX_MEMORY)))return false;
  for(const i of v.items) {
    if(!evidence(i,refs))return false;
    refs.add(i.ref);
  }
  return !v.items.some(i=>i.previous&&refs.has(i.previous)) && fits(v,MAX_CONTEXT);
}
export type ReadParams={view?:BriefView|MemoryView;query?:string;ref?:string;type?:"md"|"txt"|"docx"|"pdf";cursor?:string;limit?:number};
const validQuery=(v:unknown)=>validString(v,512)&&!/^(?:[a-zA-Z]:[\\/]|\.{0,2}[\\/]|~[\\/]|file:)/i.test(v.trim());
export function validReadParams(tool:ProjectTool,v:unknown):v is ReadParams {
  if(tool==="project_overview") {
    if(object(v,["view","ref"])&&v.view==="basis")return refValid(v.ref);
    if(!object(v,["view","query"]))return false;
    if(v.view==="topics"||v.view==="events")return v.query===undefined||validQuery(v.query);
    if(v.view===undefined||!optional(v.view,[...BRIEF_VIEWS]))return false;
    if(v.view==="history"||v.view==="decisions")return validQuery(v.query);
    return v.query===undefined;
  }
  const read=tool==="project_read_source",search=tool==="project_search";
  if(!isProjectTool(tool)||!object(v,read?["ref","cursor"]:search?["query","cursor","limit"]:["type","cursor","limit"]) ||
    v.cursor!==undefined&&!grantValid(v.cursor)) return false;
  if(read) return refValid(v.ref);
  if(v.limit!==undefined && (typeof v.limit!=="number" || !Number.isInteger(v.limit) || v.limit<1 || v.limit>(search?10:20)))return false;
  return search ? validQuery(v.query) :
    optional(v.type,["md","txt","docx","pdf"]);
}

/** Only the bounded, structured reply from a local read can become an MCP result. */
export function validProjectReply(tool:ProjectTool,value:unknown,view?:unknown):boolean {
  if(tool==="project_overview") {
    return object(value,["items","coverage","changed","view"]) && value.view!==undefined &&
      (view===undefined||value.view===view)&&
      (value.coverage==="complete"||value.coverage==="partial")&&
      (value.changed===undefined||value.changed===true&&value.coverage==="partial") &&
      (isMemoryView(value.view)?validMemoryItems(value.items,new Set(),value.view):
        optional(value.view,[...BRIEF_VIEWS])&&validBriefItems(value.items,value.view as BriefView,new Set()))&&
      fits(value,MAX_PROJECT_RESULT);
  }
  if(!isProjectTool(tool) || !object(value,["items","coverage","next","method","limit","changed"]) ||
      !Array.isArray(value.items) || value.items.length>(tool==="project_list_sources"?20:tool==="project_search"?10:32) ||
      value.coverage!=="complete" && value.coverage!=="partial" ||
      value.changed!==undefined && (value.changed!==true || value.coverage!=="partial") ||
      value.method!==undefined && !validString(value.method,96) || value.limit!==undefined && typeof value.limit!=="boolean" ||
      value.next!==undefined&&!grantValid(value.next))return false;
  const refs=new Set<string>();
  for(const item of value.items) {
    const list=tool==="project_list_sources";
    if(!object(item,["ref","name","version",...(list?["type","parts","coverage"]:["kind","locator","limited","excerpt"])]) ||
      !refValid(item.ref)||refs.has(item.ref)||!validString(item.name,160)||/[\\/\r\n]/.test(item.name)||
      typeof item.version!=="string"||!/^[0-9a-f]{12}$/.test(item.version))return false;
    refs.add(item.ref);
    if(list) {
      if(item.type===undefined || !optional(item.type,["md","txt","docx","pdf"])||
        typeof item.parts!=="number"||!Number.isSafeInteger(item.parts)||item.parts<1||
        item.coverage!=="ready"&&item.coverage!=="partial")return false;
    } else if(item.kind!=="file"||!validString(item.locator,192)||!validString(item.excerpt,MAX_PROJECT_RESULT)||
        item.limited!==undefined && typeof item.limited!=="boolean" ||
        tool==="project_search"&&!fits(item,MAX_EVIDENCE))return false;
  }
  return fits(value,MAX_PROJECT_RESULT);
}
