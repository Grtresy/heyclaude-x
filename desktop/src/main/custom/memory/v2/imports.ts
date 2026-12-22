import { projectSurface } from "../../../../shared/memory-v2";
import { randomUUID } from "node:crypto";
import type { HistoryPreview, ImportProgress } from "../../../../shared/memory-v2";
import type { SessionMeta } from "../../../../shared/types";
import { sha } from "../paths";
import { partition, type Access, type SourceRef } from "./contracts";
import { eligibleConversation, safeMemoryText } from "./conversations";
import { extractInput, pendingSlices } from "./extract";
import { messages, type Sources } from "./sources";
import { obsolete } from "./sqlite";

type Session = HistoryPreview["sessions"][number];
type Candidate = { id:string; key:string; title:string; created:number; mark:string };
type Exclusions = ReturnType<Sources["graph"]["exclusions"]>;
type Selection = {
  session:Session; ids:string[]; refs:SourceRef[]; version:string; mark:string; current:()=>boolean;
  calls:number; tokens:number;
};
// Keep only hashes and identifiers until the user selects a subset. A restart discards pending consent.
type Ticket = {
  key:string; generation:number; revision:number; exclusions:string; expires:number;
  entries:Map<string,{mark:string;version:string;ids:string[]}>;
};
const lifetime=5*60_000;
const day=(at:number)=>new Date(at).toISOString().slice(0,10);
const time=(at:number)=>Number.isSafeInteger(at)&&at>=0&&at<=8.64e15;

/** Explicit history enrollment. These methods never run the model, open a session or move a live cursor. */
export class HistoryImports {
  private readonly tickets=new Map<string,Ticket>();
  constructor(private readonly sources:Sources,private readonly list:(owner:string)=>SessionMeta[]){}
  private get queue(){return this.sources.queue;}
  private get db(){return this.sources.db;}

  private require(a:Access,expected?:number) {
    if(a.auth.folder||a.auth.level!=="full")throw obsolete();
    this.queue.require(a,"contribute",expected);
  }

  private inventory(a:Access,excluded:Exclusions) {
    const {owner,projectId,destination}=a.auth;
    const scope=partition(a.auth),candidates=new Map<string,Candidate>(),keys=new Set<string>();
    const blockedIds=new Set<string>(),blockedKeys=new Set<string>();
    const block=(m:SessionMeta)=>{
      if(m.id)blockedIds.add(m.id);
      if(m.conversationKey)blockedKeys.add(m.conversationKey);
    };
    let unclassified=0,skipped=0;
    let entries:SessionMeta[];
    try {entries=this.list(owner);} catch {throw obsolete();}
    const history=this.sources.readers.history(owner);
    for(const m of entries) {
      // Other named projects and connections do not contribute even to the counts.
      if(!m||m.projectId!==undefined&&m.projectId!==projectId||
        m.connectionId!==undefined&&m.connectionId!==owner||
        m.memoryIdentity!==undefined&&m.memoryIdentity!==destination)continue;
      if(!m.projectId||!m.connectionId||!m.memoryIdentity||!m.surface||!m.conversationKey) {
        if(m.projectId===projectId||m.connectionId===owner&&m.memoryIdentity===destination&&projectSurface(m.surface))
          unclassified++;
        block(m);
        continue;
      }
      if(!eligibleConversation(m,scope)||!time(m.createdAt)||!time(m.updatedAt)||history.disabled(m.conversationKey)){
        block(m);skipped++;continue;
      }
      const title=safeMemoryText(m.title,160)&&!excluded.text(m.title)?m.title.replace(/\s+/gu," ").trim():"未命名对话";
      const id=m.id,key=m.conversationKey;
      const mark=sha(JSON.stringify([id,key,title,m.createdAt,m.updatedAt]));
      if(candidates.get(id)?.mark===mark){skipped++;continue;}
      if(candidates.has(id)||keys.has(key)){block(m);skipped++;continue;}
      candidates.set(id,{id,key,title,created:m.createdAt,mark});
      keys.add(key);
    }
    for(const [id,candidate] of candidates)if(blockedIds.has(id)||blockedKeys.has(candidate.key)){
      candidates.delete(id);skipped++;
    }
    return {candidates,unclassified,skipped};
  }

  private existing(k:string) {
    // A copied or partially enrolled turn must not be resumed at its assistant/tool tail.
    const rows=this.db.all<{turn:string}>(`SELECT DISTINCT json_extract(data,'$.origin.turn') turn
      FROM sources WHERE k=? AND origin LIKE 's:%'`,k);
    return new Set(rows.map(r=>r.turn));
  }

  private async inspect(a:Access,c:Candidate,known:Set<string>,excluded:Exclusions,
    selected?:Set<string>):Promise<Selection|undefined> {
    const snapshot=await this.sources.snapshot(a,c.id,c.key,"history");
    const turns=snapshot.turns.sort((x,y)=>x.at-y.at);
    const eligible=turns.map(turn=>messages(c.id,c.key,[turn])).filter(rows=>
      !rows.some(r=>excluded.has(r)||excluded.corrected(r)||excluded.text(r.text)));
    const proposed=eligible.filter(rows=>rows.every(r=>r.origin.kind==="session"&&!known.has(r.origin.turn)&&
      (!selected||selected.has(r.id)))).flat();
    // Use the same whole-turn limits as dispatch. An unprocessable turn must not leave a stuck batch.
    const slices=pendingSlices(proposed,()=>{});
    if(!slices.length)return;
    const byId=new Map(proposed.map(r=>[r.id,r]));
    let tokens=0;
    const refs:SourceRef[]=[];
    for(const ids of slices) {
      const atoms=ids.map(id=>byId.get(id)!);
      const input=extractInput(atoms);
      tokens+=Math.ceil((Buffer.byteLength(input.instructions)+Buffer.byteLength(input.material))/3);
      if(selected)for(const {text,...ref} of atoms)refs.push(ref);
    }
    if(!snapshot.current())throw obsolete();
    const ids=slices.flat();
    for(const id of ids) {
      const origin=byId.get(id)!.origin;
      if(origin.kind==="session")known.add(origin.turn);
    }
    const session={id:c.id,title:c.title,at:byId.get(ids[0])!.at,turns:eligible.length,
      messages:eligible.reduce((n,rows)=>n+rows.length,0),newMessages:ids.length};
    return {session,ids,refs,version:snapshot.version,mark:c.mark,current:snapshot.current,calls:slices.length,tokens};
  }

  private verifyTicket(a:Access,ticket:Ticket) {
    this.require(a,ticket.revision);
    if(ticket.key!==a.key||ticket.generation!==a.generation||ticket.expires<=this.queue.now())throw obsolete();
    const excluded=this.sources.graph.exclusions(partition(a.auth));
    if(ticket.exclusions!==excluded.stamp)throw obsolete();
    return excluded;
  }

  private check(a:Access,ticket:Ticket,rows:Selection[],inTransaction=false) {
    const excluded=this.verifyTicket(a,ticket);
    // The inventory may be large. Only re-stat the selected originals under the write lock.
    const inventory=inTransaction?undefined:this.inventory(a,excluded);
    for(const row of rows)if(inventory&&inventory.candidates.get(row.session.id)?.mark!==row.mark||!row.current())throw obsolete();
    this.require(a,ticket.revision);
    if(ticket.expires<=this.queue.now())throw obsolete();
  }

  async preview(a:Access):Promise<HistoryPreview> {
    this.require(a);
    const revision=this.queue.scope(a.key)!.revision,excluded=this.sources.graph.exclusions(partition(a.auth));
    const inventory=this.inventory(a,excluded),known=this.existing(a.key),rows:Selection[]=[];
    const ordered=[...inventory.candidates.values()].sort((x,y)=>x.created-y.created||x.id.localeCompare(y.id));
    for(const candidate of ordered) {
      this.require(a,revision);
      try {
        const row=await this.inspect(a,candidate,known,excluded);
        if(row)rows.push(row);
        else inventory.skipped++;
      } catch {
        // A missing, malformed or inaccessible transcript has no title or pointer in the preview.
        this.require(a,revision);
        inventory.skipped++;
      }
    }
    rows.sort((x,y)=>x.session.at-y.session.at);
    const now=this.queue.now(),ticket=randomUUID();
    const proof:Ticket={key:a.key,generation:a.generation,revision,exclusions:excluded.stamp,
      expires:Math.min(now+lifetime,a.auth.expires),entries:new Map(rows.map(r=>[r.session.id,{
        mark:r.mark,version:r.version,ids:r.ids,
      }]))};
    this.check(a,proof,rows);
    for(const [id,t] of this.tickets)if(t.key===a.key||t.expires<=now)this.tickets.delete(id);
    this.tickets.set(ticket,proof);
    return {ticket,expires:proof.expires,sessions:rows.map(r=>r.session),unclassified:inventory.unclassified,skipped:inventory.skipped,
      estimatedCalls:rows.reduce((n,r)=>n+r.calls,0),estimatedInputTokens:rows.reduce((n,r)=>n+r.tokens,0)};
  }

  async commit(a:Access,expected:number,ticket:string,sessions:string[],confirm:(summary:string)=>Promise<boolean>):Promise<void> {
    const proof=this.tickets.get(ticket);
    if(!proof||proof.key!==a.key||proof.revision!==expected||proof.generation!==a.generation)throw obsolete();
    this.tickets.delete(ticket);
    if(!Array.isArray(sessions)||!sessions.length||sessions.length>proof.entries.size)throw obsolete();
    const selected=new Set(sessions);
    if(selected.size!==sessions.length||[...selected].some(id=>!proof.entries.has(id)))throw obsolete();
    const excluded=this.verifyTicket(a,proof),rows:Selection[]=[];
    const {candidates}=this.inventory(a,excluded),known=this.existing(a.key);
    for(const [id,prior] of proof.entries) {
      if(!selected.has(id))continue;
      this.require(a,expected);
      if(proof.expires<=this.queue.now())throw obsolete();
      const c=candidates.get(id);
      if(c?.mark!==prior.mark)throw obsolete();
      const row=await this.inspect(a,c,known,excluded,new Set(prior.ids));
      if(!row||row.version!==prior.version||row.refs.length!==prior.ids.length||
        row.refs.some((r,i)=>r.id!==prior.ids[i]))throw obsolete();
      rows.push(row);
    }
    const refs=rows.flatMap(r=>r.refs).sort((x,y)=>x.at-y.at);
    const calls=rows.reduce((n,r)=>n+r.calls,0),tokens=rows.reduce((n,r)=>n+r.tokens,0);
    const policy=a.policy;
    const dates=rows.slice(0,5).map(r=>day(r.session.at)+"（新增 "+r.refs.length+" 条）").join("、");
    const summary=[
      "本批选中 "+rows.length+" 个对话，新增 "+refs.length+" 条消息。记录日期为 "+day(refs[0].at)+" 至 "+day(refs.at(-1)!.at)+"（UTC）。",
      rows.length>1?(rows.length>5?"前 5 个对话":"各对话")+"的首条新增记录日期为 "+dates+"。":"",
      "预计提取 "+calls+" 次，约 "+tokens+" 个输入 token。按指令和资料每 3 个 UTF-8 字节折算 1 个 token，未计后续整理、输出及重试。",
      "本项目每日上限 "+policy.dailyCalls+" 次，今天（UTC）已用 "+this.queue.status(a.key).calls+" 次。"+(policy.model?"模型为 "+policy.model+"。":"尚未设置模型。"),
      !policy.background||policy.paused?"当前仅在本机登记来源。后台开启并恢复后才会发送获准材料。":"后台会按额度发送获准材料。",
      "可以撤销该批次生成的记忆。撤销会保留原始对话，已经发出的材料无法收回。",
    ].filter(Boolean).join("\n");
    this.check(a,proof,rows);
    if(await confirm(summary)!==true)return;
    this.check(a,proof,rows);
    this.db.transaction(()=>{
      this.check(a,proof,rows,true);
      const id=randomUUID();
      this.db.run("INSERT INTO batches(k,id,created) VALUES(?,?,?)",a.key,id,this.queue.now());
      for(const ref of refs)if(!this.sources.graph.addInTransaction(a.key,ref,id))throw obsolete();
      this.check(a,proof,rows,true);
      this.queue.touch(a.key);
    });
  }

  batches(a:Access):ImportProgress[] {
    if(a.auth.folder||a.auth.level!=="full")return [];
    this.queue.require(a);
    return this.db.all<ImportProgress>(`SELECT b.id,b.created,count(*) total,sum(s.processed) processed
      FROM batches b JOIN sources s ON s.k=b.k AND s.batch=b.id
      WHERE b.k=? GROUP BY b.id ORDER BY b.created DESC,b.rowid DESC`,a.key);
  }

  undo(a:Access,expected:number,id:string):void {
    if(a.auth.folder||a.auth.level!=="full"||!Number.isSafeInteger(expected)||typeof id!=="string")throw obsolete();
    this.db.transaction(()=>{
      this.queue.require(a,"manage",expected);
      if(!this.db.run("DELETE FROM batches WHERE k=? AND id=?",a.key,id))throw obsolete();
      const rows=this.db.all<{id:string;key:string;turn:string}>(`SELECT id,json_extract(data,'$.origin.key') key,
        json_extract(data,'$.origin.turn') turn FROM sources WHERE k=? AND batch=?`,a.key,id);
      // A later save can revisit turns newer than the live cursor. Suppress only automatic ingestion.
      // Explicit history enrollment still accepts these turns unless a separate correction or forget excludes them.
      const {project,owner,identity}=partition(a.auth);
      const marks=new Set(rows.map(r=>sha("undo:"+r.key+":"+r.turn)));
      for(const mark of marks)this.db.run("INSERT OR IGNORE INTO exclusions VALUES(?,?,?,?)",project,owner,identity,mark);
      this.sources.graph.purgeInTransaction(a.key,rows.map(r=>r.id));
      this.queue.require(a,"manage",expected);
      this.queue.touch(a.key);
    },true);
  }
}
