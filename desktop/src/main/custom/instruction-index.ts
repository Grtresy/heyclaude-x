import fs from "node:fs";
import path from "node:path";
import {instructionNames,type InstructionIndex} from "../../../../src/project-instructions";
import {pathKind} from "./instruction-shell";

const inside=(rel:string,base:string)=>base==="." || rel===base || rel.startsWith(base+"/");
type Directory={stamp:string; files:string[]; children:string[]};
const stamp=(stat:fs.BigIntStats)=>[stat.dev,stat.ino,stat.mtimeNs,stat.ctimeNs].join("/");
const ignored=new Set([".git",".hg",".svn",".heyclaude"]);

/** Metadata only. The path loader independently validates and opens every applicable file. */
export class InstructionCatalog {
  private records=new Map<string,Directory>();
  private failed=new Set<string>();
  private queue=new Set<string>();
  private watcher?:fs.FSWatcher;
  private timer?:NodeJS.Timeout;
  private poll?:NodeJS.Timeout;
  private generation=0;
  private stopped=false;
  private scanning=false;
  private active?:string;
  private listing?:string[];
  private limit=false;
  constructor(readonly root:string,private authorized:()=>boolean,private changed:()=>void) {
    this.refresh();
    this.poll=setInterval(()=>this.refresh(),120000);
    this.poll.unref();
  }

  close() {
    this.stopped=true;
    this.watcher?.close();
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.queue.clear();
    this.records.clear();
    this.listing=undefined;
  }

  private listen() {
    try {
      const watcher=fs.watch(this.root,{recursive:true,persistent:false},(event,name)=>{
        if (this.stopped) return;
        if (!name || path.isAbsolute(name) || name.split(path.sep).includes('..')) return this.refresh();
        const rel=name.split(path.sep).join("/");
        if (rel.split("/").some(part=>ignored.has(part))) return;
        if (event==="change" && !instructionNames.includes(path.basename(rel) as typeof instructionNames[number])) return;
        let parent=path.posix.dirname(rel);
        while (parent!=="." && !this.records.has(parent)) parent=path.posix.dirname(parent);
        this.schedule(parent);
      });
      this.watcher=watcher;
      watcher.on('close',()=>{
        if (this.stopped || watcher!==this.watcher) return;
        this.watcher=undefined;
        this.refresh();
      });
      watcher.on("error",()=>{
        if (this.stopped || watcher!==this.watcher) return;
        watcher.close();
        this.watcher=undefined;
        this.refresh();
      });
    } catch { this.watcher=undefined; }
  }

  refresh() {
    if (this.stopped) return;
    this.generation++;
    this.records.clear();
    this.listing=undefined;
    this.failed.clear();
    this.limit=false;
    this.queue.clear();
    this.schedule(".");
  }

  private schedule(dir:string) {
    if (this.stopped) return;
    this.queue.add(dir);
    if (!this.timer && !this.scanning) {
      this.timer=setTimeout(()=>{this.timer=undefined;void this.scan();},15);
      this.timer.unref();
    }
  }

  private async scan() {
    if (this.stopped) return;
    this.scanning=true;
    try {
      if (!this.authorized()) { this.close();this.changed();return; }
      if (!this.watcher) this.listen();
      let count=0;
      while (this.queue.size && !this.stopped) {
        if (count++%32===0 && !this.authorized()) {this.close();this.changed();return;}
        const dir=this.queue.values().next().value!;
        this.queue.delete(dir);
        this.active=dir;
        if (this.records.size+this.failed.size>=30000) {this.limit=true;this.queue.clear();break;}
        try {
          const folder=path.join(this.root,dir);
          if (pathKind(this.root,dir)!=="directory") throw Error();
          const before=stamp(fs.lstatSync(folder,{bigint:true}));
          const generation=this.generation;
          const entries=await fs.promises.readdir(folder,{withFileTypes:true});
          if (this.stopped) return;
          if (this.generation!==generation) continue;
          const children:string[]=[], files:string[]=[];
          for (const entry of entries) {
            const rel=path.posix.join(dir,entry.name);
            if (/[\\:\x00-\x1f]/.test(entry.name)) {this.limit=true;continue;}
            if (entry.isDirectory() && !ignored.has(entry.name)) children.push(rel);
            if (entry.name==="AGENTS.md" || entry.name==="CLAUDE.md") files.push(rel);
          }
          if (before!==stamp(fs.lstatSync(folder,{bigint:true}))) {this.schedule(dir);continue;}
          const previous=this.records.get(dir);
          const retained=new Set(children);
          for (const child of previous?.children ?? []) {
            if (retained.has(child)) continue;
            for (const key of this.records.keys()) if (inside(key,child)) this.records.delete(key);
            for (const key of this.failed) if (inside(key,child)) this.failed.delete(key);
            for (const key of this.queue) if (inside(key,child)) this.queue.delete(key);
          }
          this.listing=undefined;
          this.records.set(dir,{stamp:before,files,children});
          this.failed.delete(dir);
          for (const child of children) if (!this.records.has(child)) this.schedule(child);
        } catch { this.failed.add(dir); }
      }
    } catch { this.failed.add("."); }
    finally {
      this.active=undefined;
      this.scanning=false;
      if (!this.stopped) this.changed();
    }
  }

  private sources() {
    if (this.listing) return this.listing;
    const files:string[]=[];
    for (const record of this.records.values()) files.push(...record.files);
    return this.listing=files.sort();
  }

  summary():InstructionIndex {
    const state=this.failed.size || this.limit || (!this.watcher && !this.queue.size && !this.scanning) ? "partial" : this.scanning || this.queue.size ? "scanning" : "ready";
    const all=this.sources();
    let size=0;
    const files=all.filter(file=>(size+=Buffer.byteLength(JSON.stringify(file))+1)<=8192);
    return {files,state,truncated:all.length-files.length};
  }

  /** A rename can precede its watcher callback. Recheck directories before using negative results. */
  coverage(trees:string[]) {
    const relevant=(dir:string)=>trees.some(tree=>inside(dir,tree) || inside(tree,dir));
    if (!this.records.has('.') || this.stopped || this.limit || (this.active && relevant(this.active)) || [...this.failed,...this.queue].some(relevant)) return;
    const targets=new Set<string>();
    const stamps:string[]=[];
    for (const [dir,record] of this.records) {
      if (!relevant(dir)) continue;
      try {
        const folder=path.join(this.root,dir);
        if (fs.realpathSync.native(folder)!==folder || stamp(fs.lstatSync(folder,{bigint:true}))!==record.stamp) throw Error();
      } catch { this.schedule(dir);return; }
      stamps.push(dir,record.stamp);
      for (const file of record.files) {
        const parent=path.posix.dirname(file);
        const scope=file.endsWith(".claude/CLAUDE.md") && path.posix.basename(parent)===".claude"
          ? path.posix.dirname(parent) : parent;
        if (trees.some(tree=>inside(scope,tree))) targets.add(scope);
      }
    }
    return {targets:[...targets],stamps};
  }
}
