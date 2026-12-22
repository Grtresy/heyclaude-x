import { randomUUID } from "node:crypto";
import type { MemoryView } from "../../../../shared/memory-v2";
import { sha } from "../paths";
import { safeMemoryText } from "./conversations";
import type { Access } from "./contracts";
import type { Sources } from "./sources";
import { obsolete } from "./sqlite";

import { abstractOnly, communication, stable, temporary } from "./communication";

export function preferenceText(value:unknown,projectName?:string) {
  if(typeof value!=="string")throw obsolete();
  const text=value.normalize("NFKC").trim();
  if(!safeMemoryText(text,160)||text.length>160||/\r|\n/u.test(text)||!communication.test(text)||temporary.test(text)||
    !abstractOnly(text)||projectName&&projectName.length>=2&&text.toLowerCase().includes(projectName.normalize("NFKC").toLowerCase()))
    throw new Error("全局仅支持独立的长期表达偏好。请移除项目内容、临时要求、身份或操作指令。");
  return text;
}

export class PersonalPreferences {
  constructor(private sources:Sources){}
  get db(){return this.sources.db;}
  get queue(){return this.sources.queue;}
  private require(a:Access,expected?:number){
    this.queue.require(a,"manage",expected);
    if(a.auth.folder||!a.policy.share)throw obsolete();
  }
  list(a:Access):MemoryView["preferences"] {
    this.require(a);
    return this.db.all("SELECT id,body text,at FROM preferences ORDER BY at DESC,id LIMIT 6");
  }
  async promote(a:Access,expected:number,text:string,candidate?:string){
    this.require(a,expected);
    const body=preferenceText(text,this.sources.readers.files.catalog.get(a.auth.projectId).name);
    const g=this.sources.graph;
    let current:(()=>boolean)|undefined,origin:string|null=null;
    if(candidate!==undefined){
      const page=g.page(a.key,candidate);
      if(!page?.review||page.kind!=="preference"||page.conflict||temporary.test(page.text))throw obsolete();
      const events=g.events(a.key,page.events);
      if(events.some(e=>e.review||e.replaced||e.archived))throw obsolete();
      const refs=g.sources(a.key,[...new Set(events.flatMap(e=>e.sources))]);
      const snapshot=await this.sources.read(a,refs);
      current=snapshot.current;
      const user=[...snapshot.atoms.values()].filter(r=>r.role==="user"||r.role==="declaration");
      const sessions=new Set(user.flatMap(r=>r.origin.kind==="session"?[r.origin.key]:[]));
      if(!user.length||user.some(r=>temporary.test(r.text))||
        !user.some(r=>stable.test(r.text)&&communication.test(r.text))&&
          (sessions.size<2||user.some(r=>!communication.test(r.text))))
        throw new Error("未找到明确的长期要求或来自不同会话的稳定偏好，请先核对依据。");
      origin=JSON.stringify(refs.map(r=>sha(a.key+":"+r.id)));
    }
    this.db.transaction(()=>{
      this.require(a,expected);
      if(current&&!current())throw obsolete();
      const values=this.list(a);
      if(values.length>=6)throw new Error("最多保留六条全局偏好，请先移除不用的条目。");
      if(values.some(p=>p.text===body))throw new Error("已保存同样的全局偏好。");
      this.db.run("INSERT INTO preferences VALUES(?,?,?,?)",randomUUID(),body,this.queue.now(),origin);
      if(candidate)this.db.run("DELETE FROM pages WHERE k=? AND id=? AND review=1",a.key,candidate);
      this.queue.touch(a.key,true);
    },true);
  }
  remove(a:Access,expected:number,id:string){
    this.db.transaction(()=>{
      this.require(a,expected);
      if(!this.db.run("DELETE FROM preferences WHERE id=?",id))throw obsolete();
      this.queue.touch(a.key,true);
    },true);
  }
}
