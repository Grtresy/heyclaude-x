import { constants,lstatSync,realpathSync,promises as fs } from "node:fs";
import path from "node:path";
import { projectModel } from "../../../shared/project-model";
import { databaseHome, privateFolder } from "./catalog";
import { sha,stamp } from "./paths";

const invalid=()=>new Error("未找到可用的本地 E5 模型，请核对目录、文件及 SHA-256");
export const modelHome=(userData:string)=>path.join(databaseHome(userData),"e5-"+projectModel.revision);
function directory(dir:string) {
  if(!path.isAbsolute(dir) || !lstatSync(dir).isDirectory() || realpathSync.native(dir)!==dir) throw invalid();
}
export function installed(userData:string) {
  try {
    const dir=modelHome(userData);
    directory(dir);
    return projectModel.files.every(f=>{
      const st=lstatSync(path.join(dir,f.name));
      return st.isFile() && st.nlink===1 && st.size>0 && st.size<=f.maximum;
    });
  } catch {return false;}
}
async function checked(dir:string,entry:typeof projectModel.files[number]) {
  const file=path.join(dir,entry.name);
  const before=await fs.lstat(file,{bigint:true});
  if(!before.isFile() || before.nlink!==1n || before.size>BigInt(entry.maximum) || before.size<1n) throw invalid();
  const handle=await fs.open(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
  try {
    if(stamp(await handle.stat({bigint:true}))!==stamp(before)) throw invalid();
    const bytes=Buffer.alloc(Number(before.size));
    for(let offset=0;offset<bytes.length;) {
      const read=await handle.read(bytes,offset,Math.min(bytes.length-offset,1024*1024),offset);
      if(!read.bytesRead) throw invalid();
      offset+=read.bytesRead;
    }
    directory(dir);
    if(stamp(await fs.lstat(file,{bigint:true}))!==stamp(before) || sha(bytes)!==entry.hash) throw invalid();
    return bytes;
  } finally {await handle.close();}
}
export async function modelFiles(dir:string) {
  try {
    directory(dir);
    return [await checked(dir,projectModel.files[0]),await checked(dir,projectModel.files[1])] as const;
  } catch { throw invalid(); }
}
async function erase(dir:string) {
  if(!lstatSync(dir,{throwIfNoEntry:false}))return;
  directory(dir);
  for(const f of projectModel.files) {
    const dest=path.join(dir,f.name);
    const st=lstatSync(dest,{throwIfNoEntry:false});
    if(!st)continue;
    if(!st.isFile() || st.nlink!==1) throw invalid();
    await fs.unlink(dest);
  }
  await fs.rmdir(dir);
}
export async function removeModel(userData:string) {
  const dir=modelHome(userData);
  await erase(dir+".incoming");
  await erase(dir);
}
export async function importModel(userData:string,selected:string) {
  const dir=modelHome(userData),incoming=dir+".incoming";
  if(lstatSync(dir,{throwIfNoEntry:false})) throw new Error("已有本机模型，请先移除");
  const bytes=await modelFiles(selected);
  privateFolder(databaseHome(userData));
  await erase(incoming);
  privateFolder(incoming);
  try {
    for(const [i,f] of projectModel.files.entries()) await fs.writeFile(path.join(incoming,f.name),bytes[i],{flag:"wx",mode:0o600});
    await fs.rename(incoming,dir);
  } catch {
    await erase(incoming);
    throw new Error("无法安装模型，请检查可用磁盘空间");
  }
}
