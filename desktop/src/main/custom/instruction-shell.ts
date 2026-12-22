import {parseShell, type Argument, type ShellLine, type CommandLine, type CommandChain} from "@yarnpkg/parsers";
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {assertLocalWindowsPath} from "../../../../src/client/workspace-safety";

export interface ShellScope {
  paths:string[];
  trees:string[];
  unknown:boolean;
  writes:boolean;
  evidence:string;
  reason?:string;
}

const readers = new Set(["cat","head","tail","wc","pwd","echo","printf","ls","stat","true","false","which","whoami","dirname","basename"]);
const writers = new Set(["mv","cp","rm","mkdir","rmdir","touch","tee","prettier","chmod","chown","unlink"]);
const glob = /[*?{[]/;

export function localRelative(root:string, base:string, name:string) {
  assertLocalWindowsPath(name);
  const rel = path.relative(root,path.resolve(root,base,name));
  if (path.isAbsolute(rel) || rel===".." || rel.startsWith(".."+path.sep) || /[\x00-\x1f]/.test(rel)) throw Error("范围超出工作区");
  return rel.split(path.sep).join("/") || ".";
}

/** Walk components before probing a candidate. Do not follow a link into an unrelated tree. */
export function pathKind(root:string, rel:string) {
  let current=root;
  for (const part of rel.split("/")) {
    current=path.join(current,part);
    const stat=fs.lstatSync(current,{throwIfNoEntry:false});
    if (!stat) return "missing";
    if (stat.isSymbolicLink() || fs.realpathSync.native(current)!==current) throw Error("路径含链接");
    if (!stat.isDirectory()) return "file";
  }
  return "directory";
}

function packageScripts(root:string, directory:string) {
  if (pathKind(root,directory)!=="directory") return;
  const file=path.join(root,directory,"package.json");
  const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if (!stat) return;
  if (!stat.isFile() || stat.nlink!==1n || stat.size>524288n || fs.realpathSync.native(file)!==file) throw Error();
  const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
  try {
    const opened=fs.fstatSync(fd,{bigint:true});
    if (opened.ino!==stat.ino || opened.dev!==stat.dev || opened.ctimeNs!==stat.ctimeNs) throw Error();
    const bytes=Buffer.alloc(Number(stat.size));
    if (fs.readSync(fd,bytes)!==bytes.length || fs.fstatSync(fd,{bigint:true}).ctimeNs!==stat.ctimeNs) throw Error();
    return {scripts:JSON.parse(bytes.toString("utf8")).scripts,stamp:String(stat.ctimeNs)};
  } finally { fs.closeSync(fd); }
}

export function analyzeShell(root:string, command:string, declared?:unknown):ShellScope {
  const paths=new Set<string>(), trees=new Set<string>();
  const evidence=createHash("sha256").update(command);
  const visiting=new Set<string>();
  let unknown=false, writes=false, reason:string|undefined;
  let steps=0;
  function dynamic() { unknown=true; writes=true; }
  function operand(base:string, raw:string, recursive=false) {
    if (!raw || raw.startsWith("-")) return;
    if (/[$\x60~]/.test(raw)) dynamic();
    const wildcard=raw.search(glob);
    const prefix=wildcard<0 ? raw : raw.slice(0,wildcard);
    const target=wildcard<0 ? raw : prefix.slice(0,prefix.lastIndexOf("/")+1) || ".";
    try {
      const rel=localRelative(root,base,target);
      const kind=pathKind(root,rel);
      if (kind==="file") {
        const stat=fs.lstatSync(path.join(root,rel),{bigint:true});
        evidence.update(JSON.stringify([rel,String(stat.ino),String(stat.ctimeNs)]));
      }
      paths.add(rel);
      if (wildcard>=0 || recursive && kind==="directory") trees.add(rel);
      if (wildcard>=0 && raw.split("/").includes("..")) dynamic();
    } catch { dynamic(); }
  }

  function script(base:string, args:string[], depth:number) {
    writes=true;
    const words=args.slice();
    const value=()=>{const v=words.shift();if (!v) throw Error();return v;};
    let directory=base;
    while (words.length) {
      const flag=words[0];
      if (["-C","--dir","--cwd","--prefix","-w","--workspace","workspace","--filter"].includes(flag)) {
        words.shift();
        directory=localRelative(root,directory,value());
        paths.add(directory);
      } else if (/^--(workspace|prefix|cwd|dir|filter)=/.test(flag)) {
        directory=localRelative(root,directory,value().split("=")[1]);
        paths.add(directory);
      } else break;
    }
    if (words[0]==="run" || words[0]==="run-script") words.shift();
    const name=value();
    if (name.startsWith("-") || words.length || depth>=6 || args.some(flag=>/^(?:-w|workspace|--workspace|--filter)(?:=|$)/.test(flag))) dynamic();
    const climb=directory===base;
    let pkg=packageScripts(root,directory);
    while (!pkg && directory!=="." && climb) {
      directory=path.posix.dirname(directory);
      pkg=packageScripts(root,directory);
    }
    if (!pkg || typeof pkg.scripts?.[name]!=="string" || depth>=6) return dynamic();
    const key=JSON.stringify([directory,name]);
    if (visiting.has(key)) return dynamic();
    visiting.add(key);
    evidence.update(key).update(pkg.stamp);
    for (const key of ["pre"+name,name,"post"+name]) {
      const body=pkg.scripts[key];
      if (typeof body!=="string") continue;
      evidence.update(body);
      parse(body,directory,depth+1);
    }
    visiting.delete(key);
  }

  function argument(arg:Extract<Argument,{type:"argument"}>) {
    return arg.segments.map(segment=>{
      if (segment.type==="text") return segment.text;
      if (segment.type==="glob") return segment.pattern;
      dynamic();
      return "$";
    }).join("");
  }

  function stage(node:CommandChain, base:string, depth:number):string {
    if (++steps>256 || depth>24) throw Error();
    if (node.type==="envs") { dynamic(); return base; }
    const words:string[]=[];
    for (const arg of node.args) {
      if (arg.type==="argument") words.push(argument(arg));
      else {
        if (arg.subtype.includes(">")) writes=true;
        for (const item of arg.args) operand(base,argument(item));
      }
    }
    if (node.type==="subshell") { walk(node.subshell,base,depth+1); return base; }
    if (node.type==="group") return walk(node.group,base,depth+1);
    if (node.envs.length) dynamic();
    const name=words.shift() || "";
    if (name==="cd") {
      if (words.length!==1 || /[$*?~]/.test(words[0]) || words[0].startsWith("-")) {dynamic();return base;}
      const next=localRelative(root,base,words[0]);
      if (pathKind(root,next)!=="directory") dynamic();
      paths.add(next);
      return next;
    }
    if (["npm","pnpm","yarn"].includes(name)) {
      script(base,words,depth);
      return base;
    }
    if (writers.has(name)) {
      writes=true;
      if (words.some(word=>/^-[^-].{1,}/.test(word) && /[tT]/.test(word))) dynamic();
      if (words.some(word=>word.startsWith("--") && word.includes("="))) dynamic();
    } else if (!readers.has(name)) dynamic();
    for (const word of words) operand(base,word,writers.has(name));
    return base;
  }

  function walk(lines:ShellLine, base:string, depth:number) {
    for (const entry of lines) {
      let line:CommandLine|undefined=entry.command;
      while (line) {
        const pipeline=!!line.chain.then;
        let part:CommandChain|undefined=line.chain;
        while (part) {
          const next=stage(part,base,depth);
          if (!pipeline && entry.type!== "&") base=next;
          part=part.then?.chain;
        }
        if (line.then?.type==="||") dynamic();
        line=line.then?.line;
      }
    }
    return base;
  }
  function parse(text:string, base:string, depth:number) {
    if (text.length>32768 || steps>=256) return dynamic();
    if (/[\x60\n]|\\\r/.test(text)) dynamic();
    try { walk(parseShell(text),base,depth); }
    catch { dynamic(); }
  }
  parse(command,".",0);
  if (declared!==undefined) {
    try {
      if (!Array.isArray(declared) || declared.length>64) throw Error();
      for (const value of declared) {
        if (typeof value!=="string" || !value.trim() || value.length>2048 || glob.test(value)) throw Error();
        const rel=localRelative(root,".",value);
        if (pathKind(root,rel)==="directory") trees.add(rel);
        paths.add(rel);
      }
    } catch { reason="操作范围声明无效，请使用工作区内的普通路径"; }
  }
  if (paths.size>512) reason="操作目标过多，请拆分任务";
  if (unknown) trees.add(".");
  const scope={paths:[...paths],trees:[...trees],unknown,writes,reason};
  return {...scope,evidence:evidence.update(JSON.stringify(scope)).digest("hex")};
}
