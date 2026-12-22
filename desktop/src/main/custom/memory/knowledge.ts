import {projectLabel} from "../../../../../src/project-label";
import {isDeepStrictEqual} from "node:util";
import { randomUUID } from "node:crypto";
import { BRIEF_SECTIONS, type BriefSection, isBriefSection, validPreferences, type DisplayPreferences } from "../../../../../src/project-context";
import { briefLabels } from "../../../shared/knowledge";
import type {
  Decision, DecisionInput, DecisionRequest, Decisions, DecisionView, MemoryOptions, MemorySettings, Support,
} from "../../../shared/knowledge";
import type { Citation } from "../../../shared/projects";
import { uuid } from "../chat-workspaces";
import type { Authorization } from "./catalog";
import { lineBasis,projectPhase } from "./outline";
import { Ledger } from "./ledger";
import { bigrams, matchesKeys, exactKeys, exactPassage, normalize } from "./lexical";
import { unsafeText } from "./parse";
import { sha } from "./paths";
import { concepts } from "./retrieval";
import type { Projects } from "./service";
import type { Supplement } from "./turn";

type SourceLibrary=Pick<Projects,"catalog"|"read"|"validate"|"authorize">;
type RecordRow={project:string;entry:Decision};
type LibraryData={
  schema:1;revision:number;options:MemoryOptions;withoutPreferences:string[];withoutOverview?:string[];
  data:RecordRow[];suppressed:{project:string;digest:string}[];requests:string[];
};
const initial:LibraryData={
  schema:1,revision:0,
  options:{enabled:true,preferences:{},history:false,extract:false,background:false},
  withoutPreferences:[],data:[],suppressed:[],requests:[],
};
const changed=()=>new Error("记录或依据已变化，请刷新后重新核对");
const invalid=()=>new Error("请检查条目状态、依据、日期和内容");
const digestValid=(s:unknown)=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const referenceValid=(c:Citation)=>!!c && typeof c.id==="string" && /^[a-f0-9]{32}$/.test(c.id) &&
  digestValid(c.version) && Number.isSafeInteger(c.part) && c.part>=0 && c.part<20_000;
export const dayValid=(s:string)=>typeof s==="string" && /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
const topicKey=(s:string)=>normalize(s.trim()).replace(/\s+/g," ");
export const plain=(s:string,max:number)=>typeof s==="string" && !!s.trim() && [...s].length<=max &&
  !unsafeText(s) && !/(?:\/(?:Users|home|private|var|root|Volumes|mnt|media|tmp|opt|srv|data|etc)\/|~[\\/]|file:\/\/|(?<![a-z])[a-z]:[\\/]|\\{2}[^\\]+\\)|\p{Surrogate}/iu.test(s);
const validAliases=(v:unknown):v is string[]=>Array.isArray(v)&&v.length>0&&v.length<=5&&
  v.every(a=>plain(a,24)&&[...a.trim()].length>=2&&a===a.trim()&&!exactKeys(a).length&&
    /^[\p{L}\p{N}][\p{L}\p{N} ·.'’_-]*[\p{L}\p{N}]$/u.test(a))&&new Set(v.map(topicKey)).size===v.length;
function aliasFor(r:Decision,question:string) {
  if(!r.aliases?.length||exactKeys(question).length)return;
  const q=topicKey(question);
  return r.aliases.find(a=>{
    const alias=topicKey(a);
    for(let at=q.indexOf(alias);at>=0;at=q.indexOf(alias,at+1)) {
      if(/^[a-z0-9]/.test(alias)&&/[a-z0-9_-]/.test(q[at-1]??""))continue;
      if(/[a-z0-9]$/.test(alias)&&/[a-z0-9_-]/.test(q[at+alias.length]??""))continue;
      return true;
    }
    return false;
  });
}
const optionsValid=(p:MemoryOptions)=>!!p && [p.enabled,p.history,p.extract,p.background].every(v=>typeof v==="boolean")
  && validPreferences(p.preferences) && Object.keys(p).every(k=>["enabled","history","preferences","extract","background"].includes(k));
function validate(d:LibraryData) {
  if(!optionsValid(d.options) || !d.withoutPreferences.every(uuid) || d.withoutOverview!==undefined&&!d.withoutOverview.every(uuid) || !d.requests.every(digestValid) ||
      !d.suppressed.every(r=>uuid(r.project)&&digestValid(r.digest)))throw invalid();
  const ids=new Map<string,string>(),replaced=new Set<string>();
  for(const {entry:e,project} of d.data) {
    if(!uuid(project) || !uuid(e.id) || ids.has(e.id) || typeof e.enabled!=="boolean" ||
      !plain(e.statement,500) || e.topic!==undefined && !plain(e.topic,64) || e.asOf!==undefined&&!dayValid(e.asOf) ||
      e.aliases!==undefined&&(!validAliases(e.aliases)||e.kind!=="decision") ||
      e.section!==undefined&&(!isBriefSection(e.section)||e.kind!=="decision") ||
      !["decision","external"].includes(e.kind) || !["proposal","confirmed","superseded"].includes(e.status) ||
      e.historyIncomplete!==undefined && (e.historyIncomplete!==true || !!e.supersedes || e.kind!=="decision" || e.status==="proposal") ||
      e.kind==="external" && (!e.asOf || e.status!=="proposal" || e.support || e.supersedes) ||
      !Number.isSafeInteger(e.recordedAt) || e.status==="confirmed" && !Number.isSafeInteger(e.confirmedAt) ||
      e.support && (!referenceValid(e.support.citation)|| !digestValid(e.support.quoteHash) ||
        e.support.lineHash!==undefined&&!digestValid(e.support.lineHash) ||
        typeof e.support.locator!=="string" || typeof e.support.name!=="string"))throw invalid();
    if(e.supersedes) {
      if(ids.get(e.supersedes)!==project || replaced.has(e.supersedes))throw invalid();
      replaced.add(e.supersedes);
    }
    ids.set(e.id,project);
  }
  if(d.data.some(r=>replaced.has(r.entry.id)&&r.entry.status!=="superseded"))throw invalid();
}

/** Compile once per lookup. Nothing about the query survives the turn. */
export function prepareRelevance(query:string) {
  const q=normalize(query.trim()),keys=exactKeys(query);
  if(!q)return {keys,score:()=>0};
  const terms=new Set([...bigrams(q),...(q.match(/[a-z0-9_-]{2,}/g)??[])]);
  const groups=concepts(q);
  const score=(body:string)=>{
    if(!matchesKeys(keys,body))return 0;
    const text=normalize(body);
    if(text.includes(q))return 20;
    let value=0;
    for(const term of terms)if(text.includes(term))value+=2;
    for(const group of groups)if(group.some(w=>text.includes(w)))value+=3;
    return value;
  };
  return {keys,score};
}

export const relevance=(query:string,body:string)=>prepareRelevance(query).score(body);

const hasTopic=(r:Decision)=>!!r.topic||r.section==="stage";
const topicOf=(r:Decision)=>{
  if(!r.topic&&r.section==="stage")return projectPhase;
  const ids=exactKeys(r.statement);
  return JSON.stringify([r.section??"decision",topicKey(r.topic??""),(ids.length?ids:exactKeys(r.topic??"")).sort()]);
};
const sameAdoption=(a:Decision,b:Decision)=>a.enabled&&a.status===b.status&&a.kind===b.kind&&
  (a.section??"decision")===(b.section??"decision")&&a.statement===b.statement&&a.topic===b.topic&&isDeepStrictEqual(a.aliases,b.aliases)&&a.asOf===b.asOf&&isDeepStrictEqual(a.support,b.support);
function conflicts(records:DecisionView[]) {
  const keys=new Map<string,Set<string>>();
  for(const r of records) if(r.enabled && !r.stale && r.status==="confirmed" && hasTopic(r)) {
    const k=topicOf(r);
    const statements=keys.get(k)??new Set<string>();
    statements.add(r.statement);
    keys.set(k,statements);
  }
  return records.map(r=>({...r,conflict:!!(r.enabled&&!r.stale&&r.status==="confirmed"&&hasTopic(r)&&(keys.get(topicOf(r))?.size??0)>1)}));
}

function supplement(d:DecisionView,alias?:string,inline=false):Supplement {
  const purpose=d.section==="open"?"待定事项，未获批准":d.section==="next"?"下一步，尚未完成":
    d.section&&d.section!=="decision"?briefLabels[d.section]:"";
  const excerpt=(inline&&purpose?"【"+purpose+"】":"")+(d.topic?"【"+d.topic+"】":"")+(alias?"〔别名 "+alias+"〕":"")+d.statement;
  return {
    item:{kind:d.kind,excerpt,asOf:d.asOf,status:d.kind==="decision"?d.status:undefined,
      conflict:d.conflict||undefined,locator:d.support?.locator,
      name:d.support?projectLabel(d.support.name.split("/").at(-1)!,80):undefined,version:d.support?.citation.version.slice(0,12)},
    local:{kind:d.kind,...(d.section?{section:d.section}:{}),record:d.id,citation:d.support?.citation,locator:d.support?.locator,
      observedAt:d.confirmedAt??d.recordedAt,digest:sha(excerpt)},
  };
}

export type BriefRecord=Supplement & {section:BriefSection;supersedes?:string;dispute?:string;recordedAt?:number};
export type BriefScope=Authorization|{local:string};
const sectionOf=(d:Decision):BriefSection=>d.section??(d.kind==="external"?"resource":"decision");

export class Knowledge {
  private ledger:Ledger<LibraryData>;
  constructor(private db:SourceLibrary,private changed:(project:string)=>void=()=>{},write?:ConstructorParameters<typeof Ledger<LibraryData>>[4]) {
    this.ledger=new Ledger(db.catalog.home,"knowledge",initial,validate,write);
  }
  readRevision(project?:string){return this.ledger.readRevision(project);}
  get revision(){return this.ledger.current.revision;}
  valid(revision:number){return this.ledger.matches(revision);}
  private assert(revision:number){if(!this.valid(revision))throw changed();}
  settings(project?:string):MemorySettings {
    const d=this.ledger.current;
    if(project!==undefined)this.db.catalog.get(project,true);
    return {...structuredClone(d.options),revision:d.revision,projectPreferences:!project||!d.withoutPreferences.includes(project),
      ...(project?{projectOverview:!d.withoutOverview?.includes(project)}:{})};
  }
  saveSettings(revision:number,options:MemoryOptions,project?:string,preferences?:boolean,overview?:boolean) {
    this.assert(revision);
    if(!optionsValid(options)||overview!==undefined&&(!project||typeof overview!=="boolean"))throw invalid();
    if(project!==undefined) {
      this.db.catalog.get(project,true);
      if(typeof preferences!=="boolean")throw invalid();
    }
    const local=project&&isDeepStrictEqual(this.ledger.current.options,options)?project:undefined;
    this.ledger.change(d=>{
      d.options=structuredClone(options);
      if(project) {
        d.withoutPreferences=d.withoutPreferences.filter(p=>p!==project);
        if(!preferences)d.withoutPreferences.push(project);
        if(overview!==undefined) {
          d.withoutOverview=(d.withoutOverview??[]).filter(p=>p!==project);
          if(!overview)d.withoutOverview.push(project);
        }
      }
    },true,local?[local]:undefined);
    this.changed(local??"");
  }
  preferences(project?:string):DisplayPreferences|undefined {
    const s=this.settings(project);
    if(s.enabled && s.projectPreferences && Object.keys(s.preferences).length)return s.preferences;
  }
  suppressed(project:string,digest:string) {
    return this.ledger.current.suppressed.some(r=>r.project===project&&r.digest===digest);
  }
  reviewed(project:string,tag:string,text:string) {
    return this.suppressed(project,tag)||this.suppressed(project,sha(normalize(text)))||this.suppressed(project,sha(topicKey(text)))||
      this.ledger.current.data.some(d=>d.project===project&&topicKey(d.entry.statement)===topicKey(text));
  }
  /** Only called synchronously after the originating conversation was rechecked. No authority to confirm or replace. */
  review(project:string,tag:string,edit?:{statement:string;topic?:string}) {
    this.db.catalog.get(project);
    const {enabled,history,extract}=this.settings(project);
    if(!enabled||!history||!extract||!digestValid(tag)||this.suppressed(project,tag))throw changed();
    if(edit&&(!plain(edit.statement,500)||edit.topic!==undefined&&!plain(edit.topic,64)||
       this.reviewed(project,tag,edit.statement)))throw invalid();
    this.ledger.change(d=>{
      if(edit)d.data.push({project,entry:{id:randomUUID(),kind:"decision",status:"proposal",
        statement:edit.statement.trim(),topic:edit.topic?.trim()||undefined,enabled:true,recordedAt:Date.now()}});
      d.suppressed.push({project,digest:tag});
    },true,edit?[project]:[]);
    if(edit)this.changed(project);
  }
  detachSources(ids:Set<string>){
    if(!this.ledger.current.data.some(r=>ids.has(r.project)&&r.entry.support))return;
    this.ledger.change(d=>{
      for(const row of d.data)if(ids.has(row.project))delete row.entry.support;
    },false,[...ids]);
  }

  candidates(project:string){
    this.db.catalog.get(project);
    return this.ledger.current.data.filter(r=>r.project===project&&r.entry.enabled&&
      !r.entry.support&&r.entry.status!=="superseded").map(r=>structuredClone(r.entry));
  }

  private forgetEntry(d:LibraryData,project:string,target:Decision){
    d.data=d.data.filter(r=>r.entry.id!==target.id);
    for(const r of d.data)if(r.entry.supersedes===target.id){
      delete r.entry.supersedes;
      r.entry.historyIncomplete=true;
    }
    for(const digest of new Set([sha(normalize(target.statement)),sha(topicKey(target.statement)),target.support?.quoteHash,target.support?.lineHash])){
      if(digest&&!d.suppressed.some(r=>r.project===project&&r.digest===digest))d.suppressed.push({project,digest});
    }
  }

  // Only unbound local edits. No awaits between scope checks and the single ledger commit.
  applyLocal(project:string,revision:number,actions:({op:"add";data:DecisionInput}|{op:"forget";id:string})[],reviewTag?:string){
    this.assert(revision);
    this.db.catalog.get(project);
    if(!this.settings().enabled||(!actions.length&&!reviewTag))throw invalid();
    const now=Date.now();
    let saved=0;
    this.ledger.change(d=>{
      if(reviewTag){
        if(!digestValid(reviewTag)||this.suppressed(project,reviewTag))throw changed();
        d.suppressed.push({project,digest:reviewTag});
      }
      for(const action of actions){
        const id=action.op==="forget"?action.id:action.data.supersedes;
        const old=id&&d.data.find(r=>r.project===project&&r.entry.id===id)?.entry;
        if(action.op==="forget"){
          if(!old)throw changed();
          this.forgetEntry(d,project,old);
        }else{
          const data=action.data;
          if(data.citation||!plain(data.statement,500)||!["confirmed","proposal"].includes(data.status))throw invalid();
          const entry:Decision={...data,kind:data.kind??"decision",id:randomUUID(),enabled:true,
            statement:data.statement.trim(),recordedAt:now,confirmedAt:data.status==="confirmed"?now:undefined};
          if(id!==undefined){
            if(!old||old.kind!=="decision"||old.status!=="confirmed"||!old.enabled||entry.status!=="confirmed")throw changed();
            old.status="superseded";
          }else if(d.data.some(r=>r.project===project&&sameAdoption(r.entry,entry)))continue;
          d.data.push({project,entry});
        }
        saved++;
      }
    },actions.some(a=>a.op==="forget"),[project]);
    this.changed(project);
    return {saved,revision:this.revision};
  }

  remove(project:string) {
    this.ledger.change(d=>{
      d.withoutPreferences=d.withoutPreferences.filter(p=>p!==project);
      if(d.withoutOverview)d.withoutOverview=d.withoutOverview.filter(p=>p!==project);
      d.data=d.data.filter(row=>row.project!==project);
      d.suppressed=d.suppressed.filter(row=>row.project!==project);
    },true,[project]);
    this.changed(project);
  }
  private async support(project:string,c:Citation,folder?:string,data?:DecisionInput):Promise<Support> {
    if(!referenceValid(c))throw invalid();
    const citation={id:c.id,version:c.version,part:c.part};
    const {source,passages}=await this.db.read(project,citation,1,folder);
    const p=passages[0];
    if(!p || p.part!==c.part || source.version!==c.version || source.id!==c.id || unsafeText(p.text))throw changed();
    const lineHash=data?lineBasis(c.id,p.text,data.section??"decision",data.statement,p.heading):undefined;
    return {citation,name:source.name,locator:p.locator,quoteHash:sha(p.text),...(lineHash?{lineHash}:{})};
  }
  private async check(project:string,support:Support,folder?:string) {
    const current=await this.support(project,support.citation,folder);
    if(current.quoteHash!==support.quoteHash || current.name!==support.name || current.locator!==support.locator)throw changed();
  }

  private async create(project:string,data:DecisionInput):Promise<Decision> {
    if(!data || data.aliases!==undefined&&(!validAliases(data.aliases)||data.kind==="external") ||
        data.section!==undefined&&(!isBriefSection(data.section)||data.kind==="external") || !plain(data.statement,500) || !["proposal","confirmed"].includes(data.status) ||
        data.supersedes!==undefined && (!uuid(data.supersedes) || data.status!=="confirmed"))throw invalid();
    const now=Date.now();
    return {
      id:randomUUID(),kind:data.kind??"decision",status:data.status,enabled:true,statement:data.statement.trim(),
      section:data.section,aliases:data.aliases&&[...data.aliases],topic:data.topic?.trim()||undefined,asOf:data.asOf||undefined,recordedAt:now,
      confirmedAt:data.status==="confirmed"?now:undefined,supersedes:data.supersedes,
      support:data.citation!==undefined?await this.support(project,data.citation,undefined,data):undefined,
    };
  }

  async update(input:DecisionRequest,exclude?:(project:string,file:string)=>Promise<void>) {
    const {revision,project,request,action}=input;
    if(!uuid(request)||!uuid(project)||!action)throw invalid();
    const transaction=sha(JSON.stringify([project,request,revision,action]));
    if(this.ledger.current.requests.includes(transaction))return;
    this.assert(revision);
    const scope=this.db.catalog.get(project,true);
    const epoch=scope.epoch;
    const added=action.op==="add"?await this.create(project,action.data):undefined;
    const existingId=action.op==="add"?added?.supersedes:action.id;
    const old=this.ledger.current.data.find(d=>d.entry.id===existingId&&d.project===project)?.entry;
    if((action.op!=="add"||existingId!==undefined) && !old)throw changed();
    const forgetFile=action.op==="forget"&&action.excludeSource;
    if(forgetFile!==undefined&&typeof forgetFile!=="boolean")throw invalid();
    if(forgetFile) {
      // Only the checked ledger can name this path, even when its original bytes are no longer readable.
      if(!old?.support||!exclude)throw invalid();
      const name=old.support.name;
      await exclude(project,name);
      if(!this.db.catalog.get(project,true).excluded.includes(name))throw changed();
    }
    const restrictive=action.op==="forget" || action.op==="toggle" && action.enabled===false;
    if(!restrictive) {
      this.db.catalog.get(project);
      let support=added?.support;
      if(action.op!=="add" && old?.support){
        await this.check(project,old.support);
        support=old.support;
      }
      if(support)await this.db.validate(project,[support.citation]);
    }
    // Both an identical, concurrently retried request and a conflicting replacement can finish here.
    if(this.ledger.current.requests.includes(transaction))return;
    this.assert(revision);
    if(!forgetFile&&epoch!==this.db.catalog.get(project,restrictive).epoch)throw changed();
    const duplicate=(item:Decision)=>this.ledger.current.data.some(row=>
      row.project===project&&row.entry.id!==item.id&&sameAdoption(row.entry,item));
    if(added&&!added.supersedes&&duplicate(added))return;
    if(action.op==="confirm"&&old&&duplicate({...old,status:"confirmed"}))
      throw new Error("本项目已有相同的已确认记录，请核对后处理这条提议。");
    this.ledger.change(d=>{
      const target=d.data.find(r=>r.project===project&&r.entry.id===existingId)?.entry;
      if(added) {
        if(target) {
          if(target.status!=="confirmed" || target.kind!=="decision" || !target.enabled)throw changed();
          target.status="superseded";
        }
        d.data.push({project,entry:added});
      } else if(target) {
        switch(action.op) {
          case "forget": {
            this.forgetEntry(d,project,target);
            break;
          }
          case "toggle": {
            if(typeof action.enabled!=="boolean")throw invalid();
            target.enabled=action.enabled;
            break;
          }
          case "confirm": {
            if(!target.enabled || target.kind!=="decision" || target.status!=="proposal")throw changed();
            target.status="confirmed";
            target.confirmedAt=Date.now();
            break;
          }
          default:throw invalid();
        }
      } else throw changed();
      d.requests=[...d.requests.slice(-127),transaction];
    },restrictive,[project]);
    this.changed(project);
  }

  async list(project:string):Promise<Decisions> {
    const epoch=this.db.catalog.get(project,true).epoch;
    const revision=this.readRevision(project),{data}=this.ledger.current;
    const rows:DecisionView[]=[];
    const selected=data.filter(row=>row.project===project);
    for(let i=0;i<selected.length;i+=4){
      if(this.readRevision(project)!==revision)throw changed();
      rows.push(...await Promise.all(selected.slice(i,i+4).map(async row=>{
        const d=structuredClone(row.entry);
        let stale=false;
        if(d.support) {
          try {await this.check(project,d.support);}
          catch {stale=true;}
        }
        return {...d,stale};
      })));
    }
    if(this.readRevision(project)!==revision)throw changed();
    if(epoch!==this.db.catalog.get(project,true).epoch)throw changed();
    return {revision:this.revision,records:conflicts(rows).reverse()};
  }

  /** Only enabled in-scope records participate in selection, conflict detection and ordering. */
  async overview(scope:BriefScope,recent=false) {
    const auth="local" in scope?undefined:scope;
    const project="local" in scope?scope.local:scope.projectId,folder=auth?.folder?.rel;
    const revision=this.readRevision(project),epoch=this.db.catalog.get(project).epoch;
    const verify=()=>{
      if(auth)this.db.authorize(auth);
      const settings=this.settings(project);
      if(!settings.enabled||!settings.projectOverview||this.db.catalog.get(project).epoch!==epoch||
         revision!==this.readRevision(project))throw changed();
    };
    verify();
    const eligible=this.ledger.current.data.filter(r=>r.project===project).map(r=>r.entry)
      .filter(d=>!folder||d.support?.name.startsWith(folder+"/"));
    // Retired or disabled source passages must not silently become automatic file suggestions.
    const retired=eligible.filter(d=>!d.enabled||d.status==="superseded");
    const hidden=new Set(retired.flatMap(d=>d.support?.lineHash?[d.support.lineHash]:[]));
    const uncertain=new Set(retired.flatMap(d=>d.support&&!d.support.lineHash?[d.support.citation.id+":"+sectionOf(d)]:[]));
    const current=eligible.filter(d=>d.enabled&&d.status!=="superseded");
    const when=(d:Decision)=>d.confirmedAt??d.recordedAt;
    const sorted=current.reverse().sort((a,b)=>
      (!recent&&Number(b.status==="confirmed")-Number(a.status==="confirmed"))||when(b)-when(a));
    const priority=recent?sorted:BRIEF_SECTIONS.flatMap(key=>sorted.filter(d=>sectionOf(d)===key).slice(0,1));
    const related=new Set(priority.slice(0,10).map(d=>hasTopic(d)&&topicOf(d)).filter(Boolean));
    const peers=sorted.filter(d=>d.status==="confirmed"&&hasTopic(d)&&related.has(topicOf(d)));
    const candidates=[...new Set([...priority.slice(0,10),...peers,...sorted])];
    const rows:DecisionView[]=[],dependencies:Citation[]=[];
    let stale=false;
    for(const d of candidates.slice(0,20)) {
      if(d.support) {
        verify();
        try {await this.check(project,d.support,folder);}
        catch {stale=true;continue;}
        dependencies.push(d.support.citation);
      }
      rows.push(d);
    }
    verify();
    const unverified=new Set(candidates.slice(20).filter(d=>d.status==="confirmed"&&hasTopic(d)).map(topicOf));
    const records=conflicts(rows).map((d):BriefRecord=>{
      if(hasTopic(d)&&unverified.has(topicOf(d)))d.conflict=true;
      return {...supplement(d),section:sectionOf(d),recordedAt:d.recordedAt,supersedes:d.supersedes,dispute:hasTopic(d)?topicOf(d):undefined};
    });
    return {records,dependencies,hidden,uncertain,verify,changed:stale,partial:stale||candidates.length>20};
  }

  /** A superseded name can locate a current answer, but never grants access to its successor. */
  async select(a:Authorization,question:string,trace=false):Promise<{
    records:BriefRecord[];changed:boolean;partial?:boolean;dependencies?:Citation[];
  }> {
    this.db.authorize(a);
    const revision=this.readRevision(a.projectId),{data,options}=this.ledger.current;
    if(!options.enabled)return {records:[],changed:false};
    const project=a.projectId,folder=a.folder?.rel;
    const history=trace||/之前|为何|为什么|原来|当时|历史|曾经|变更|旧版|原先|最初|原定|起初|原因|缘由|怎么改|如何改|怎么定的|如何决定|\b(?:previous(?:ly)?|earlier|why|initially|originally|reasons? for|history of|how did)\b/i.test(question);
    const visible=data.filter(row=>row.project===project && row.entry.enabled).map(r=>r.entry)
      .filter(r=>!folder || r.support?.name.startsWith(folder+"/"))
      .filter(r=>exactPassage(question,r.statement,r.topic??null,""));
    const ordered=visible.map(r=>({r,value:aliasFor(r,question)?18:relevance(question,(r.topic??"")+" "+r.statement)}))
      .filter(h=>h.value>0).sort((a,b)=>b.value-a.value || b.r.recordedAt-a.r.recordedAt);
    const verify=()=>{
      if(this.readRevision(project)!==revision)throw changed();
      this.db.authorize(a);
    };
    const {rows,stale,partial,dependencies}=await relatedDecisions(visible,ordered.map(x=>x.r),history,async support=>{
      verify();
      await this.check(project,support,folder);
    });
    verify();
    return {
      changed:stale,partial,dependencies,
      records:rows.slice(0,trace?10:3).map(d=>{
        const alias=aliasFor(d,question);
        return {...supplement(d,alias,!trace),section:sectionOf(d),recordedAt:d.recordedAt,supersedes:d.supersedes,viaAlias:!!alias};
      }),
    };
  }
}

/** The ledger enforces acyclic, one-to-one explicit replacements. Never walk the unfiltered ledger. */
async function relatedDecisions(visible:Decision[],hits:Decision[],history:boolean,check:(support:Support)=>Promise<void>) {
  const byId=new Map(visible.map(d=>[d.id,d]));
  const next=new Map(visible.filter(d=>d.supersedes).map(d=>[d.supersedes,d]));
  const checked=new Map<Decision,boolean>(),found=new Set<Decision>();
  const dependencies:Citation[]=[];
  let stale=false,partial=hits.length>6;
  const valid=async(r?:Decision):Promise<boolean>=>{
    if(!r){stale=true;return false;}
    if(checked.has(r))return checked.get(r)!;
    if(checked.size>=12){partial=true;return false;}
    if(r.support) {
      try {await check(r.support);}
      catch {checked.set(r,false);stale=true;return false;}
      dependencies.push(r.support.citation);
    }
    checked.set(r,true);
    return true;
  };
  let primary:Decision|undefined,anchor:Decision|undefined;
  for(const hit of hits.slice(0,6)) {
    if(!await valid(hit))continue;
    let end=hit;
    while(end.status==="superseded") {
      if(history)found.add(end);
      const successor=next.get(end.id);
      if(!await valid(successor))break;
      end=successor!;
    }
    if(end.status!=="superseded")found.add(end);
    if(!anchor) {
      anchor=hit;
      if(end.status!=="superseded")primary=end;
    }
    if(history) {
      let before=hit;
      while(before.supersedes) {
        const parent=byId.get(before.supersedes);
        if(!await valid(parent))break;
        before=parent!;
        found.add(before);
      }
      if(before.historyIncomplete)partial=true;
    }
  }
  // Expand every matched topic after following direct hits. Verify competing claims before
  // spending the remaining budget on duplicate corroboration or unrelated proposals.
  const topics=new Map<string,Decision>();
  for(const row of found)if(hasTopic(row)&&!topics.has(topicOf(row)))topics.set(topicOf(row),row);
  const peers=visible.filter(r=>hasTopic(r)&&r.status!=="superseded"&&!found.has(r)&&topics.has(topicOf(r)));
  const rank=(r:Decision)=>r.status!=="confirmed"?0:topics.get(topicOf(r))?.statement===r.statement?1:2;
  for(const peer of peers.sort((a,b)=>rank(b)-rank(a))) {
    if(checked.size>=12&&!checked.has(peer)){partial=true;break;}
    if(await valid(peer))found.add(peer);
  }
  const priority=(d:DecisionView)=>d.id===primary?.id&&d.status==="confirmed"?8:d.conflict?7:
    primary&&hasTopic(primary)&&hasTopic(d)&&topicOf(d)===topicOf(primary)&&d.status==="confirmed"?6:
    d.id===anchor?.id?5:history&&anchor&&(d.id===anchor.supersedes||d.supersedes===anchor.id)?4:
    d.status==="confirmed"?2:d.status==="proposal"?1:0;
  const rows=conflicts([...found]).sort((a,b)=>priority(b)-priority(a));
  // Several files can corroborate a decision. Keep room for the opposing claim.
  const first=rows[0];
  if(first?.conflict) {
    const opposing=rows.findIndex(d=>d.conflict&&topicOf(d)===topicOf(first)&&d.statement!==first.statement);
    if(opposing>1)rows.splice(1,0,...rows.splice(opposing,1));
  }
  const direct=rows.findIndex(d=>d.id===anchor?.id);
  if(direct>2)rows.splice(2,0,...rows.splice(direct,1));
  return {rows,stale,partial:partial||stale||rows.length>3,dependencies};
}
