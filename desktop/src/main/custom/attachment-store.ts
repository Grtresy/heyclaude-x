import {createHash,randomUUID} from "node:crypto";
import {constants, promises as fs, type BigIntStats} from "node:fs";
import type {FileHandle} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import {crc32} from "node:zlib";

type Clone = (fd:number,dest:string,mode:number)=>boolean;
const requireNative=createRequire(import.meta.url);
// Only load code from the packaged Resources directory, never from a workspace.
export const cloneFile:Clone|undefined=(()=>{
  if(process.platform!=="darwin")return;
  const packaged=process.versions.electron && !process.defaultApp;
  const file=packaged?path.join(process.resourcesPath,"hcx-clone.node"):
    path.resolve(import.meta.dirname,process.versions.electron?"../../node_modules/.cache":"../../../node_modules/.cache","hcx-clone.node");
  try{return requireNative(file) as Clone;}
  catch(e){if(packaged)throw e;return undefined;}
})();

const hashName=/^[a-f0-9]{64}$/;
const flags=constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0);
const stamp=(s:BigIntStats)=>[s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(":");
const digest=(data:string)=>createHash("sha256").update(data).digest("hex");
const DAY=86400000;
type Entry={hash:string;crc:number;size:number};
type Index=Record<string,Entry>;

async function identify(file:FileHandle,stat:BigIntStats):Promise<Entry>{
  const hash=createHash("sha256");
  let crc=0,size=0;
  for await(const chunk of file.createReadStream({start:0,autoClose:false})){
    size+=chunk.length;
    hash.update(chunk);
    crc=crc32(chunk,crc);
  }
  if(BigInt(size)!==stat.size || stamp(await file.stat({bigint:true}))!==stamp(stat))throw Error("附件在复制时发生变化");
  return {hash:hash.digest("hex"),size,crc};
}

export class AttachmentStore {
  private verified=new Map<string,{stamp:string;entry:Entry}>();
  private locks=new Map<string,Promise<void>>();
  private lastSweep=0;
  private addedBytes=0;
  private addedFiles=0;
  constructor(readonly root:string,private clone:Clone|undefined=cloneFile,
    private budget=2*1024**3){}

  private async ready(){
    await fs.mkdir(this.root,{recursive:true,mode:0o700});
    const s=await fs.lstat(this.root);
    if(!s.isDirectory() || (process.getuid && (s.uid!==process.getuid() || (s.mode&0o077))))throw Error("附件缓存目录不可用");
    if(Date.now()-this.lastSweep>3600000||this.addedBytes>=Math.min(this.budget,128*1024**2)||this.addedFiles>=1000)await this.prune();
  }

  // Cache files are disposable. Never follow a link or remove anything outside this namespace.
  async prune(clear=false){
    this.lastSweep=Date.now();
    this.addedBytes=this.addedFiles=0;
    const dir=await fs.lstat(this.root).catch(()=>undefined);
    if(!dir?.isDirectory())return;
    const rows=[];
    for(const name of await fs.readdir(this.root)){
      if(!/^[0-9a-f]{64}(?:\.json)?$/.test(name)&&!/^\.[a-f0-9-]{36}\.tmp$/.test(name))continue;
      const file=path.join(this.root,name);
      const s=await fs.lstat(file).catch(()=>undefined);
      if(s?.isFile())rows.push({file,name,bytes:s.size,at:Math.max(s.birthtimeMs,s.mtimeMs)});
    }
    let bytes=0,count=0;
    for(const row of rows.sort((a,b)=>b.at-a.at)){
      if(clear||Date.now()-row.at>7*DAY||++count>10000||(bytes+=row.bytes)>this.budget){
        await fs.unlink(row.file).catch(e=>{if(clear&&e.code!=="ENOENT")throw e;});
        this.verified.delete(row.name);
      }
    }
  }

  private async cached(entry:Entry,dest:string,mode:number,check?:()=>void){
    if(!this.clone||!hashName.test(entry.hash))return false;
    const name=path.join(this.root,entry.hash);
    const handle=await fs.open(name,flags).catch(()=>undefined);
    if(!handle)return false;
    try{
      const stat=await handle.stat({bigint:true});
      if(!stat.isFile()||stat.nlink!==1n||stat.size!==BigInt(entry.size)||!this.clone(handle.fd,"",-1))return false;
      const known=this.verified.get(entry.hash);
      const actual=known?.stamp===stamp(stat)?known.entry:await identify(handle,stat);
      if(actual.hash!==entry.hash||actual.crc!==entry.crc)return false;
      this.verified.set(entry.hash,{stamp:stamp(stat),entry:actual});
      check?.();
      return this.clone(handle.fd,dest,mode);
    }finally{await handle.close();}
  }

  private async remember(input:FileHandle,entry:Entry){
    if(!this.clone||entry.size>this.budget)return;
    const tmp=path.join(this.root,"."+randomUUID()+".tmp");
    if(!this.clone(input.fd,tmp,0o600))return;
    try{
      const stat=await fs.lstat(tmp,{bigint:true});
      const file=path.join(this.root,entry.hash);
      if(stat.size!==BigInt(entry.size))return;
      await fs.rename(tmp,file);
      this.verified.delete(entry.hash);
      this.addedBytes+=entry.size;
      this.addedFiles++;
    }finally{await fs.unlink(tmp).catch(()=>{});}
  }

  async copy(source:string,dest:string,check:()=>void){
    const input=await fs.open(source,flags);
    try{
      const stat=await input.stat({bigint:true});
      if(!stat.isFile())throw Error("只能导入普通文件");
      const mode=Number(stat.mode&0o777n);
      if(this.clone){
        const eligible=this.clone(input.fd,"",-1)&&await this.ready().then(()=>true,()=>false);
        if(eligible){
          const entry=await identify(input,stat);
          check();
          const reused=await this.serial(entry.hash,async()=>{
            if(await this.cached(entry,dest,mode,check))return true;
            await this.remember(input,entry).catch(()=>{});
            return false;
          });
          if(reused)return;
          if(stamp(await input.stat({bigint:true}))!==stamp(stat))throw Error("附件在复制时发生变化");
        }
        check();
        if(this.clone(input.fd,dest,mode))return;
      }
      check();
      // No clone support (e.g. cross-volume). Copy from the pinned file and never overwrite.
      const output=await fs.open(dest,"wx",mode);
      try{
        const buffer=Buffer.allocUnsafe(256*1024);
        for(let pos=0;pos<Number(stat.size);){
          const {bytesRead}=await input.read(buffer,0,Math.min(buffer.length,Number(stat.size)-pos),pos);
          if(!bytesRead)throw Error("附件读取不完整");
          await output.writeFile(buffer.subarray(0,bytesRead));
          pos+=bytesRead;
        }
        if(stamp(await input.stat({bigint:true}))!==stamp(stat))throw Error("附件在复制时发生变化");
      }catch(e){
        const a=await output.stat(),b=await fs.lstat(dest).catch(()=>undefined);
        if(a.dev===b?.dev&&a.ino===b.ino)await fs.unlink(dest).catch(()=>{});
        throw e;
      }finally{await output.close();}
    }finally{await input.close();}
  }

  // Cache only a mapping to content hashes, never paths supplied by an archive.
  async archive<T>(source:string,run:(entries?:ArchiveCache)=>Promise<T>):Promise<T>{
    if(!this.clone||!await this.ready().then(()=>true,()=>false))return run();
    const input=await fs.open(source,flags);
    let key:string;
    try{key=(await identify(input,await input.stat({bigint:true}))).hash;}
    finally{await input.close();}
    return this.serial("zip:"+key,async()=>{
      const file=path.join(this.root,key+".json");
      let index:Index=Object.create(null);
      try{
        const s=await fs.lstat(file);
        if(s.isFile()&&s.size<512*1024&&s.nlink===1){
          const value=JSON.parse(await fs.readFile(file,"utf8"));
          if(value&&typeof value==="object"&&!Array.isArray(value))index=value;
        }
      }catch{/* A missing or incomplete index is an ordinary cache miss. */}
      let changed=false;
      const result=await run({
        restore:async(name,size,crc,to)=>{
          const e=index[digest(name)];
          if(!e||e.size!==size||e.crc!==crc||typeof e.hash!=="string")return false;
          return this.cached(e,to,0o600);
        },
        record:async(name,entry,output)=>{
          const handle=await fs.open(output,flags);
          try{
            // The new archive may contain data already cached under a different entry name.
            const blob=path.join(this.root,entry.hash);
            if(!await fs.lstat(blob).catch(()=>undefined))await this.remember(handle,entry);
            index[digest(name)]=entry;
            changed=true;
          }finally{await handle.close();}
        },
      });
      if(changed){
        const tmp=path.join(this.root,"."+randomUUID()+".tmp");
        try{
          await fs.writeFile(tmp,JSON.stringify(index),{flag:"wx",mode:0o600});
          await fs.rename(tmp,file);
        }catch{await fs.unlink(tmp).catch(()=>{});}
      }
      return result;
    });
  }

  private async serial<T>(key:string,run:()=>Promise<T>):Promise<T>{
    const previous=this.locks.get(key);
    let release!:()=>void;
    const lock=new Promise<void>(r=>{release=r;});
    this.locks.set(key,lock);
    await previous;
    try{
      return await run();
    }finally{release();if(this.locks.get(key)===lock)this.locks.delete(key);}
  }
}

export interface ArchiveCache {
  restore(name:string,size:number,crc:number,to:string):Promise<boolean>;
  record(name:string,entry:Entry,output:string):Promise<void>;
}
