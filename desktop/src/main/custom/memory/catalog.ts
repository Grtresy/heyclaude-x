import { randomUUID } from "node:crypto";
import { Ledger, readCheckpointed } from "./ledger";
export {privateFolder} from "./ledger";
import path from "node:path";
import { formats, type Format, type AccessLevel, type Project } from "../../../shared/projects";
import { writePrivateAtomic } from "../../state-files";
import { uuid } from "../chat-workspaces";
import { grantFolder, type Folder, legalRelative, projectRoot, sha, verifyRoot, type Safety, type Scope } from "./paths";

const privateName = "project-memory";
export const databaseHome = (userData:string) => path.join(userData,privateName);
const corrupt = "项目登记损坏或有未完成的撤销。自动读取已停用，请检查备份。";
export function nameOf(s:unknown):string {
  if (typeof s !== "string" || !s.trim() || s.length > 96 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s)) throw new Error("请填写简短的项目名称");
  return s.trim();
}
function kinds(input:Format[]) {
  if (!Array.isArray(input) || !input.length || input.some(k=>!formats.includes(k))) throw new Error("请选择允许的格式");
  return [...new Set(input)];
}
type Consent={projectId:string;owner:string;epoch:string;destination:string;policy?:string};
type Registry = { trusted?:Consent[]; schema:1; integrity?:1; revision:number; projects:Scope[]; workspaces?:Scope[] };
function validate(data:Registry) {
  if (data?.schema !== 1 || data.integrity!==undefined && data.integrity!==1 || !Number.isSafeInteger(data.revision) || !Array.isArray(data.projects)) throw new Error(corrupt);
  // Older builds require a non-empty allowlist for every entry in projects.
  // Keep that array intact and outside the reach of unindexed workspace IDs.
  if(data.workspaces!==undefined&&(!Array.isArray(data.workspaces)||data.integrity!==1))throw new Error(corrupt);
  const keys = new Set<string>();
  for (const [i,p] of [...data.projects,...data.workspaces??[]].entries()) {
    if (!p || !uuid(p.id) || !uuid(p.epoch) || keys.has(p.id) || typeof p.enabled !== "boolean" || (p.semantic!==undefined && typeof p.semantic!=="boolean") ||
        (p.rerank!==undefined && typeof p.rerank!=="boolean") ||
        typeof p.root !== "string" || !path.isAbsolute(p.root) || typeof p.identity !== "string" ||
        !Array.isArray(p.excluded) || !p.excluded.every(legalRelative)) throw new Error(corrupt);
    if(i<data.projects.length)kinds(p.formats);
    else if(!Array.isArray(p.formats)||p.formats.length||p.excluded.length||p.semantic||p.rerank)throw new Error(corrupt);
    nameOf(p.name);
    keys.add(p.id);
  }
  if(data.trusted!==undefined&&(!Array.isArray(data.trusted)||data.trusted.some(t=>!t||!uuid(t.projectId)||!uuid(t.epoch)||
    typeof t.owner!=="string"||!t.owner||!/^[0-9a-f]{64}$/.test(t.destination)||t.policy!==undefined&&!/^[0-9a-f]{64}$/.test(t.policy))))throw new Error(corrupt);
  return data;
}
const registryBytes=8*1024*1024;
/** A lost control message must not let a worker keep reading a disabled directory. */
export function indexPermission(home:string,scope:Scope) {
  return () => {
    try {
      const data=validate(JSON.parse(readCheckpointed(home,"catalog",registryBytes)));
      const p=data.projects.find(q=>q.id===scope.id);
      if(data.integrity===1 && p?.enabled && p.formats.length && p.epoch===scope.epoch && p.identity===scope.identity &&
        p.root===scope.root && !!p.semantic===!!scope.semantic &&
        JSON.stringify([p.formats,p.excluded])===JSON.stringify([scope.formats,scope.excluded]))return;
    } catch { /* interrupted writes and inaccessible registries also stop reads */ }
    throw new Error("项目已暂停或权限已改变");
  };
}
export interface Authorization {
  projectId:string;
  owner:string;
  destination:string;
  folder?:Folder;
  level:Exclude<AccessLevel,"local">;
  epoch:string;
  id:string;
  expires:number;
  persistent?:boolean;
  conversationOnly?:true;
}

/**
 * Local indexing permission is durable. Sending is a per-process lease. Its random ID never
 * appears on disk. Only explicit whole-project consent can issue a fresh lease after restart.
 */
export class ProjectCatalog {
  readonly home:string;
  private records:Ledger<Registry>;
  private blocked=false;
  private grants=new Map<string,Authorization>();
  private readonly key=(id:string,owner:string)=>JSON.stringify([id,owner]);
  constructor(private safety:Safety,private endpoint:(owner:string)=>string,write=writePrivateAtomic,
    private onBlocked:()=>void=()=>{}) {
    this.home=databaseHome(safety.userData);
    try {
      this.records=new Ledger<Registry>(this.home,"catalog",{schema:1,integrity:1,revision:0,projects:[]},validate,write,{
        maxBytes:registryBytes,
        upgradeUnsigned:data=>{
          if (data.integrity!==undefined) throw new Error(corrupt);
          data.integrity=1;
          for (const p of data.projects) {
            p.enabled=false;
            p.epoch=randomUUID();
          }
        },
      });
      if (this.records.current.integrity!==1) throw new Error(corrupt);
    } catch { throw new Error(corrupt); }
  }
  private get data(){
    if (this.blocked) throw new Error(corrupt);
    return this.records.current;
  }
  private get entries(){
    const {projects,workspaces}=this.data;
    return workspaces?projects.concat(workspaces):projects;
  }
  private publish(projects:Scope[], restrictive:boolean) {
    if (this.blocked) throw new Error(corrupt);
    try {
      this.records.change(data=>{
        data.projects=projects.filter(p=>p.formats.length);
        const workspaces=projects.filter(p=>!p.formats.length);
        if(workspaces.length)data.workspaces=workspaces;
        else delete data.workspaces;
      },restrictive);
    } catch {
      this.blocked=true;
      this.grants.clear();
      this.onBlocked();
      throw new Error("项目登记写入失败，请检查空间与权限。已暂停涉及的操作。");
    }
  }
  private verify(scope:Scope){
    try {verifyRoot(scope);}
    catch (error) {this.forget(scope.id);throw error;}
  }
  get all() { return this.blocked ? [] : this.entries.map(p=>structuredClone(p)); }
  get(id:string,allowPaused=false):Scope {
    const p=this.entries.find(q=>q.id===id);
    if (this.blocked || !p || (!allowPaused && !p.enabled)) throw new Error("项目不可用");
    if (!allowPaused) this.verify(p);
    return structuredClone(p);
  }
  list(owner?:string):Project[] {
    if (this.blocked) throw new Error(corrupt);
    return this.all.map(({id,root,name,formats,enabled,excluded,semantic,rerank})=>{
      let unavailable=false;
      try { this.verify(this.get(id,true)); } catch { unavailable=true; }
      const grant = !unavailable && owner ? this.access(id,owner) : undefined;
      return {id,name,root,formats,enabled,excluded,access:grant?.level??"local",accessFolder:grant?.folder?.rel,unavailable,persistent:grant?.persistent,semantic,rerank};
    });
  }
  // Run before restoring grants or starting workers. The indexed list doubles as
  // the retry queue until both the derived files and bindings are gone.
  migrateIndexes(detach:(ids:Set<string>)=>void,clear:(home:string,id:string)=>void){
    const ids=new Set(this.data.projects.map(p=>p.id));
    if(!ids.size)return;
    for(const id of ids){
      this.revoke(id);
      clear(this.home,id);
    }
    detach(ids);
    this.publish(this.entries.map(p=>ids.has(p.id)?
      {...p,formats:[],excluded:[],semantic:undefined,rerank:undefined}:p),false);
  }

  inspect(root:string) { return projectRoot(root,this.safety,this.entries); }
  add(root:string,identity:string,name:string,input?:Format[]) {
    const location=this.inspect(root);
    if (identity!==location.identity) throw new Error("所选目录已变化，请重新选择");
    const scope:Scope={ ...location, name:nameOf(name),id:randomUUID(),epoch:randomUUID(),formats:input===undefined?[]:kinds(input),enabled:true,excluded:[] };
    this.publish([...this.entries,scope],false);
    return structuredClone(scope);
  }
  setRanking(id:string,enabled:boolean){
    if(typeof enabled!=="boolean")throw new Error("重排选项无效");
    const current=this.get(id);
    if(!current.formats.length)throw new Error("此项目不使用文档索引");
    if(!!current.rerank!==enabled)this.publish(this.entries.map(p=>p.id===id?{...p,rerank:enabled}:p),false);
  }
  /** Apply revocations before any asynchronous cleanup. A regrant always gets a fresh epoch. */
  configure(id:string,patch:{semantic?:boolean;enabled?:boolean;formats?:Format[];exclude?:string;include?:string}) {
    const old=this.get(id,true);
    if(!old.formats.length && (patch.formats || patch.semantic || patch.include || patch.exclude))throw new Error("此项目不使用文档索引");
    const next={...old,epoch:randomUUID()};
    if (patch.semantic!==undefined) {
      if(typeof patch.semantic!=="boolean") throw new Error("语义检索选项无效");
      next.semantic=patch.semantic;
    }
    if (patch.formats!==undefined) next.formats=kinds(patch.formats);
    if (patch.enabled!==undefined) {
      if (typeof patch.enabled!=="boolean") throw new Error("项目状态无效");
      next.enabled=patch.enabled;
    }
    if (patch.exclude!==undefined) {
      if (!legalRelative(patch.exclude)) throw new Error("不能排除此来源");
      next.excluded=[...new Set([...old.excluded,patch.exclude])];
    }
    if (patch.include!==undefined) next.excluded=next.excluded.filter(p=>p!==patch.include);
    if (next.enabled && (patch.enabled===true || patch.include || patch.formats)) this.verify(next);
    this.forget(id);
    this.publish(this.entries.map(p=>p.id===id ? next : p),true);
    return structuredClone(next);
  }
  remove(id:string) {
    this.get(id,true);
    this.forget(id);
    this.publish(this.entries.filter(p=>p.id!==id),true);
  }
  private editConsent(edit:(d:Registry)=>void){
    try {this.records.change(edit,true);}
    catch {this.blocked=true;this.grants.clear();this.onBlocked();throw new Error("长期授权写入失败，读取已暂停");}
  }
  forget(id?:string,owner?:string){
    this.revoke(id,owner);
    const match=(t:Consent)=>(!id||t.projectId===id)&&(!owner||t.owner===owner);
    if(this.data.trusted?.some(match))this.editConsent(d=>{d.trusted=d.trusted!.filter(t=>!match(t));});
  }
  rememberPolicy(a:Authorization,digest:string){
    if(!a.persistent||!this.valid(a))throw new Error("授权已变化");
    this.editConsent(d=>{
      const t=d.trusted?.find(t=>t.projectId===a.projectId&&t.owner===a.owner);
      if(!t)throw new Error("授权已撤销");
      t.policy=digest;
    });
  }
  restore(owner:string){
    const restored:{auth:Authorization;policy?:string}[]=[];
    for(const t of this.data.trusted??[]){
      if(t.owner!==owner)continue;
      try {
        const p=this.get(t.projectId);
        if(p.epoch!==t.epoch||sha(this.endpoint(owner))!==t.destination)throw new Error();
        const auth=this.issue(p,owner,"full",undefined,true);
        restored.push({auth,policy:t.policy});
      }catch{this.forget(t.projectId,owner);}
    }
    return restored;
  }
  allow(id:string,owner:string,level:AccessLevel,folder?:Folder,persistent=false) {
    this.forget(id,owner);
    if (level==="local") return;
    if (!owner || !["excerpts","full"].includes(level)) throw new Error("无效授权");
    const p=this.get(id);
    if(folder && (!p.formats.length || !this.sameFolder(p,folder)))throw new Error("授权子目录已变化");
    if(persistent){
      if(persistent!==true||level!=="full"||folder)throw new Error("长期授权只适用于整个项目的按需读取");
      const destination=sha(this.endpoint(owner));
      this.editConsent(d=>{(d.trusted??=[]).push({projectId:id,owner,destination,epoch:p.epoch});});
    }
    return this.issue(p,owner,level,folder,persistent);
  }
  // The new lease is visible only during this synchronous bind. In particular,
  // never persist a grant before its policy is accepted by the memory store.
  enable(id:string,owner:string,level:Authorization["level"],persistent:boolean,bind:(a:Authorization)=>string){
    const key=this.key(id,owner),previous=this.access(id,owner),p=this.get(id);
    if(!owner||!["full","excerpts"].includes(level)||persistent&&level!=="full")throw Error("授权范围无效");
    const next=this.issue(p,owner,level,undefined,persistent);
    try{
      const policy=bind(next);
      const match=(t:Consent)=>t.projectId===id&&t.owner===owner;
      if(persistent||this.data.trusted?.some(match))this.editConsent(d=>{
        d.trusted=(d.trusted??[]).filter(t=>!match(t));
        if(persistent)d.trusted.push({owner,projectId:id,destination:next.destination,epoch:p.epoch,policy});
      });
    }catch(error){
      if(previous&&!this.blocked)this.grants.set(key,previous);
      else this.grants.delete(key);
      throw error;
    }
  }
  private issue(p:Scope,owner:string,level:Authorization["level"],folder:Folder|undefined,persistent:boolean){
    const id=p.id;
    const next:Authorization={...(!p.formats.length?{conversationOnly:true}:{}),...(persistent?{persistent:true}:{}),folder:folder&&{...folder},projectId:id,owner,level,destination:sha(this.endpoint(owner)),epoch:p.epoch,
      id:randomUUID(),expires:persistent?Date.UTC(2100,0,1):Date.now()+24*3600_000};
    this.grants.set(this.key(id,owner),next);
    return structuredClone(next);
  }
  private sameFolder(scope:Scope,folder:Folder){
    const current=grantFolder(scope,path.join(scope.root,folder.rel));
    return current.rel===folder.rel && current.identity===folder.identity;
  }
  access(id:string,owner:string) {
    const grant=this.grants.get(this.key(id,owner));
    if (!grant) return;
    try {
      const scope=this.get(id);
      if (scope.epoch===grant.epoch && grant.destination===sha(this.endpoint(owner)) && grant.expires>Date.now()
        && (!grant.folder || this.sameFolder(scope,grant.folder))) return structuredClone(grant);
    } catch { /* connection removed or root is unavailable */ }
    this.forget(id,owner);
  }
  /** Only desktop Code starts in the exact, verified, persistently authorized root. */
  codeProject(workspace:string,owner:string){
    const matches=this.all.filter(p=>p.enabled&&p.root===workspace);
    if(matches.length!==1)return;
    const grant=this.access(matches[0].id,owner);
    if(grant?.persistent&&grant.level==="full"&&!grant.folder)return grant.projectId;
  }
  valid(a:Authorization) {
    const live=this.access(a.projectId,a.owner);
    return !!live && live.id===a.id && live.epoch===a.epoch && live.destination===a.destination &&
      live.conversationOnly===a.conversationOnly && live.level===a.level && live.persistent===a.persistent && live.expires===a.expires && live.folder?.rel===a.folder?.rel && live.folder?.identity===a.folder?.identity;
  }
  revokeIndexed() {
    // A failed document worker has no role in conversation-only grants.
    for(const [key,grant] of this.grants)if(!grant.conversationOnly)this.grants.delete(key);
  }
  revoke(id?:string,owner?:string) {
    for (const [key,g] of this.grants) if ((!id || g.projectId===id) && (!owner || g.owner===owner)) this.grants.delete(key);
  }
}
