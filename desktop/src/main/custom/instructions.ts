import { InstructionCatalog } from "./instruction-index";
import { analyzeShell } from "./instruction-shell";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { instructionBudget, instructionNames, versionOf, type Guidance, type InstructionPacket } from "../../../../src/project-instructions";
import { assertLocalWindowsPath } from "../../../../src/client/workspace-safety";
import type { InstructionView } from "../../shared/types";
import { writePrivateAtomic } from "../state-files";

export function instructionState(status: string) {
  switch (status) {
    case "已送达": return { instructionState: "ok" } as const;
    case "无指令": return { instructionState: "none" } as const;
    case "服务端不支持": return { instructionState: "unsupported" } as const;
    case "已停用": return { instructionState: "attention", instructionReason: "disabled" } as const;
    case "内容不完整": return { instructionState: "attention", instructionReason: "incomplete" } as const;
    case "项目未授权": return { instructionState: "attention", instructionReason: "unauthorized" } as const;
    case "命令覆盖范围未知": return { instructionState: "attention", instructionReason: "unknownShell" } as const;
    default: return { instructionState: "pending" } as const;
  }
}

type Entry = InstructionView["entries"][number];
export interface InstructionHost {
  personal(): string;
  rootOnly?(): boolean;
  root(): string | undefined;
  destination(): string;
  consent(root:string): boolean | undefined;
  storage:string;
}
type CachedFile = {stamp:string; text:string};
type Action = "trust" | "revoke" | "reload" | "toggle" | "more";
const hash = (value:string) => createHash("sha256").update(value).digest("hex");
const chunk = 64 * 1024;

function directoryId(root:string) {
  assertLocalWindowsPath(root);
  const stat = fs.lstatSync(root,{bigint:true});
  if (!stat.isDirectory() || fs.realpathSync.native(root) !== root) throw new Error("目录已变化");
  return [root,stat.dev,stat.ino,stat.birthtimeNs].join(":");
}

function fileEntry(root:string, directory:string, name:string, budget:number, cache:Map<string,CachedFile>):Entry | undefined {
  const source = path.posix.join(directory,name);
  const entry:Entry = {source,directory,text:"",modified:0};
  try {
    let file = root;
    for (const part of source.split("/").slice(0,-1)) {
      file = path.join(file,part);
      directoryId(file);
    }
    file = path.join(root,source);
    const stat = fs.lstatSync(file,{bigint:true});
    entry.modified = Number(stat.mtimeMs);
    if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync.native(file) !== file) throw new Error();
    if (stat.size > budget) return {...entry,error:"内容不完整 · " + stat.size + " 字节"};
    const stamp = [stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size].join("/");
    const cached = cache.get(file);
    if (cached?.stamp === stamp) return cached.text.trim() ? {...entry,text:cached.text} : undefined;
    const fd = fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd,{bigint:true});
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.ctimeNs !== stat.ctimeNs) throw new Error();
      const bytes = Buffer.alloc(Number(stat.size));
      if (fs.readSync(fd,bytes,0,bytes.length,0) !== bytes.length ||
          fs.fstatSync(fd,{bigint:true}).ctimeNs !== stat.ctimeNs || fs.realpathSync.native(file) !== file) throw new Error();
      entry.text = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      if (cache.size>=256) cache.delete(cache.keys().next().value!);
      cache.set(file,{stamp,text:entry.text});
      return entry.text.trim() ? entry : undefined;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return {...entry,error:"读取失败 · 请检查路径、权限及 UTF-8 编码"};
  }
}

export function targetPaths(text:string) {
  const words = text.match(/"[^"]+"|'[^']+'|[^\s;|&<>()]+/g) ?? [];
  return words.map(word => word.replace(/^["'‘“(]|["'’”,.:)]$/g,""))
    .filter(word => word && !word.includes("://") && !word.startsWith("-") && !/[$*?{}]/.test(word));
}

export class Instructions {
  private context = "";
  private cache = new Map<string,CachedFile>();
  private directories = new Map<string,Set<string>>();
  private confirmed = new Map<string,string>();
  private deliveredRules = new Map<string,string>();
  private pending = new Map<string,{agent:string;revision:string;body:string}>();
  private asked = false;
  private catalog?:InstructionCatalog;
  indexSupported=false;
  private epoch=0;
  close() {
    this.catalog?.close();
    this.catalog=undefined;
    this.pending.clear();
    this.confirmed.clear();
    this.deliveredRules.clear();
    this.cache.clear();
    this.epoch++;
    Object.assign(this.view,{entries:[],trusted:false,scope:undefined,paused:undefined,index:undefined,unknownShell:false,delivery:undefined});
  }
  private hasPrior = false;
  private budget = chunk;
  private view:InstructionView = {status:"待检查",trusted:false,project:false,disabled:false,unknownShell:false,entries:[]};
  supported = false;
  constructor(private host:InstructionHost, private changed:()=>void=()=>{}) {}

  get status() { return this.supported ? this.view.status : "服务端不支持"; }
  reset(resumed = false) {
    this.hasPrior ||= resumed;
    this.cache.clear();
    this.epoch++;
    this.pending.clear();
    this.confirmed.clear();
    this.deliveredRules.clear();
    this.view.status = "待发送";
  }
  acknowledge(id:string,revision?:string) {
    const sent = this.pending.get(id);
    if (!sent || revision !== sent.revision) return;
    this.pending.delete(id);
    this.confirmed.set(sent.agent,sent.revision);
    this.deliveredRules.set(sent.agent,sent.body);
    if (sent.agent === "main") {
      this.view.delivery="已送达";
      this.view.status = this.summary("已送达");
    }
  }
  private summary(state:string) {
    if (this.view.disabled) return "已停用";
    if (this.view.entries.some(row=>row.error)) return "内容不完整";
    if (this.view.project && !this.view.trusted && this.asked) return "项目未授权";
    if (this.view.unknownShell && this.view.trusted) return "命令覆盖范围未知";
    return this.view.entries.length ? state : "无指令";
  }

  private collect(agent:string, targets:string[], action?:Action, prompt=false) {
    const entries:Entry[] = [];
    const personal = this.host.personal();
    if (personal.trim()) entries.push({source:"personal",directory:"@personal",text:personal,modified:0});
    const root = this.host.root();
    const destination = this.host.destination();
    const identity = root ? directoryId(root) : "";
    const key = hash(JSON.stringify([identity,destination,!!this.host.rootOnly?.()]));
    if (this.context !== key) {
      this.close();
      this.context = key;
      this.directories.clear();
      this.reset();
      this.asked = false;
      this.budget = chunk;
    }
    this.view.project = !!root;
    if (!root || this.view.disabled) {
      this.close();
      this.view.trusted = false;
      return this.view.disabled ? [] : entries;
    }
    const grant = path.join(this.host.storage,key);
    const directories = new Set(this.directories.get(agent) ?? ["."]);
    for (const target of this.host.rootOnly?.() ? [] : targets) {
      const full = path.resolve(root,target);
      const rel = path.relative(root,full);
      if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".."+path.sep)) continue;
      const parts = rel.split(path.sep);
      if (parts.some(part => /[\\:\x00-\x1f]/.test(part))) continue;
      let directory = root;
      for (const part of parts) {
        directory = path.join(directory,part);
        if (directories.size > 512) return [...entries,{source:'项目目录',directory:'.',modified:0,text:'',error:'内容不完整 · 目标目录超过 512 个，请拆分操作'}];
        if (Buffer.byteLength(part)>255) break;
        const stat = fs.lstatSync(directory,{throwIfNoEntry:false});
        if (!stat?.isDirectory()) break;
        directoryId(directory);
        directories.add(path.relative(root,directory).split(path.sep).join("/"));
      }
    }
    this.directories.set(agent,directories);
    const sorted = [...directories].sort((a,b) => a.length-b.length || a.localeCompare(b));
    let trusted = fs.existsSync(grant);
    if (!trusted && this.view.trusted) this.cache.clear();
    if (action === "revoke") {
      fs.rmSync(grant,{force:true});
      this.asked = true;
      trusted = false;
    }
    const hasCandidate = (dir:string) => {
      const folder = path.join(root,dir);
      if (fs.lstatSync(path.join(folder,"AGENTS.md"),{throwIfNoEntry:false}) ||
          fs.lstatSync(path.join(folder,"CLAUDE.md"),{throwIfNoEntry:false})) return true;
      const hidden = path.join(folder,".claude");
      return fs.lstatSync(hidden,{throwIfNoEntry:false})?.isDirectory() &&
        !!fs.lstatSync(path.join(hidden,"CLAUDE.md"),{throwIfNoEntry:false});
    };
    if (!trusted && (action === "trust" || prompt && !this.asked && sorted.some(hasCandidate))) {
      const consent = this.host.consent(root);
      this.asked = consent !== undefined;
      if (consent && this.host.destination() === destination && directoryId(root) === identity) {
        writePrivateAtomic(grant,"trusted");
        trusted = true;
      }
    }
    this.view.trusted = trusted;
    if (!trusted) {
      if (this.catalog) this.close();
      return entries;
    }
    if (!this.host.rootOnly?.() && !this.catalog) {
      const authorized=()=>{
        try { return this.context===key && this.host.root()===root && directoryId(root)===identity &&
          this.host.destination()===destination && fs.existsSync(grant) && !this.host.rootOnly?.(); }
        catch { return false; }
      };
      this.catalog=new InstructionCatalog(root,authorized,()=>{
        if (!authorized()) this.close();
        this.changed();
      });
    }
    this.view.index=this.catalog?.summary();
    let loaded=0;
    // At most three copies of a rule can share a scope. Bound local memory even for oversized projects.
    for (const directory of sorted) {
      for (const name of instructionNames) {
        const entry = fileEntry(root,directory,name,Math.min(this.budget,3*this.budget-loaded),this.cache);
        if (!entry) continue;
        loaded+=Buffer.byteLength(entry.text);
        entries.push(entry);
      }
    }
    if (directoryId(root) !== identity || this.host.destination() !== destination || !fs.existsSync(grant)) throw new Error();
    return entries;
  }

  private snapshot(agent:string, targets:string[], action?:Action) {
    let entries:Entry[];
    try { entries = this.collect(agent,targets,action,!action && this.supported); }
    catch {
      this.close();
      entries = [{directory:".",source:"项目目录",text:"",modified:0,error:"读取失败，请重新核对工作区和连接"}];
    }
    const rules:Guidance[] = [];
    let size = 2;
    for (const entry of entries) {
      if (entry.error) continue;
      const {directory,text,source} = entry;
      const name = directory === "." || directory === "@personal" ? source : source.slice(directory.length+1);
      const same = rules.find(rule=>rule.directory===directory && rule.text===text);
      const addition=same ? Buffer.byteLength(JSON.stringify(name))+1 :
        Buffer.byteLength(JSON.stringify({directory,text,sources:[name]}))+(rules.length?1:0);
      if (size+addition>this.budget || (!same && rules.length>=256)) {
        entry.error="内容不完整 · 超出本轮预算";
        continue;
      }
      size+=addition;
      if (same) same.sources.push(name);
      else rules.push({directory,text,sources:[name]});
    }
    const incomplete = entries.some(row=>!!row.error);
    const index=this.indexSupported ? this.view.index : undefined;
    const revision = versionOf(rules,incomplete,index);
    if (agent === "main") {
      this.view.entries = entries;
      this.view.delivery=this.deliveredRules.get(agent) === versionOf(rules,incomplete) ? "已送达" : "待发送";
      this.view.status = this.summary(this.view.delivery);
    }
    return {rules,revision,incomplete,...(index ? {index} : {})};
  }

  prepare(id:string, agent="main", targets:string[]=[]):InstructionPacket | undefined {
    if (!this.supported) return;
    const snapshot = this.snapshot(agent,targets);
    if (agent==="main" && !this.hasPrior && !snapshot.index && !snapshot.rules.length && !snapshot.incomplete) return;
    if (agent==="main") this.hasPrior = true;
    const body=versionOf(snapshot.rules,snapshot.incomplete);
    for (const [key,sent] of this.pending) if (sent.agent===agent && sent.body!==body) this.pending.delete(key);
    if (this.confirmed.get(agent) === snapshot.revision && !snapshot.incomplete) return;
    this.pending.set(id,{agent,revision:snapshot.revision,body});
    if (this.pending.size>512) this.pending.delete(this.pending.keys().next().value!);
    return snapshot;
  }

  // Index updates travel with the next result. They cannot invalidate a receipt for identical rules.
  needsRules(agent="main", packet:InstructionPacket) {
    return packet.incomplete || this.deliveredRules.get(agent)!==versionOf(packet.rules,packet.incomplete);
  }

  recheck(id:string, packet:InstructionPacket) {
    const sent = this.pending.get(id);
    if (!sent || sent.revision !== packet.revision || !this.supported) return;
    return this.prepare(id,sent.agent);
  }

  checkShell(id:string, agent="main", input:Record<string,unknown>, prior?:string) {
    const command=String(input.command ?? "");
    this.snapshot(agent,this.view.trusted ? [] : targetPaths(command));
    const root=this.catalog?.root;
    const scope=root && this.view.trusted ? analyzeShell(root,command,input.affectedPaths) : undefined;
    const trees=scope?.trees ?? [];
    const coverage=trees.length ? this.catalog?.coverage(trees) : undefined;
    const targets=[...new Set([...(scope?.paths ?? []),...(coverage?.targets ?? [])])];
    let instructions=this.prepare(id,agent,targets);
    // Keep earlier scopes for parallel calls when possible. A smaller batch may fit independently.
    if (scope?.writes && targets.length && instructions?.incomplete) {
      this.directories.delete(agent);
      instructions=this.prepare(id,agent,targets);
    }
    const evidence=hash(JSON.stringify([this.context,this.epoch,this.view.trusted,agent,command,
      scope?.evidence,coverage?.stamps,instructions ? versionOf(instructions.rules,instructions.incomplete) : this.deliveredRules.get(agent)]));
    let reason=scope?.reason;
    if (!reason && (scope?.writes ?? true)) {
      if (trees.length && !coverage) reason="指令清单尚未覆盖目标，请等待发现完成或拆分操作";
      else if (instructions?.incomplete) reason="项目指令不完整，请核对缺项、补读或拆分操作";
      else if (instructions && this.needsRules(agent,instructions)) reason="项目指令有更新，请核对新规则后重新决定操作";
    }
    if (prior && prior!==evidence) reason="审批期间工作区、授权、脚本或指令范围发生变化，请重新核对并发起操作";
    this.view.unknownShell=!!scope?.unknown;
    if (agent==="main") this.view.status=this.summary(this.view.delivery ?? "待发送");
    this.view.scope=scope?.unknown ? (!reason && coverage ? "操作范围未知，已覆盖授权范围内全部指令" : "操作范围未知") :
      scope ? (scope.writes ? "写入前检查" : "只读检查")+" · "+(trees.length ? "子树 "+trees.join("、") : targets.join("、") || "当前目录") : undefined;
    this.view.paused=reason;
    return {instructions,evidence,reason};
  }

  panel(action?:Action) {
    if (action === "toggle") this.view.disabled = !this.view.disabled;
    if (action === "more") this.budget = Math.min(instructionBudget,this.budget+chunk);
    if (action) this.reset();
    if (action==='reload') this.catalog?.refresh();
    this.snapshot("main",[],action ?? "reload");
    return {...this.view,status:this.status};
  }
}
