import { createHash } from "node:crypto";
import { constants, lstatSync, promises as fs, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { credentialPathReason } from "../../../../../src/client/credential-paths";
import { assertLocalWindowsPath, assertWorkspaceAllowed, canonicalPath, isPathWithin } from "../../../../../src/client/workspace-safety";
import { formats, type Format, type ProjectScope } from "../../../shared/projects";

export interface Scope extends ProjectScope {
  identity: string;
  epoch: string;
  enabled: boolean;
  excluded: string[];
}
export interface Safety { userData: string; managedRoots: readonly string[] }
export const MAX_FILE = 16 * 1024 * 1024;
export const MAX_TEXT = 4 * 1024 * 1024;
export const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const identity = (s:BigIntStats) => [s.dev,s.ino,s.birthtimeNs].join("/");
export const stamp = (s:BigIntStats) => [identity(s),s.size,s.ctimeNs,s.mtimeNs].join("/");
export const hiddenPart = (value:string) => !value || /^(?:\.|~\$)|[\u0000-\u001f\u007f\\/\u202a-\u202e\u2066-\u2069]/u.test(value)
  || /^(?:node_modules|dist|build|target|coverage|vendor|__pycache__|logs?|cache|out|tmp|venv|credentials?|secrets?|private[-_]?keys?|keys?|CLAUDE\.md|AGENTS\.md|GEMINI\.md)$/i.test(value)
  || /(?:^|[-_. ])(?:secret|token|credentials?|passwords?|private[-_]?key|api[-_]?key|id_rsa|id_ed25519|env)(?:[-_. ]|$)|口令|密码|私钥|密钥|凭据|保密|敏感|护照|身份证/i.test(value);
export function legalRelative(rel:string):boolean {
  return typeof rel === "string" && rel.length <= 3072 && !path.isAbsolute(rel) && !rel.includes(":") &&
    rel.split("/").every(part => !hiddenPart(part));
}
const normalized = (s:string) => s.normalize("NFKC").toLowerCase();
export function allowed(scope:Scope,rel:string) {
  const name = normalized(rel);
  return scope.enabled && legalRelative(rel) && !scope.excluded.some(e => name === normalized(e) || name.startsWith(normalized(e)+"/"));
}

/** Never probe network shares or devices while deciding whether a selection is local. */
function localProjectPath(raw:string) {
  assertLocalWindowsPath(raw);
  if(process.platform!=="win32")return;
  const name=path.win32.normalize(raw).toLowerCase();
  const system=process.env.SystemRoot && path.win32.normalize(process.env.SystemRoot).toLowerCase();
  if(!/^[a-z]:\\/.test(name) ||
      /^[a-z]:\\(?:windows|winnt|program files(?: \(x86\))?|progra~\d|programdata|system volume information|\$recycle\.bin)(?:\\|$)/.test(name) ||
      system && (name===system || name.startsWith(system+"\\")))
    throw new Error("请避开系统目录，选择普通本地项目文件夹");
}
function realDirectory(dir:string) {
  const st = lstatSync(dir,{bigint:true});
  if (!st.isDirectory()) throw new Error("目录不存在或是链接");
  return identity(st);
}
/** Invoked at selection, activation and worker startup. Never widen by the Code broad-workspace preference. */
export function projectRoot(raw:string, safety:Safety, others:readonly Scope[] = []) {
  if(typeof raw!=="string")throw new Error("请用系统窗口选择本地目录");
  localProjectPath(raw);
  if (!path.isAbsolute(raw) || path.resolve(raw) !== raw) throw new Error("请用系统窗口选择本地目录");
  const key = realDirectory(raw), root = canonicalPath(raw);
  assertWorkspaceAllowed(root,safety);
  if (raw !== root || root.split(path.sep).slice(1).some((p,i) => !(i===1 && p==="tmp" && root.startsWith("/private/tmp/")) && hiddenPart(p)) || credentialPathReason(root) ||
      /^\/(?:System|Library|Applications|etc|usr|bin|sbin|dev|proc|sys|run|boot|opt|var|root)(?:\/|$)/.test(root))
    throw new Error("请避开系统、私密、隐藏和链接目录");
  if (others.some(p => p.identity === key || isPathWithin(p.root,root) || isPathWithin(root,p.root)))
    throw new Error("已经存在相同或重叠的项目，请使用原项目");
  return {root,identity:key};
}
export function verifyRoot(scope:Scope) {
  localProjectPath(scope.root);
  if (realpathSync.native(scope.root) !== scope.root || realDirectory(scope.root) !== scope.identity) throw new Error("项目目录已移动或身份改变");
}
export type Folder = {rel:string;identity:string};
export function grantFolder(scope:Scope,dir:string):Folder {
  localProjectPath(dir);
  verifyRoot(scope);
  const rel=path.relative(scope.root,dir).split(path.sep).join("/");
  if(!allowed(scope,rel) || path.join(scope.root,rel)!==dir || realpathSync.native(dir)!==dir || credentialPathReason(dir))
    throw new Error("请在已纳入的项目内选择可用的子文件夹");
  return {rel,identity:realDirectory(dir)};
}
export type Entry = { rel:string; size:number; stamp:string; kind:string; skip?:string };
export const sourceKind = (rel:string) => path.posix.extname(rel).slice(1).toLowerCase().replace(/^markdown$/,"md");
const tracked = new Set<string>([...formats,"xlsx","pptx","doc","xls","ppt","rtf","csv","odt","pages","numbers"]);
export const trackedSource=(relative:string)=>tracked.has(sourceKind(relative));
function regular(st:BigIntStats) { return st.isFile() && st.nlink === 1n; }
export function checkFile(scope:Scope,rel:string, expected?:string) {
  if (!allowed(scope,rel) || !scope.formats.includes(sourceKind(rel) as Format)) throw new Error("未授权的来源");
  verifyRoot(scope);
  const parts = rel.split("/");
  let file = scope.root;
  for (const segment of parts.slice(0,-1)) { file = path.join(file,segment); realDirectory(file); }
  file = path.join(file,parts.at(-1)!);
  const st = lstatSync(file,{bigint:true});
  if (!regular(st) || realpathSync.native(file) !== file || (expected && expected !== stamp(st)) ||
      st.size > BigInt(MAX_FILE)) throw new Error("文件已变化或不可用");
  return { file, stamp:stamp(st), size:Number(st.size) };
}

export async function readSource(scope:Scope,entry:Entry, signal?:AbortSignal, permit?:()=>void) {
  signal?.throwIfAborted();
  permit?.();
  const {file,size} = checkFile(scope,entry.rel,entry.stamp);
  if (entry.skip || credentialPathReason(file) || size !== entry.size || size > (["md","txt"].includes(entry.kind) ? MAX_TEXT : MAX_FILE))
    throw new Error("无法读取该资料");
  const handle = await fs.open(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const validate = async () => {
      const st = await handle.stat({bigint:true});
      if (!regular(st) || stamp(st) !== entry.stamp) throw new Error("读取期间文件已变化");
      checkFile(scope,entry.rel,entry.stamp);
      signal?.throwIfAborted();
    };
    await validate();
    const bytes = Buffer.alloc(size);
    for (let offset=0; offset<size;) {
      signal?.throwIfAborted();
      permit?.();
      const {bytesRead} = await handle.read(bytes,offset,Math.min(128*1024,size-offset),offset);
      if (!bytesRead) throw new Error("读取不完整");
      offset += bytesRead;
    }
    await validate();
    permit?.();
    return bytes;
  } finally { await handle.close(); }
}

export const scanLimits = {entries:50_000, sources:10_000, depth:16};
export async function inventory(scope:Scope,signal:AbortSignal,limits=scanLimits,permit?:()=>void) {
  permit?.();
  verifyRoot(scope);
  const entries:Entry[] = [];
  let ignored = 0, seen = 0, clipped = false;
  const visit = async (dir:string, rel:string, depth:number) => {
    signal.throwIfAborted();
    permit?.();
    if (depth > limits.depth) { clipped = true; return; }
    if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) throw new Error("资料目录已变化");
    const handle = await fs.opendir(dir);
    for await (const item of handle) {
      signal.throwIfAborted();
      if (seen%64===0)permit?.();
      if (++seen > limits.entries || entries.length >= limits.sources) { clipped = true; break; }
      const next = rel ? rel+"/"+item.name : item.name;
      if (!allowed(scope,next) || item.isSymbolicLink()) { ignored++; continue; }
      const target = path.join(dir,item.name);
      if (item.isDirectory()) {
        try { await visit(target,next,depth+1); }
        catch { signal.throwIfAborted(); permit?.(); clipped = true; }
        continue;
      }
      const kind = sourceKind(next);
      if (!item.isFile() || !tracked.has(kind)) { ignored++; continue; }
      const st = await fs.lstat(target,{bigint:true}).catch(()=>undefined);
      if (!st || !regular(st)) { ignored++; continue; }
      const size = Number(st.size);
      const skip = !formats.includes(kind as Format) ? "仅支持手动打开" :
        !scope.formats.includes(kind as Format) ? "尚未授权此格式" :
        size > (kind === "md" || kind === "txt" ? MAX_TEXT : MAX_FILE) ? "超过索引大小限制" : undefined;
      entries.push({rel:next,size,stamp:stamp(st),kind,skip});
    }
  };
  if (scope.enabled) await visit(scope.root,"",0);
  permit?.();
  verifyRoot(scope);
  return { entries, ignored, clipped };
}
