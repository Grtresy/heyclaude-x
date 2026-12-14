import path from "node:path";
import {constants,lstatSync,promises as fs,realpathSync} from "node:fs";
import type {ChatItem,SavedSession,SessionMeta,UserItem} from "../../../shared/types";
import type {HistoryLink,HistoryEntry} from "../../../shared/knowledge";
import {uuid} from "../chat-workspaces";
import {Ledger} from "./ledger";
import {bigrams,exactKeys,normalize} from "./lexical";
import {plain,relevance} from "./knowledge";
import {sha,stamp} from "./paths";
import type {Supplement} from "./turn";

// A shared reason word is never enough to disclose an unrelated conversation.
const reason=/为什么|为何|理由|因为|原因|缘由|导致|\b(?:why|reasons?|because)\b/i;
const generic=/为什么|怎么|何以|当时|那时|什么|之前|为何|理由|因为|原因|缘由|导致|请问|是否|我们|可以|告诉|没有|这个|一下|现在|情况|由于|\b(?:why|reasons?|because|what|which|about|was|were|the|for|that|this|are|did|does|had|how|from|then|you|can|our|there|have|has|they|and|with|not)\b/g;
function subjects(text:string) {
  const cleaned=normalize(text).replace(generic," ");
  return new Set([...bigrams(cleaned),...cleaned.match(/[a-z0-9_-]{3,}/g)??[]]);
}
function reasonGate(query:string,confirmed:readonly string[]) {
  if(!reason.test(normalize(query))||exactKeys(query).length)return ()=>true;
  const terms=subjects(query);
  const overlaps=(other:Set<string>)=>[...other].some(t=>terms.has(t));
  // A verified decision can tie two different locations together within the same project.
  const links=confirmed.map(subjects).filter(overlaps);
  return (text:string)=>{
    const words=subjects(text);
    return overlaps(words)||reason.test(text)&&links.some(link=>[...link].some(t=>words.has(t)));
  };
}

function excerpt(text:string,question:string) {
  if(Buffer.byteLength(text)<=1720)return {excerpt:text};
  const chars=Array.from(text),width=410;
  let score=0,selected="",extra=Infinity;
  const keys=new Set(exactKeys(question));
  const endMark=/[。！？!?\n]/;
  const word=(c?:string)=>/[a-z0-9_\-‐‑‒–—−]/i.test((c??"").normalize("NFKC"));
  for(let start=0;start<chars.length;start+=200){
    const begin=Math.min(start,Math.max(0,chars.length-width));
    const until=Math.min(chars.length,begin+width);
    let left=begin,right=until;
    while(left>0&&left>begin-36&&!endMark.test(chars[left-1]))left--;
    while(right<chars.length&&right<until+36&&!endMark.test(chars[right-1]))right++;
    while(left>0&&word(chars[left])&&word(chars[left-1]))left--;
    while(right<chars.length&&word(chars[right])&&word(chars[right-1]))right++;
    const candidate=(left?"…":"")+chars.slice(left,right).join("")+(right<chars.length?"…":"");
    // The same intact text must win the ranking and reach the model.
    if(Buffer.byteLength(candidate)<=1880){
      const value=relevance(question,candidate);
      const other=keys.size?exactKeys(candidate).filter(k=>!keys.has(k)).length:0;
      if(value>score||value>0&&value===score&&other<extra){score=value;selected=candidate;extra=other;}
    }
    if(until===chars.length)break;
  }
  if(selected&&relevance(question,selected)>0)return {excerpt:selected,limited:true};
}

const maxBytes=2*1024*1024;
const maxRows=200;
const maxSessions=12;
const localDay=(ms:number)=>{
  const time=new Date(ms);
  return [time.getFullYear(),String(time.getMonth()+1).padStart(2,"0"),String(time.getDate()).padStart(2,"0")].join("-");
};
const unavailable=()=>new Error("对话已改变或未获准引用，请重新核对");
const validId=(s:unknown):s is string=>typeof s==="string" && /^[\w-]{8,64}$/.test(s);
type Point={message:string;digest:string;role:"user"|"assistant";at:number};
type Snapshot={session:string;key:string;project?:string;identity:string;points:Point[]};
type Approval={schema:1;revision:number;included:Snapshot[];disabled?:string[]};
export type HistoryScope={owner:string;identity:string;project?:string;exclude?:string};
type Row=Point&{text:string};
export function eligible(meta:SessionMeta,s:HistoryScope) {
  return !!meta && meta.connectionId===s.owner && meta.memoryIdentity===s.identity && !meta.taskId && !meta.startedBy &&
    !meta.forkedFrom && !meta.memoryOff && validId(meta.id) && uuid(meta.conversationKey) &&
    meta.conversationKey!==s.exclude && meta.projectId===s.project && (s.project!==undefined || meta.surface==="chat");
}
export function historyRows(items:ChatItem[]) {
  const rows:Row[]=[];
  let user:UserItem|undefined,answer:Extract<ChatItem,{kind:"assistant"}>|undefined;
  let mixed=false;
  const add=(i:UserItem|Extract<ChatItem,{kind:"assistant"}>)=>{
    if(!validId(i.id)||!Number.isSafeInteger(i.at)||!Number.isFinite(new Date(i.at!).getTime())||!plain(i.text,4000))return false;
    rows.push({message:i.id,digest:sha(i.text),text:i.text,role:i.kind,at:i.at!});
    return true;
  };
  for(const i of items) {
    if(i.kind==="user") {
      if(i.appended)mixed=true;
      else {
        user=i;
        mixed=!i.memorySource||!!i.continued||!!(i.delivery&&i.delivery!=="delivered");
      }
      answer=undefined;
    } else if(i.kind==="event" || i.kind==="error")mixed=true;
    else if(i.kind==="tool")answer=undefined;
    else if(i.kind==="assistant")answer=i.intermediate?undefined:i;
    else if(i.kind==="turn") {
      if(user&&!mixed&&i.subtype==="success") {
        if(add(user) && answer && !i.sideQuestions)add(answer);
      }
      user=undefined;answer=undefined;mixed=false;
    }
  }
  return rows;
}
function validate(d:Approval) {
  const seen=new Set<string>();
  if(d.disabled!==undefined&&(!Array.isArray(d.disabled)||!d.disabled.every(uuid)))throw unavailable();
  if(!Array.isArray(d.included)||d.included.length>maxSessions)throw unavailable();
  for(const a of d.included) {
    if(!validId(a.session)||!uuid(a.key)||seen.has(a.key)||a.project!==undefined&&!uuid(a.project)||
      !/^[a-f0-9]{64}$/.test(a.identity)||!Array.isArray(a.points)||!a.points.length||a.points.length>maxRows ||
      a.points.some(p=>!validId(p.message)||!/^[a-f0-9]{64}$/.test(p.digest)||!["user","assistant"].includes(p.role)||!Number.isSafeInteger(p.at)))
      throw unavailable();
    seen.add(a.key);
  }
}
const usable=(a:Snapshot,s:HistoryScope)=>a.identity===s.identity&&a.project===s.project&&a.key!==s.exclude;
export class PrivateHistory {
  private ledger:Ledger<Approval>;
  readonly dir:string;
  constructor(readonly owner:string,serverHome:string){
    this.dir=path.join(serverHome,"sessions");
    this.ledger=new Ledger<Approval>(serverHome,"history-memory",{schema:1,revision:0,included:[]},validate);
  }
  private file(id:string) {
    if(!validId(id) || realpathSync.native(this.dir)!==this.dir)throw unavailable();
    return path.join(this.dir,id+".json");
  }
  private check(file:string) {
    const st=lstatSync(file,{bigint:true});
    if(!st.isFile() || st.nlink!==1n || st.size>BigInt(maxBytes) || (process.getuid && Number(st.uid)!==process.getuid()))throw unavailable();
    return stamp(st);
  }
  private async read(s:HistoryScope,id:string,key:string) {
    if(this.owner!==s.owner || !uuid(key) || this.disabled(key))throw unavailable();
    try {
      const file=this.file(id);
      const before=this.check(file);
      const handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
      let saved:SavedSession;
      try {
        const start=await handle.stat({bigint:true});
        if(stamp(start)!==before)throw unavailable();
        const bytes=Buffer.alloc(Number(start.size));
        let offset=0;
        while(offset<bytes.length){
          const read=await handle.read(bytes,offset,bytes.length-offset,offset);
          if(!read.bytesRead)throw unavailable();
          offset+=read.bytesRead;
        }
        saved=JSON.parse(bytes.toString("utf8"));
      } finally {await handle.close();}
      const current=()=>{
        try{return this.file(id)===file && this.check(file)===before;}catch{return false;}
      };
      if(!current() || !eligible(saved.meta,s) || saved.meta.id!==id || saved.meta.conversationKey!==key ||
        saved.connectionId && saved.connectionId!==s.owner)throw unavailable();
      const rows=historyRows(saved.items);
      const complete=rows.filter(r=>r.role==="user").length===saved.items.filter(i=>i.kind==="user").length;
      return {rows,current,complete,meta:saved.meta};
    } catch {throw unavailable();}
  }
  list(scope:HistoryScope,meta:SessionMeta[]):HistoryEntry[] {
    if(this.owner!==scope.owner)throw unavailable();
    const authorized=this.ledger.current.included.filter(a=>usable(a,scope));
    return meta.filter(m=>eligible(m,scope)&&!this.disabled(m.conversationKey!)).map(m=>({
      id:m.id,key:m.conversationKey!,title:m.title,updatedAt:m.updatedAt,
      included:authorized.find(a=>a.key===m.conversationKey&&a.session===m.id)?.points.length??0,
    }));
  }
  async include(s:HistoryScope,id:string,key:string,confirm:(users:number,answers:number,title:string)=>Promise<boolean>) {
    const revision=this.ledger.current.revision;
    const {rows:all,current,meta}=await this.read(s,id,key);
    const rows=all.slice(-maxRows);
    if(!rows.length)throw new Error("没有可用的桌面已完成消息，请检查会话状态和记忆设置");
    const users=rows.filter(r=>r.role==="user").length;
    if(!await confirm(users,rows.length-users,meta.title))return false;
    if(!this.ledger.matches(revision)||!current())throw unavailable();
    const affected=this.ledger.current.included.filter(a=>a.key===key||a.session===id).map(a=>a.project);
    this.ledger.change(d=>{
      d.included=d.included.filter(a=>a.key!==key&&a.session!==id);
      if(d.included.length>=maxSessions)throw new Error("每个连接最多纳入 12 个对话，请先移出旧记录");
      d.included.push({session:id,key,project:s.project,identity:s.identity,points:rows.map(({text,...p})=>p)});
    },true,[...affected,s.project]);
    return true;
  }
  readRevision(project?:string){return this.ledger.readRevision(project);}
  get revision(){return this.ledger.current.revision;}
  valid(revision:number){return this.ledger.matches(revision);}
  disabled(key:string) {return this.ledger.current.disabled?.includes(key)??false;}
  disable(key:string) {
    if(!uuid(key))throw unavailable();
    if(this.disabled(key))return;
    const affected=this.ledger.current.included.filter(a=>a.key===key).map(a=>a.project);
    this.ledger.change(d=>{
      (d.disabled??=[]).push(key);
      d.included=d.included.filter(a=>a.key!==key);
    },true,affected);
  }
  forget(filter:{session?:string;project?:string;all?:true}) {
    const remove=(a:Snapshot)=>filter.all||filter.session===a.session||!!filter.project&&filter.project===a.project;
    const affected=this.ledger.current.included.filter(remove).map(a=>a.project);
    if(affected.length)this.ledger.change(d=>{d.included=d.included.filter(a=>!remove(a));},true,affected);
  }

  private async source(s:HistoryScope,a:Snapshot) {
    if(!usable(a,s))throw unavailable();
    const {rows,current}=await this.read(s,a.session,a.key);
    const index=new Map(a.points.map(r=>[r.message,r]));
    return {current,rows:rows.filter(row=>{
      const p=index.get(row.message);
      return p?.role===row.role && p.digest===row.digest && p.at===row.at;
    })};
  }
  async quote(s:HistoryScope,ref:HistoryLink) {
    const revision=this.readRevision(s.project),{included}=this.ledger.current;
    const a=included.find(a=>a.key===ref.key && a.session===ref.session);
    if(!a)throw unavailable();
    const {rows,current}=await this.source(s,a);
    const row=rows.find(r=>r.message===ref.message && r.digest===ref.digest);
    if(!row || !current() || this.readRevision(s.project)!==revision)throw unavailable();
    return {role:row.role,text:row.text,at:row.at};
  }
  /** A partial conversation might omit a withdrawal. Never mine one for suggested facts. */
  async approvedUsers(s:HistoryScope,signal:AbortSignal,busy:(key:string)=>boolean,only?:ReadonlySet<string>) {
    if(!s.project||s.owner!==this.owner)throw unavailable();
    const revision=this.readRevision(s.project);
    const conversations:{key:string;rows:Row[];current:()=>boolean}[]=[];
    let skipped=0;
    for(const a of this.ledger.current.included.filter(a=>usable(a,s)&&(!only||only.has(a.key)))){
      signal.throwIfAborted();
      if(busy(a.key)){skipped++;continue;}
      try{
        const {rows,complete,current}=await this.read(s,a.session,a.key);
        if(!complete||rows.length!==a.points.length||rows.some((row,i)=>{
          const p=a.points[i];
          return p.message!==row.message||p.role!==row.role||p.digest!==row.digest||p.at!==row.at;
        })){skipped++;continue;}
        conversations.push({key:a.key,rows:rows.filter(r=>r.role==="user"),current});
      }catch{skipped++;}
    }
    signal.throwIfAborted();
    const checks=conversations.map(({key,current})=>({key,current}));
    const current=()=>!signal.aborted&&revision===this.readRevision(s.project)&&
      checks.every(c=>!busy(c.key)&&c.current());
    if(!current())throw unavailable();
    return {conversations,skipped,current};
  }

  async selected(s:HistoryScope,signal?:AbortSignal) {
    if(s.owner!==this.owner)throw unavailable();
    const revision=this.readRevision(s.project),{included}=this.ledger.current;
    const selected=included.filter(a=>usable(a,s));
    const out:{row:Row;link:HistoryLink;current:()=>boolean}[]=[];
    let partial=false;
    for(const a of selected) {
      signal?.throwIfAborted();
      try {
        const {rows,current}=await this.source(s,a);
        for(const row of rows)out.push({row,link:{session:a.session,key:a.key,message:row.message,digest:row.digest},current});
        if(rows.length<a.points.length)partial=true;
      } catch {partial=true;}
    }
    signal?.throwIfAborted();
    if(this.readRevision(s.project)!==revision)throw unavailable();
    return {out,partial,revision};
  }
  async select(s:HistoryScope,question:string,signal?:AbortSignal) {
    return this.rank(s,question,await this.selected(s,signal));
  }
  rank(s:HistoryScope,question:string,{out,partial,revision}:Awaited<ReturnType<PrivateHistory["selected"]>>,confirmed:readonly string[]=[]) {
    const permitted=reasonGate(question,s.project?confirmed:[]);
    const ranked=out.map(x=>({...x,score:relevance(question,x.row.text)}))
      .filter(x=>x.score>0&&permitted(x.row.text))
      .sort((a,b)=>Number(a.row.role!=="user")-Number(b.row.role!=="user") || b.score-a.score || b.row.at-a.row.at);
    const best=ranked.slice(0,1),first=best[0];
    let corrected=false;
    if(first&&ranked.length>1) {
      const others=ranked.slice(1).filter(r=>r.row.role!==first.row.role||r.row.text!==first.row.text);
      // Surface both accounts. The model must not infer adoption from recency.
      const keys=exactKeys(question);
      const terms=keys.length?keys:[...bigrams(question),...normalize(question).match(/[a-z0-9_-]{3,}/g)??[]];
      const subject=normalize(first.row.text);
      const shared=terms.filter(term=>subject.includes(term));
      const newer=first.row.role==="user"&&others.filter(r=>{
        if(r.row.role!=="user"||r.link.key!==first.link.key||r.row.at<=first.row.at)return false;
        const text=normalize(r.row.text);
        return /更正|修正|纠正|改为|改住|取消|撤回|不再|作废|改成|改订|\b(?:correction|instead|cancelled|canceled|replaced|updated)\b/.test(text)&&
          shared.some(term=>keys.length?exactKeys(text).includes(term):text.includes(term));
      }).sort((a,b)=>b.row.at-a.row.at)[0];
      if(newer){best.unshift(newer);corrected=true;}
      else if(others[0])best.push(others[0]);
    }
    const records:Supplement[]=[];
    for(const {row,link} of best) {
      const portion=excerpt(row.text,question);
      if(!portion||!permitted(portion.excerpt)) {
        if(corrected)break;
        continue;
      }
      records.push({
        item:{kind:row.role,...portion,asOf:localDay(row.at)},
        local:{kind:row.role,history:link,observedAt:row.at,digest:row.digest,limited:portion.limited},
      });
    }
    return {records,changed:partial,partial:partial||records.length<ranked.length,verify:()=>this.readRevision(s.project)===revision&&best.every(i=>i.current())};
  }
}
