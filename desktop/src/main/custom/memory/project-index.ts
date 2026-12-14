import { chmodSync, existsSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { Encode } from "./encoder";
import { OutlineHints,OutlineSelection,type Outline } from "./outline";
import { Vectors } from "./vectors";
import type { Citation, Coverage, Match, Passage, Reading, SearchResult, Source, SourcePage } from "../../../shared/projects";
import { uuid } from "../chat-workspaces";
import { privateFolder } from "./catalog";
import { allowed, checkFile, inventory, readSource, sha, verifyRoot, type Entry, type Scope } from "./paths";
import { parseDocument, parserVersion, type Extraction } from "./parse";
import { intactPrefix,bigrams,exactKeys,exactPassage, expression, lexicalFields, normalize } from "./lexical";

const schema=2;
const ddl=`
CREATE TABLE meta (project TEXT PRIMARY KEY, epoch TEXT, parser TEXT);
CREATE TABLE sources(
  id TEXT PRIMARY KEY, rel TEXT UNIQUE NOT NULL, stamp TEXT NOT NULL, kind TEXT NOT NULL,
  size INTEGER NOT NULL, version TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
  observedAt INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, digest TEXT
);
CREATE TABLE parts(
  id INTEGER PRIMARY KEY, source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  part INTEGER NOT NULL, locator TEXT NOT NULL, heading TEXT, body TEXT NOT NULL, fingerprint TEXT NOT NULL,
  UNIQUE(source,part)
);
CREATE VIRTUAL TABLE ft USING fts5(words,pairs,codes,title,tokenize='unicode61');
CREATE TRIGGER cleanup AFTER DELETE ON parts BEGIN DELETE FROM ft WHERE rowid=old.id; END;
PRAGMA user_version=2;`;
type Row=Entry & {id:string; version:string; state:Source["state"]; reason:string|null; observedAt:number; count:number;digest:string};
type Hit=Row & { part:number; locator:string; heading:string|null; body:string; fingerprint:string };
type Pending={id:string;entry:Entry};
type Restore={source:Row;entry:Entry};
const partDigest=(version:string,count:number,part:number,locator:string,heading:string|null,body:string)=>
  sha(JSON.stringify([version,count,part,locator,heading,body]));
const intact=(r:Row,h:Hit)=>Number.isSafeInteger(h.part)&&h.part>=0&&h.part<r.count&&
  typeof h.locator==="string"&&typeof h.body==="string"&&(typeof h.heading==="string"||h.heading===null)&&
  h.fingerprint===partDigest(r.version,r.count,h.part,h.locator,h.heading,h.body);
export const dbFile=(home:string,id:string)=>{
  if(!uuid(id)) throw new Error("无效的项目编号");
  return path.join(home,id+".sqlite");
};
function inspectDb(file:string) {
  for(const extra of ["","-wal","-shm","-journal"]) {
    const st=lstatSync(file+extra,{throwIfNoEntry:false});
    if (!st) continue;
    if (!st.isFile() || st.nlink!==1 || (process.getuid && st.uid!==process.getuid())) throw new Error("索引文件无效");
  }
}
export function clearIndex(home:string,id:string) {
  const name=dbFile(home,id);
  privateFolder(home);
  const files=new Set([name]);
  const prefix=path.basename(name)+".damaged-";
  for(const file of readdirSync(home)) {
    if (!file.startsWith(prefix)) continue;
    const tag=file.slice(prefix.length).replace(/-(?:wal|shm|journal)$/,"");
    if(uuid(tag)) files.add(name+".damaged-"+tag);
  }
  for (const file of files) inspectDb(file);
  for (const file of files) for(const suffix of ["-wal","-shm","-journal",""]) if(existsSync(file+suffix)) unlinkSync(file+suffix);
}
const source=(r:Row):Source=>({id:r.id,name:r.rel,version:r.version,size:r.size,state:r.state,
  kind:r.kind,reason:r.reason??undefined,count:r.count,observedAt:r.observedAt});
const passage=(h:Hit):Passage=>({part:h.part,text:h.body,locator:h.locator,heading:h.heading??undefined});
const validState=(r:Row)=>r.state==="ready" || r.state==="partial";
export function bounded(n:number|undefined,defaultValue:number,max:number,min=0) {
  if(n===undefined) return defaultValue;
  if(!Number.isSafeInteger(n) || n<min || n>max) throw new Error("超出请求范围");
  return n;
}
export type Parse = typeof parseDocument;
export class ProjectIndex {
  private readonly db:DatabaseSync;
  private task?:AbortController;
  private ready=false;
  private closed=false;
  private ignored=0;
  private clipped=false;
  private lastScan?:number;
  private error?:string;
  private generation=0;
  /** An event during parsing withdraws that version without cancelling a different source. */
  private invalidated=new Set<string>();
  private readonly hints=new Map<string,OutlineHints>();
  private readonly vectors:Vectors;
  constructor(readonly scope:Scope,home:string,private parse:Parse=parseDocument,private notify:()=>void=()=>{},encode?:Encode,private permit?:()=>void) {
    permit?.();
    privateFolder(home);
    const name=dbFile(home,scope.id);
    inspectDb(name);
    const db=this.db=new DatabaseSync(name,{allowExtension:false});
    try {
      chmodSync(name,0o600);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON");
      const version=db.prepare("PRAGMA user_version").get()!.user_version;
      if(version!==0 && version!==1 && version!==schema) throw new Error("schema");
      if(db.prepare("PRAGMA quick_check(1)").get()?.quick_check!=="ok") throw new Error("corrupt");
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      if(version===1)this.transaction(()=>{
        db.exec("DELETE FROM sources; DELETE FROM ft; ALTER TABLE parts ADD COLUMN fingerprint TEXT; PRAGMA user_version=2;");
      });
      if(!version) this.transaction(()=>{
        db.exec(ddl);
        db.prepare("INSERT INTO meta VALUES (?,?,?)").run(scope.id,scope.epoch,parserVersion);
      });
      const meta=db.prepare("SELECT * FROM meta").get();
      this.vectors=new Vectors(db,encode,this.notify,permit);
      if(!meta || meta.project!==scope.id) throw new Error("wrong project");
      if(meta.epoch!==scope.epoch || meta.parser!==parserVersion || !scope.enabled) this.purge();
    } catch {
      db.close();
      throw new Error("本机索引损坏或版本不受支持，请重建项目索引。");
    }
  }
  private transaction<T>(action:()=>T):T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r=action(); this.permit?.(); this.db.exec("COMMIT"); return r; }
    catch(error){ this.db.exec("ROLLBACK"); throw error; }
  }
  purge() {
    this.hints.clear();
    this.generation++;
    this.vectors.cancel();
    this.task?.abort();
    this.ready=false;
    this.transaction(()=>{
      this.db.exec("DELETE FROM sources; DELETE FROM ft;");
      this.db.prepare("UPDATE meta SET epoch=?,parser=?").run(this.scope.epoch,parserVersion);
    });
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  close() {
    this.hints.clear();
    this.vectors.cancel();
    this.task?.abort();
    this.closed=true;
    this.ready=false;
    this.db.close();
  }
  private assertUsable() {
    this.permit?.();
    if(this.closed || !this.scope.enabled || !this.ready) throw new Error(this.error ?? "项目正在核对文件，请稍后再试");
    verifyRoot(this.scope);
  }
  private row(id:string) { return this.db.prepare("SELECT * FROM sources WHERE id=?").get(id) as unknown as Row|undefined; }
  /** A watcher is advisory. Do not return even a single stale candidate while the next scan is pending. */
  get scanning(){return !!this.task;}
  invalidate(rel?:string) {
    if(this.closed) return false;
    if(rel) {
      const rows=this.db.prepare("SELECT * FROM sources WHERE rel=? OR instr(rel,?)=1").all(rel,rel+"/") as unknown as Row[];
      if(!rows.length)return false;
      for(const r of rows)this.invalidateRow(r);
      return true;
    }
    this.generation++;
    this.vectors.cancel();
    this.task?.abort();
    this.ready=false;
    return true;
  }
  private invalidateRow(r:Row) {
    if(this.task)this.invalidated.add(r.id);
    this.clearParts(r);
  }
  private clearParts(r:Row) {
    this.hints.delete(r.id);
    this.transaction(()=>{
      this.db.prepare("DELETE FROM parts WHERE source=?").run(r.id);
      this.db.prepare("UPDATE sources SET state='pending',reason=NULL,count=0,version='',digest=NULL WHERE id=?").run(r.id);
    });
  }
  private current(r:Row):boolean {
    if(!validState(r) || !allowed(this.scope,r.rel)) return false;
    try { checkFile(this.scope,r.rel,r.stamp); return true; }
    catch { this.invalidateRow(r); this.notify(); return false; }
  }
  private confirmPart(row:Row,h:Hit|undefined) {
    if(!h||!intact(row,h)) {
      this.invalidateRow(row);
      this.notify();
      throw new Error("本机索引损坏，请刷新项目资料");
    }
  }
  coverage(folder?:string):Coverage {
    const c:Coverage={semantic:this.vectors.progress(folder),total:0,complete:0,partial:0,skipped:0,failed:0,pending:0,
      ignored:this.ignored,clipped:this.clipped,scanning:!!this.task,lastScan:this.lastScan,error:this.error};
    for(const row of this.db.prepare("SELECT state, count(*) AS n FROM sources WHERE instr(rel,?)=1 GROUP BY state").all(folder?folder+"/":"")) {
      const state=row.state as Source["state"];
      c[state==="ready"?"complete":state]=Number(row.n);
      c.total+=Number(row.n);
    }
    return c;
  }
  list(offset=0,limit=50,folder?:string,readable?:string):SourcePage {
    if(this.closed || !this.scope.enabled) throw new Error("项目没有启用");
    const coverage=this.coverage(folder);
    if(readable && this.ready) {
      this.assertUsable();
      const where=" FROM sources WHERE instr(rel,?)=1 AND count>0 AND state IN ('ready','partial') AND (?='*' OR kind=?)";
      const args=[folder?folder+"/":"",readable,readable];
      const all=this.db.prepare("SELECT id,version"+where+" ORDER BY rel").all(...args);
      const rows=this.db.prepare("SELECT *"+where+" ORDER BY rel LIMIT ? OFFSET ?")
        .all(...args,bounded(limit,50,100,1),bounded(offset,0,100_000)) as unknown as Row[];
      return {sources:rows.map(source),total:all.length,coverage,stamp:sha(JSON.stringify(all))};
    }
    const rows=this.ready ? this.db.prepare("SELECT * FROM sources WHERE instr(rel,?)=1 ORDER BY rel LIMIT ? OFFSET ?")
      .all(folder?folder+"/":"",bounded(limit,50,100,1),bounded(offset,0,100_000)) as unknown as Row[] : [];
    return { sources:rows.map(source),total:this.ready?coverage.total:0,coverage };
  }

  private reconcile(entries:Entry[],retry:boolean) {
    const before=new Map((this.db.prepare("SELECT * FROM sources").all() as unknown as Row[]).map(row=>[row.rel,row]));
    const pending:Pending[]=[],restore:Restore[]=[];
    const remove=this.db.prepare("DELETE FROM sources WHERE id=?");
    const insert=this.db.prepare("INSERT INTO sources (id,rel,stamp,kind,size,version,state,reason,observedAt) VALUES (?,?,?,?,?,?,?,?,?)");
    this.transaction(()=>{
      let checked=0;
      for(const entry of entries) {
        if(++checked%128===0)this.permit?.();
        const old=before.get(entry.rel);
        before.delete(entry.rel);
        if(old && old.stamp===entry.stamp && old.state!=="pending" && !(retry && old.state==="failed")) {
          if(old.state==="ready"&&!entry.skip&&this.hints.get(old.id)?.version!==old.version)restore.push({source:old,entry});
          continue;
        }
        const id=old?.id??sha(JSON.stringify([this.scope.id,entry.rel])).slice(0,32);
        if(old) {this.hints.delete(id);remove.run(id);}
        insert.run(id,entry.rel,entry.stamp,entry.kind,entry.size,"",entry.skip ? "skipped":"pending",entry.skip??null,Date.now());
        if(!entry.skip) pending.push({id,entry});
      }
      for(const missing of before.values()){
        if(++checked%128===0)this.permit?.();
        this.hints.delete(missing.id);
        remove.run(missing.id);
      }
    });
    return {pending,restore};
  }
  private async publish(id:string,entry:Entry,digest:string,result:Extraction,signal:AbortSignal) {
    const version=sha(JSON.stringify([this.scope.id,entry.rel,entry.stamp,digest,parserVersion]));
    const hints=new OutlineHints(version);
    const entries:{p:Passage;fields:string[]}[]=[];
    for (const p of result.passages) {
      const title=path.basename(entry.rel)+" "+(p.heading??"");
      const next=result.passages[p.part+1];
      const adjacent=next?.locator===p.locator && next.heading===p.heading ? next.text : "";
      entries.push({p,fields:lexicalFields(p.text,title,adjacent)});
      if(result.state==="ready")hints.add(p);
      if(entries.length%64===0) {await yieldLoop(); signal.throwIfAborted();}
    }
    if(entries.length) {
      const bytes=await readSource(this.scope,entry,signal,this.permit);
      if(digest!==sha(bytes)) throw new Error("文件已变化");
    }
    signal.throwIfAborted();
    this.permit?.();
    const row=this.row(id);
    if(this.invalidated.has(id) || !row || row.state!=="pending" || row.stamp!==entry.stamp) return;
    checkFile(this.scope,entry.rel,entry.stamp);
    const insert=this.db.prepare("INSERT INTO parts (source,part,locator,heading,body,fingerprint) VALUES (?,?,?,?,?,?)");
    const fields=this.db.prepare("INSERT INTO ft (rowid,words,pairs,codes,title) VALUES (?,?,?,?,?)");
    this.transaction(()=>{
      let written=0;
      for(const {p,fields:values} of entries) {
        if(++written%128===0)this.permit?.();
        const key=insert.run(id,p.part,p.locator,p.heading??null,p.text,partDigest(version,entries.length,p.part,p.locator,p.heading??null,p.text)).lastInsertRowid;
        fields.run(key,...values);
      }
      this.db.prepare("UPDATE sources SET state=?,reason=?,count=?,version=?,digest=?,observedAt=? WHERE id=?")
        .run(result.state,result.reason??null,entries.length,version,digest,Date.now(),id);
    });
    if(result.state==="ready")this.hints.set(id,hints);
  }
  private async restoreHints(restore:Restore[],pending:Pending[],signal:AbortSignal) {
    if(!restore.length)return;
    const parts=this.db.prepare("SELECT part,locator,heading,body,fingerprint FROM parts WHERE source=? AND part>=? ORDER BY part LIMIT 128");
    let budget=0;
    for(const {source,entry} of restore) {
      const {id,version,count}=source;
      const hints=new OutlineHints(version);
      let position=0;
      let damaged=!Number.isSafeInteger(count)||count<=0||
        version!==sha(JSON.stringify([this.scope.id,entry.rel,entry.stamp,source.digest,parserVersion]));
      // A preceding warning or fence can disqualify later rows. Verify the entire sequence, not just hits.
      while(!damaged) {
        if(budget>=128){await yieldLoop();budget=0;signal.throwIfAborted();this.permit?.();}
        if(this.invalidated.has(id))break;
        const rows=parts.all(id,position) as unknown as Hit[];
        budget+=Math.max(1,rows.length);
        for(const row of rows) {
          if(row.part!==position||!intact(source,row)){damaged=true;break;}
          hints.add(passage(row));
          position++;
        }
        if(rows.length<128)break;
      }
      if(this.invalidated.has(id))continue;
      if(damaged||position!==count) {
        this.permit?.();
        this.clearParts(source);
        pending.push({id,entry});
      } else this.hints.set(id,hints);
    }
  }
  outline(folder?:string):Outline {
    this.assertUsable();
    const out=new OutlineSelection();
    const sources=this.db.prepare("SELECT id,version FROM sources WHERE state='ready' AND count>0 AND instr(rel,?)=1 ORDER BY rel")
      .all(folder?folder+"/":"");
    const read=this.db.prepare("SELECT * FROM parts WHERE source=? AND part=?");
    for(const {id,version} of sources) {
      const hints=typeof id==="string"?this.hints.get(id):undefined;
      if(!hints||hints.version!==version||typeof id!=="string"){out.partial=true;continue;}
      let current:Row|undefined;
      out.add(hints,n=>{
        current??=this.requireSource(id,hints.version,folder);
        const row=read.get(id,n) as unknown as Hit|undefined;
        this.confirmPart(current,row);
        return {...passage(row!),source:source(current)};
      });
    }
    return {matches:out.matches,coverage:this.coverage(folder),method:"词法",truncated:out.partial};
  }
  async scan(retry=false) {
    if (this.closed || !this.scope.enabled) throw new Error("索引已停用");
    this.task?.abort();
    this.invalidated.clear();
    const job=this.task=new AbortController();
    const {signal}=job;
    this.error=undefined;
    this.notify();
    try {
      const snapshot=await inventory(this.scope,signal,undefined,this.permit);
      signal.throwIfAborted();
      this.permit?.();
      this.ignored=snapshot.ignored;
      this.clipped=snapshot.clipped;
      const {pending,restore}=this.reconcile(snapshot.entries,retry);
      await this.restoreHints(restore,pending,signal);
      signal.throwIfAborted();
      this.ready=true;
      this.notify();
      for (const {id,entry} of pending) {
        await yieldLoop();
        signal.throwIfAborted();
        if(this.invalidated.has(id))continue;
        try {
          const bytes=await readSource(this.scope,entry,signal,this.permit);
          if(this.invalidated.has(id))continue;
          const digest=sha(bytes);
          const result=await this.parse(bytes,entry.kind,signal);
          signal.throwIfAborted();
          this.permit?.();
          if(this.invalidated.has(id))continue;
          await this.publish(id,entry,digest,result,signal);
        } catch {
          signal.throwIfAborted();
          this.permit?.();
          if(this.invalidated.has(id))continue;
          this.db.prepare("UPDATE sources SET state='failed',reason=? WHERE id=? AND state='pending'").run("读取中发生变化或暂时不可用",id);
        }
        this.notify();
      }
      this.permit?.();
      this.lastScan=Date.now();
      this.vectors.build();
    } catch {
      if(!signal.aborted) {
        this.ready=false;
        this.error="无法核验项目，请检查目录、磁盘或重建索引";
        throw new Error(this.error);
      }
    } finally {
      if(this.task===job){this.task=undefined; if(!this.closed) this.notify();}
    }
  }
  private requireSource(id:string,version:string,folder?:string) {
    this.assertUsable();
    const row=this.row(id);
    if(!row || folder && !row.rel.startsWith(folder+"/") || row.version!==version || !this.current(row)) throw new Error("来源已改变、被撤销或不可读取");
    return row;
  }
  async validate(citations:readonly Pick<Citation,"id"|"version">[],folder?:string) {
    this.assertUsable();
    const generation=this.generation;
    const refs=[...new Map(citations.map(c=>[c.id+":"+c.version,c])).values()];
    for (const c of refs) {
      const r=this.requireSource(c.id,c.version,folder);
      const bytes=await readSource(this.scope,r,undefined,this.permit);
      if(this.closed || this.generation!==generation || sha(bytes)!==r.digest) throw new Error("来源已改变");
    }
    // The first file could have moved while the last hash was being checked.
    this.assertUsable();
    for (const c of refs) this.requireSource(c.id,c.version,folder);
  }
  read(id:string,version:string,start=0,limit=16,folder?:string):Reading {
    const r=this.requireSource(id,version,folder);
    const rows=this.db.prepare("SELECT * FROM parts WHERE source=? AND part>=? ORDER BY part LIMIT ?")
      .all(r.id,bounded(start,0,Math.max(0,r.count-1)),bounded(limit,16,64,1)) as unknown as Hit[];
    if(rows.length!==Math.min(limit,r.count-start))this.confirmPart(r,undefined);
    for(let i=0;i<rows.length;i++) {
      this.confirmPart(r,rows[i]?.part===start+i?rows[i]:undefined);
    }
    const next=start+rows.length;
    return {source:source(r),passages:rows.map(passage),next:next<r.count ? next : undefined};
  }
  encoded(){return this.vectors.settled();}
  async semantic(q:string,limit=20,signal?:AbortSignal,folder?:string):Promise<Match[]> {
    this.assertUsable();
    const generation=this.generation;
    const rows=await this.vectors.nearest(q,bounded(limit,20,80,1),signal,folder);
    signal?.throwIfAborted();
    this.assertUsable();
    if(generation!==this.generation)throw new Error("来源已改变");
    const read=this.db.prepare("SELECT s.*,p.part,p.locator,p.heading,p.body,p.fingerprint FROM parts p JOIN sources s ON s.id=p.source WHERE p.id=?");
    const matches:Match[]=[];
    for(const {key,version} of rows) {
      const row=read.get(key) as unknown as Hit|undefined;
      if(row && row.version===version && (!folder || row.rel.startsWith(folder+"/")) && this.current(row) && exactPassage(q,row.body,row.heading,row.rel)) {
        this.confirmPart(row,row);
        matches.push({...passage(row),source:source(row)});
      }
    }
    return matches;
  }
  lookup(q:string,limit=10,folder?:string):SearchResult {
    this.assertUsable();
    if(typeof q!=="string" || q.length>512) throw new Error("查询限 512 字");
    limit=bounded(limit,10,80,1);
    const query=expression(q);
    const prefix=folder?folder+"/":"";
    const fields="SELECT s.*,p.part,p.locator,p.heading,p.body,p.fingerprint FROM parts p JOIN sources s ON s.id=p.source ";
    const needle=normalize(q.trim());
    const join="JOIN ft ON ft.rowid=p.id WHERE ft MATCH ? AND instr(s.rel,?)=1 ";
    const cap=Math.max(48,limit*2);
    let hits:Hit[]=[],truncated=false;
    // The initial ranked candidates can be almost identical in a ledger or exported report.
    // Expand only duplicate-heavy queries. Keep a hard physical bound and report incomplete coverage.
    const take=(fetch:(n:number)=>Hit[])=>{
      for(let n=cap;;n=Math.min(n*4,1024)){
        const rows=fetch(n);
        if(rows.length<n)return rows;
        const distinct=new Set(rows.map(row=>JSON.stringify([row.id,row.heading,row.body])));
        if(distinct.size>limit||n>=1024){truncated=true;return rows;}
      }
    };
    if(query && (folder || exactKeys(q).length || [...needle].length<=2)) {
      // Only the authorized subset contributes to ranking. Round-robin sources BEFORE truncating.
      const terms=[...new Set([needle,...bigrams(q),...(needle.match(/[a-z0-9_-]{2,}/g)??[])])].slice(0,12);
      const rank=terms.map(()=>"CAST(instr(lower(p.body),?)>0 AS INTEGER)").join("+");
      const sql="WITH scoped AS MATERIALIZED ("+fields.replace(" FROM parts",",("+rank+") AS score FROM parts")+join+
        ") SELECT * FROM (SELECT *,row_number() OVER(PARTITION BY id ORDER BY score DESC,part) AS pos FROM scoped) "+
        "ORDER BY pos,score DESC,rel,part LIMIT ?";
      const scoped=this.db.prepare(sql);
      hits=take(n=>scoped.all(...terms,query,prefix,n) as unknown as Hit[]);
    } else if(query) {
      const ranked=this.db.prepare(fields+join+"ORDER BY bm25(ft,2,1,12,3),s.rel,p.part LIMIT ?");
      hits=take(n=>ranked.all(query,prefix,n) as unknown as Hit[]);
    }
    if(needle && needle.length<=2) {
      const short=this.db.prepare(fields+"WHERE instr(s.rel,?)=1 AND (instr(lower(p.body),?)>0 OR instr(lower(s.rel),?)>0) ORDER BY s.rel,p.part LIMIT ?");
      hits.push(...take(n=>short.all(prefix,needle,needle,n) as unknown as Hit[]));
    }
    const distinct=new Set<string>();
    const seen=new Set<string>();
    const live=new Map<string,boolean>();
    const matches:Match[]=[];
    for (const row of hits) {
      const key=row.id+":"+row.part;
      if(seen.has(key)) continue;
      seen.add(key);
      if(!live.has(row.id)) live.set(row.id,this.current(row));
      if(!live.get(row.id) || !exactPassage(q,row.body,row.heading,row.rel)) continue;
      this.confirmPart(row,row);
      const hit=passage(row);
      if(row.part+1<row.count && !normalize(row.body).includes(needle)) {
        // Only a pair crossing a split within one page/paragraph needs the adjoining span.
        const next=this.db.prepare("SELECT * FROM parts WHERE source=? AND part=?").get(row.id,row.part+1) as unknown as Hit|undefined;
        this.confirmPart(row,next);
        if(next!.locator===row.locator) {
          const right=intactPrefix(Array.from(next!.body),96);
          const pair=normalize(row.body.slice(-1)+right.slice(0,1));
          if(pair.length===2 && needle.includes(pair)) {hit.text+=right;hit.through=row.part+1;if(right!==next!.body)hit.limited=true;}
        }
      }
      if(needle.length<=2 && ![path.posix.basename(row.rel),hit.text,row.heading??""].some(text=>normalize(text).includes(needle))) continue;
      const identity=JSON.stringify([row.id,row.heading,hit.text]);
      if(distinct.has(identity))continue;
      distinct.add(identity);
      if(matches.length===limit){truncated=true;break;}
      matches.push({...hit,source:source(row)});
    }
    return {matches,coverage:this.coverage(folder),method:"词法",...(truncated?{truncated}:{} )};
  }
}
