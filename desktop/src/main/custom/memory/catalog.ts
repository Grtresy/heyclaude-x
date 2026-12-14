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
type Registry = { schema:1; integrity?:1; revision:number; projects:Scope[] };
function validate(data:Registry) {
  if (data?.schema !== 1 || data.integrity!==undefined && data.integrity!==1 || !Number.isSafeInteger(data.revision) || !Array.isArray(data.projects)) throw new Error(corrupt);
  const keys = new Set<string>();
  for (const p of data.projects) {
    if (!p || !uuid(p.id) || !uuid(p.epoch) || keys.has(p.id) || typeof p.enabled !== "boolean" || (p.semantic!==undefined && typeof p.semantic!=="boolean") ||
        (p.rerank!==undefined && typeof p.rerank!=="boolean") ||
        typeof p.root !== "string" || !path.isAbsolute(p.root) || typeof p.identity !== "string" ||
        !Array.isArray(p.excluded) || !p.excluded.every(legalRelative)) throw new Error(corrupt);
    kinds(p.formats);
    nameOf(p.name);
    keys.add(p.id);
  }
  return data;
}
const registryBytes=8*1024*1024;
/** A lost control message must not let a worker keep reading a disabled directory. */
export function indexPermission(home:string,scope:Scope) {
  return () => {
    try {
      const data=validate(JSON.parse(readCheckpointed(home,"catalog",registryBytes)));
      const p=data.projects.find(q=>q.id===scope.id);
      if(data.integrity===1 && p?.enabled && p.epoch===scope.epoch && p.identity===scope.identity &&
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
}

/**
 * Local indexing permission is durable. Sending is a per-process lease. Its random ID never
 * appears on disk. A restored registry or database cannot re-enable sending.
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
  private publish(projects:Scope[], restrictive:boolean) {
    if (this.blocked) throw new Error(corrupt);
    try {
      this.records.change(data=>{data.projects=projects;},restrictive);
    } catch {
      this.blocked=true;
      this.grants.clear();
      this.onBlocked();
      throw new Error("项目登记写入失败，请检查空间与权限。已暂停涉及的操作。");
    }
  }
  private verify(scope:Scope){
    try {verifyRoot(scope);}
    catch (error) {this.revoke(scope.id);throw error;}
  }
  get all() { return this.blocked ? [] : this.data.projects.map(p=>structuredClone(p)); }
  get(id:string,allowPaused=false):Scope {
    const p=this.data.projects.find(q=>q.id===id);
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
      return {id,name,root,formats,enabled,excluded,access:grant?.level??"local",accessFolder:grant?.folder?.rel,unavailable,semantic,rerank};
    });
  }
  inspect(root:string) { return projectRoot(root,this.safety,this.data.projects); }
  add(root:string,identity:string,name:string,input:Format[]) {
    const location=this.inspect(root);
    if (identity!==location.identity) throw new Error("所选目录已变化，请重新选择");
    const scope:Scope={ ...location, name:nameOf(name),id:randomUUID(),epoch:randomUUID(),formats:kinds(input),enabled:true,excluded:[] };
    this.publish([...this.data.projects,scope],false);
    return structuredClone(scope);
  }
  setRanking(id:string,enabled:boolean){
    if(typeof enabled!=="boolean")throw new Error("重排选项无效");
    const current=this.get(id);
    if(!!current.rerank!==enabled)this.publish(this.data.projects.map(p=>p.id===id?{...p,rerank:enabled}:p),false);
  }
  /** Apply revocations before any asynchronous cleanup. A regrant always gets a fresh epoch. */
  configure(id:string,patch:{semantic?:boolean;enabled?:boolean;formats?:Format[];exclude?:string;include?:string}) {
    const old=this.get(id,true);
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
    this.revoke(id);
    this.publish(this.data.projects.map(p=>p.id===id ? next : p),true);
    return structuredClone(next);
  }
  remove(id:string) {
    this.get(id,true);
    this.revoke(id);
    this.publish(this.data.projects.filter(p=>p.id!==id),true);
  }
  allow(id:string,owner:string,level:AccessLevel,folder?:Folder) {
    this.revoke(id,owner);
    if (level==="local") return;
    if (!owner || !["excerpts","full"].includes(level)) throw new Error("无效授权");
    const p=this.get(id);
    if(folder && !this.sameFolder(p,folder))throw new Error("授权子目录已变化");
    const next:Authorization={folder:folder&&{...folder},projectId:id,owner,level,destination:sha(this.endpoint(owner)),epoch:p.epoch,
      id:randomUUID(),expires:Date.now()+24*3600_000};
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
    this.revoke(id,owner);
  }
  valid(a:Authorization) {
    const live=this.access(a.projectId,a.owner);
    return !!live && live.id===a.id && live.epoch===a.epoch && live.destination===a.destination &&
      live.level===a.level && live.expires===a.expires && live.folder?.rel===a.folder?.rel && live.folder?.identity===a.folder?.identity;
  }
  revoke(id?:string,owner?:string) {
    for (const [key,g] of this.grants) if ((!id || g.projectId===id) && (!owner || g.owner===owner)) this.grants.delete(key);
  }
}
