import {createHash} from "node:crypto";
import type {AttachmentStore, ArchiveCache} from "./attachment-store";
import { promises as fs, createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import * as yauzl from "yauzl";
import type { ShareBatch, SharePreview, ShareQuote } from "../../shared/share";
import { SHARE_TEXT_LIMIT } from "../../shared/share";
import { MAX_USER_IMAGES } from "../../../../src/limits";
import { sortPickedFiles } from "../attach-files";
import { MAX_IMPORT_BYTES } from "../workspace-import";

// The DefinitelyTyped definitions predate yauzl 3's streaming iterator.
interface Archive extends yauzl.ZipFile {
  eachEntry():AsyncIterable<yauzl.Entry>;
  openReadStreamPromise(entry:yauzl.Entry):Promise<import("node:stream").Readable>;
}
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const previewLimit=32768;
const textFile=/\.txt$/i;
const picture=/\.(png|jpe?g|webp|gif)$/i;
const archive=/\.zip$/i;
const safeName=(name:string)=>name.length>0 && !name.startsWith(".") && !/[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name);
async function textPreview(stream:NodeJS.ReadableStream & AsyncIterable<Buffer>) {
  const chunks:Buffer[]=[];
  let length=0;
  for await(const chunk of stream){
    chunks.push(chunk.subarray(0,previewLimit-length));
    length+=chunk.length;
    if(length>=previewLimit)break;
  }
  return Buffer.concat(chunks).toString("utf8")+(length>=previewLimit?"\n…（仅预览前 32 KiB）":"");
}
async function excerpt(file:string){
  const stream=createReadStream(file,{end:SHARE_TEXT_LIMIT*4,encoding:"utf8"});
  let text="";
  for await(const chunk of stream){
    text+=chunk;
    if(text.length>SHARE_TEXT_LIMIT)break;
  }
  return text.slice(0,SHARE_TEXT_LIMIT+1);
}
async function inspect(file:string, destination?:string, cache?:ArchiveCache):Promise<SharePreview & {entry?:string}>{
  const name=path.basename(file);
  if(textFile.test(name)){
    return {name,text:await textPreview(createReadStream(file,{end:previewLimit-1}))};
  }
  if(!archive.test(name))return {name};
  const zip=await new Promise<Archive>((resolve,reject)=>yauzl.open(file,{lazyEntries:true,strictFileNames:true,autoClose:false},
    (err,z)=>err?reject(err):resolve(z as Archive)));
  try{
    if(zip.entryCount>1000)throw Error("压缩包条目过多");
    const entries:yauzl.Entry[]=[];
    let bytes=0;
    const seen=new Set<string>();
    for await(const entry of zip.eachEntry()){
      const parts=entry.fileName.replace(/\/$/,"").split("/");
      const key=entry.fileName.normalize("NFC").toLowerCase();
      if(parts[0]==="__MACOSX"||parts.at(-1)===".DS_Store")continue;
      if(parts.length>12||entry.fileName.length>512||!parts.every(safeName)||seen.has(key)||
        entry.isEncrypted()||((entry.externalFileAttributes>>>16)&0xf000)===0xa000)throw Error("不支持该压缩包");
      seen.add(key);
      if(entry.fileName.endsWith("/"))continue;
      bytes+=entry.uncompressedSize;
      if(bytes>256*1024*1024)throw Error("解压后超过 256 MiB");
      entries.push(entry);
    }
    const transcript=entries.find(e=>path.posix.basename(e.fileName)==="聊天记录.txt")??entries.find(e=>textFile.test(e.fileName));
    if(!transcript)return {name,warning:"未找到 TXT，将保留原始 ZIP。"};
    if(!destination)return {name,entries:entries.map(e=>e.fileName),text:await textPreview(await zip.openReadStreamPromise(transcript))};
    await fs.mkdir(destination,{mode:0o700});
    for(const entry of entries){
      const output=path.join(destination,entry.fileName);
      await fs.mkdir(path.dirname(output),{recursive:true,mode:0o700});
      if(await cache?.restore(entry.fileName,entry.uncompressedSize,entry.crc32,output))continue;
      const hash=createHash("sha256");
      const stream=await zip.openReadStreamPromise(entry);
      let sum=0;
      stream.on("data",chunk=>{sum=crc32(chunk,sum);hash.update(chunk);});
      await pipeline(stream,createWriteStream(output,{flags:"wx",mode:0o600}));
      if(sum!==entry.crc32)throw Error("压缩包内容校验失败");
      await cache?.record(entry.fileName,{hash:hash.digest("hex"),crc:sum,size:entry.uncompressedSize},output).catch(()=>{});
    }
    const index={transcript:transcript.fileName,files:entries.map(e=>({path:e.fileName,bytes:e.uncompressedSize}))};
    await fs.writeFile(path.join(destination,"HCX-文件索引.json"),JSON.stringify(index,null,2),{flag:"wx",mode:0o600});
    return {name,entries:entries.map(e=>e.fileName),entry:transcript.fileName,
      text:await excerpt(path.join(destination,transcript.fileName))};
  }finally{zip.close();}
}

export class ShareInbox {
  constructor(private root:string,private store?:AttachmentStore){}
  private async batch(id:string):Promise<ShareBatch>{
    if(typeof id!=="string"||!uuid.test(id))throw Error("无效分享");
    const dir=path.join(this.root,id);
    const stat=await fs.lstat(dir);
    if(!stat.isDirectory())throw Error("分享不可用");
    const all=await fs.readdir(dir);
    const names=all.filter(n=>n!==".open").sort((a,b)=>a.localeCompare(b,"zh",{numeric:true}));
    if(!names.length||names.length>100)throw Error("分享数量异常");
    let bytes=0;
    for(const name of names){
      const info=await fs.lstat(path.join(dir,name));
      bytes+=info.size;
      if(!safeName(name)||!info.isFile()||info.nlink!==1||bytes>MAX_IMPORT_BYTES)throw Error("分享文件无效");
    }
    return {id,names,bytes,created:stat.birthtimeMs,open:all.includes(".open")};
  }
  async list(){
    let dirs;
    try{dirs=await fs.readdir(this.root,{withFileTypes:true});}
    catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return [];throw e;}
    const rows:ShareBatch[]=[];
    for(const d of dirs)if(d.isDirectory()&&uuid.test(d.name)){
      try{rows.push(await this.batch(d.name));}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
    }
    return rows.sort((a,b)=>b.created-a.created);
  }
  async preview(id:string){
    const row=await this.batch(id);
    const results:SharePreview[]=[];
    for(const name of row.names){
      try{results.push(await inspect(path.join(this.root,id,name)));}
      catch{results.push({name,warning:"无法安全预览，请只导入原件。"});}
    }
    if(row.open)await fs.rm(path.join(this.root,id,".open"),{force:true});
    return results;
  }
  async remove(id:string){
    await this.batch(id);
    await fs.rm(path.join(this.root,id),{recursive:true});
  }
  async import(ids:string[],expand:boolean,copy:(files:string[])=>Promise<string[]>){
    if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length)throw Error("请选择 1 至 100 批资料");
    const sources:string[]=[];
    let bytes=0;
    for(const id of ids){
      const row=await this.batch(id);
      bytes+=row.bytes;
      for(const name of row.names)sources.push(path.join(this.root,id,name));
    }
    if(bytes>MAX_IMPORT_BYTES||sources.length>100)throw Error("每次最多 100 个文件、1 GB");
    if(sources.length<=MAX_USER_IMAGES&&sources.every(f=>picture.test(f))){
      const picked=await sortPickedFiles(sources,{relative:async()=>{throw Error("收件箱");}});
      if(picked.images.length===sources.length)return {paths:[],images:picked.images};
    }
    const temp=await fs.mkdtemp(path.join(os.tmpdir(),"hcx-inbox-"));
    try{
      const files:string[]=[];
      const quotes:ShareQuote[]=[];
      for(const file of sources){
        if(expand&&archive.test(file)){
          const dir=path.join(temp,"分享记录-"+(files.length+1));
          try{
            const result=this.store?await this.store.archive(file,cache=>inspect(file,dir,cache)):await inspect(file,dir);
            if(result.entries){
              for(const entry of result.entries) {
                bytes+=(await fs.stat(path.join(dir,entry))).size;
                if(bytes>MAX_IMPORT_BYTES)throw Error();
              }
              quotes.push({index:files.length,entry:result.entry,text:result.text??""});
              files.push(dir);
              continue;
            }
          }catch{throw Error("解压或校验失败。取消展开 ZIP 可仅添加原件。");}
        }
        if(textFile.test(file))quotes.push({index:files.length,text:await excerpt(file)});
        files.push(file);
      }
      return {paths:await copy(files),images:[],quotes};
    }finally{await fs.rm(temp,{recursive:true,force:true});}
  }
}
