import {DatabaseSync} from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {SessionMeta} from "../../../shared/types";
import type {ReplayFrame} from "../../../shared/knowledge";
import {sha} from "./paths";

export const lifetime=90*86400000;
export function canReplay(m:SessionMeta){
  return !!(m.memoryIdentity&&m.conversationKey&&m.connectionId&&!m.taskId&&!m.forkedFrom&&!m.startedBy&&!m.memoryOff&&
    (m.surface==="chat"||m.surface==="code"));
}
const key=(m:SessionMeta,id:string)=>sha(JSON.stringify([m.memoryIdentity,m.conversationKey,m.id,id]));
const label=(id:string)=>sha(id).slice(0,16);

/** Per-connection local store. Never accept a wire envelope, only the final context and typed metadata. */
export class MemoryReplay {
  private db?:DatabaseSync;
  private file:string;
  private lastSweep=0;
  private epoch=0;
  constructor(dir:string,private warn:()=>void=()=>{},private now=Date.now){
    this.file=path.join(dir,"memory-replay.sqlite");
  }
  private open(){
    if(this.db)return this.db;
    for(const suffix of ["","-journal","-wal","-shm"]){
      const st=fs.lstatSync(this.file+suffix,{throwIfNoEntry:false});
      if(st&&(!st.isFile()||st.nlink!==1||process.getuid&&st.uid!==process.getuid()))throw Error("回放文件异常");
    }
    const fd=fs.openSync(this.file,fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW,0o600);
    try{fs.fchmodSync(fd,0o600);}finally{fs.closeSync(fd);}
    const db=new DatabaseSync(this.file,{allowExtension:false});
    try{
      db.exec(`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA journal_mode=DELETE;
        CREATE TABLE IF NOT EXISTS frames(n INTEGER PRIMARY KEY, k TEXT, session TEXT, project TEXT, at INTEGER, kind TEXT, payload TEXT);
        CREATE INDEX IF NOT EXISTS lookup ON frames(k,n);
        CREATE INDEX IF NOT EXISTS ttl ON frames(at);
        CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS uses(n INTEGER REFERENCES frames ON DELETE CASCADE,id TEXT REFERENCES chunks,PRIMARY KEY(n,id));
        CREATE INDEX IF NOT EXISTS used ON uses(id);`);
      this.db=db;return db;
    }catch(e){db.close();throw e;}
  }
  private transaction(work:(db:DatabaseSync)=>void){
    const db=this.open();db.exec("BEGIN IMMEDIATE");
    try{work(db);db.exec("COMMIT");}catch(e){db.exec("ROLLBACK");throw e;}
  }
  private remove(where:string,value:string|number){
    if(!this.db&&!fs.existsSync(this.file))return;
    this.transaction(db=>{
      db.prepare("DELETE FROM frames WHERE "+where).run(value);
      db.exec("DELETE FROM chunks WHERE NOT EXISTS (SELECT 1 FROM uses WHERE uses.id=chunks.id)");
    });
  }
  sweep(){
    try{this.remove("at<=?",this.now()-lifetime);this.lastSweep=this.now();}catch{this.warn();}
  }
  purge(scope:{project?:string;session?:string;personal?:string;all?:boolean}){
    this.epoch++;
    if(scope.all)this.remove("1=?",1);
    else if(scope.personal)this.remove("k IN (SELECT k FROM frames JOIN uses USING(n) WHERE uses.id=?)",sha(scope.personal));
    else if(scope.session)this.remove("session=?",sha(scope.session));
    else this.remove("project=?",scope.project?sha(scope.project):"");
  }
  get generation(){return this.epoch;}
  append(m:SessionMeta,id:string,kind:ReplayFrame["kind"],body:Record<string,unknown>,epoch=this.epoch){
    if(!canReplay(m)||!id||epoch!==this.epoch)return;
    try{
      const at=this.now();
      if(at-this.lastSweep>3600000)this.sweep();
      const chunks=new Map<string,string>();
      // Intern strings, including individual personal entries and document excerpts. No raw grant or request text.
      const payload=JSON.stringify({session:label(m.id),turn:label(id),surface:m.surface,...body},(field,value)=>{
        if(field==="$"||typeof value!=="string")return value;
        const hash=sha(value);chunks.set(hash,value);
        return {$:hash};
      });
      this.transaction(db=>{
        const n=db.prepare("INSERT INTO frames(k,session,project,at,kind,payload) VALUES(?,?,?,?,?,?)")
          .run(key(m,id),sha(m.id),m.projectId?sha(m.projectId):"",at,kind,payload).lastInsertRowid;
        const add=db.prepare("INSERT OR IGNORE INTO chunks VALUES(?,?)"),use=db.prepare("INSERT INTO uses VALUES(?,?)");
        for(const [hash,value] of chunks){add.run(hash,value);use.run(n,hash);}
      });
    }catch{this.warn();}
  }
  read(m:SessionMeta,id:string):ReplayFrame[]{
    if(!canReplay(m)||!fs.existsSync(this.file))return [];
    const db=this.open(),cut=this.now()-lifetime;
    const rows=db.prepare("SELECT n,at,kind,payload FROM frames WHERE k=? AND at>? ORDER BY n").all(key(m,id),cut);
    const load=db.prepare("SELECT id,value FROM chunks JOIN uses USING(id) WHERE n=?");
    return rows.map(row=>{
      const values=new Map(load.all(row.n).map(c=>[c.id,c.value]));
      const body=JSON.parse(String(row.payload),(_,v)=>{
        if(!v||typeof v!=="object"||typeof v.$!=="string")return v;
        const text=values.get(v.$);
        if(typeof text!=="string"||sha(text)!==v.$)throw Error("回放内容校验失败");
        return text;
      });
      return {at:Number(row.at),kind:row.kind as ReplayFrame["kind"],body};
    });
  }
  close(){this.db?.close();this.db=undefined;}
}
