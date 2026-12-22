import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, renameSync, statfsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { writePrivateAtomic } from "../../../state-files";
import { privateFolder } from "../ledger";
import { lookupSchema, populateLookup } from "./lookup";

// An additive sidecar. The existing per-project index can still be discarded and rebuilt by V1.
// All foreign keys include the partition. JSON input lists in jobs contain opaque IDs only.
const foundation = `
CREATE TABLE control (slot INTEGER PRIMARY KEY CHECK(slot=1), head TEXT NOT NULL);
CREATE TABLE scopes (
  k TEXT PRIMARY KEY, project TEXT NOT NULL, owner TEXT NOT NULL, destination TEXT NOT NULL,
  folder TEXT, epoch TEXT NOT NULL, grantHash TEXT NOT NULL, policy TEXT NOT NULL,
  generation INTEGER NOT NULL, revision INTEGER NOT NULL, since INTEGER NOT NULL,
  lastSuccess INTEGER, corrections INTEGER NOT NULL DEFAULT 0, issue TEXT, holdUntil INTEGER,
  dirty INTEGER NOT NULL DEFAULT 0, scan TEXT
);
CREATE INDEX project_scope ON scopes(project,owner);
CREATE TABLE sources (
  k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, id TEXT NOT NULL, origin TEXT NOT NULL,
  digest TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, batch TEXT,
  processed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(k,id)
);
CREATE INDEX source_group ON sources(k,origin,at);
CREATE INDEX pending_sources ON sources(k,processed,at);
CREATE TABLE events (
  k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, id TEXT NOT NULL, at INTEGER NOT NULL,
  body TEXT NOT NULL, state TEXT NOT NULL, review INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0,
  covered INTEGER NOT NULL DEFAULT 0, replacement TEXT, PRIMARY KEY(k,id)
);
CREATE INDEX pending_events ON events(k,covered,at);
CREATE TABLE evidence (
  k TEXT NOT NULL, event TEXT NOT NULL, source TEXT NOT NULL, quoteHash TEXT NOT NULL,
  PRIMARY KEY(k,event,source), FOREIGN KEY(k,event) REFERENCES events ON DELETE CASCADE,
  FOREIGN KEY(k,source) REFERENCES sources ON DELETE RESTRICT
);
CREATE INDEX citation_source ON evidence(k,source);
CREATE TABLE pages (
  k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, id TEXT NOT NULL, version INTEGER NOT NULL,
  data TEXT NOT NULL, at INTEGER NOT NULL, active INTEGER NOT NULL, review INTEGER NOT NULL,
  PRIMARY KEY(k,id,version)
);
CREATE UNIQUE INDEX current_version ON pages(k,id) WHERE active=1;
CREATE TABLE support (
  k TEXT NOT NULL, page TEXT NOT NULL, version INTEGER NOT NULL, event TEXT NOT NULL,
  PRIMARY KEY(k,page,version,event), FOREIGN KEY(k,page,version) REFERENCES pages ON DELETE CASCADE,
  FOREIGN KEY(k,event) REFERENCES events ON DELETE RESTRICT
);
CREATE INDEX support_event ON support(k,event);
CREATE TABLE exclusions (
  project TEXT NOT NULL, owner TEXT NOT NULL, destination TEXT NOT NULL, tag TEXT NOT NULL,
  PRIMARY KEY(project,owner,destination,tag)
);
CREATE TABLE jobs (
  k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, id TEXT NOT NULL, kind TEXT NOT NULL,
  generation INTEGER NOT NULL, ids TEXT NOT NULL, queued INTEGER NOT NULL, due INTEGER NOT NULL,
  priority INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, base INTEGER,
  token TEXT, until INTEGER, error TEXT, PRIMARY KEY(k,id)
);
CREATE INDEX dispatch ON jobs(k,priority,due);
CREATE TABLE usage (
  token TEXT PRIMARY KEY, k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, day TEXT NOT NULL,
  kind TEXT NOT NULL, sent INTEGER NOT NULL, waitMs INTEGER NOT NULL, attempt INTEGER NOT NULL,
  input INTEGER, output INTEGER, cost REAL, durationMs INTEGER, error TEXT
);
CREATE INDEX daily ON usage(k,day);
PRAGMA user_version=1;`;

const history = `
CREATE TABLE batches (
  k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, id TEXT NOT NULL, created INTEGER NOT NULL,
  PRIMARY KEY(k,id)
);
CREATE TABLE preferences (id TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL, origin TEXT);
CREATE TABLE invalidated (
  k TEXT NOT NULL REFERENCES scopes ON DELETE CASCADE, id TEXT NOT NULL, PRIMARY KEY(k,id)
);
PRAGMA user_version=2;`;

export const obsolete = () => new Error("长期记忆的授权、来源或版本已变化，请刷新后重试。");
const damaged = () => new Error("长期记忆库或撤回记录不可用，已停止 V2。请检查本机空间和备份。");
const inspect = (file:string) => {
  const s=lstatSync(file,{throwIfNoEntry:false});
  if(s && (!s.isFile() || s.nlink!==1 || process.getuid && s.uid!==process.getuid()))throw damaged();
  return s;
};

/** Short, synchronous commits on the desktop. Reads/parsing of primary data and all model I/O are outside transactions.
 * The external head moves BEFORE a restrictive commit, so a stale backup or interrupted removal fails closed.
 * A failed ordinary transaction (including a failed schema upgrade) leaves both heads untouched. */
export class MemoryDatabase {
  readonly file:string;
  private readonly guard:string;
  private readonly db:DatabaseSync;
  private blocked=false;
  constructor(home:string, private readonly write=writePrivateAtomic) {
    privateFolder(home);
    const guards=path.join(path.dirname(home),".memory-checkpoints");
    privateFolder(guards);
    this.file=path.join(home,"long-term.sqlite");
    this.guard=path.join(guards,"long-term.head");
    for(const suffix of ["","-wal","-shm","-journal"])inspect(this.file+suffix);
    if(inspect(this.guard+".blocked")||!inspect(this.file)&&inspect(this.guard))throw damaged();
    this.db=new DatabaseSync(this.file,{allowExtension:false});
    try {
      chmodSync(this.file,0o600);
      this.db.exec("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=250;");
      const version=this.get<{user_version:number}>("PRAGMA user_version")!.user_version;
      if(version>3 || this.get<{quick_check:string}>("PRAGMA quick_check(1)")?.quick_check!=="ok")throw damaged();
      if(version===0 && (inspect(this.guard)||this.get("SELECT 1 FROM sqlite_master LIMIT 1")))throw damaged();
      if(version>0)this.checkHead();
      if(version<3){
        const space=statfsSync(home);
        if(space.bavail*space.bsize<1_048_576)throw damaged();
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if(!version){
            this.db.exec(foundation);
            this.run("INSERT INTO control VALUES(1,?)",randomUUID());
          }
          if(version<2)this.db.exec(history);
          this.db.exec(lookupSchema);
          if(version)populateLookup(this);
          if(this.get("PRAGMA foreign_key_check"))throw damaged();
          if(!version)this.write(this.guard,this.head());
          this.db.exec("COMMIT");
        } catch(e){this.rollback();throw e;}
      }
      this.checkHead();
      // Optional metering extension. Existing usage rows stay untouched and older clients can
      // still record calls without cache counters. Removing a usage row also removes its detail.
      this.db.exec(`CREATE TABLE IF NOT EXISTS usage_cache (
        token TEXT PRIMARY KEY REFERENCES usage(token) ON DELETE CASCADE,
        reads INTEGER NOT NULL CHECK(reads>=0), writes INTEGER NOT NULL CHECK(writes>=0)
      )`);
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=256");
    }catch{this.db.close();throw damaged();}
  }
  private head(){return this.get<{head:string}>("SELECT head FROM control WHERE slot=1")!.head;}
  checkHead(){
    const guard=inspect(this.guard);
    if(this.blocked || inspect(this.guard+".blocked") || !guard || guard.size!==36 || readFileSync(this.guard,"utf8")!==this.head())throw damaged();
  }
  get<T>(sql:string,...args:SQLInputValue[]){return this.db.prepare(sql).get(...args) as T|undefined;}
  all<T>(sql:string,...args:SQLInputValue[]){return this.db.prepare(sql).all(...args) as T[];}
  run(sql:string,...args:SQLInputValue[]){return this.db.prepare(sql).run(...args).changes;}
  private rollback(){
    if(this.db.isTransaction)this.db.exec("ROLLBACK");
  }
  transaction<T>(fn:()=>T,restrictive=false):T {
    if(this.blocked)throw damaged();
    this.db.exec("BEGIN IMMEDIATE");
    let writing=false;
    try {
      this.checkHead();
      const result=fn();
      if(result instanceof Promise)throw new Error("事务中不能等待外部请求");
      if(restrictive){
        const head=randomUUID();
        this.run("UPDATE control SET head=? WHERE slot=1",head);
        writing=true;
        this.write(this.guard,head);
      }
      this.db.exec("COMMIT");
      if(restrictive){
        try {this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");} catch { /* a concurrent reader may still be finishing */ }
      }
      return result;
    }catch(error){
      if(writing){
        this.blocked=true;
        try {renameSync(this.guard,this.guard+".blocked");} catch { /* the writer stays disabled even on a read-only disk */ }
      }
      this.rollback();
      throw error;
    }
  }
  close(){this.db.close();}
}
