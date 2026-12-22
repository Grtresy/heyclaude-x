import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,readdir,stat} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {AttachmentStore} from "../src/main/custom/attachment-store";

test("non-cloning copies pin their source, validate destinations and never overwrite",async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),"hcx-fallback-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,"cache"),src=path.join(dir,"input"),out=path.join(dir,"copy");
  const cache=new AttachmentStore(root,()=>false);
  const bytes=Buffer.alloc(700000,19);
  await writeFile(src,bytes);
  const check=()=>{};
  await assert.rejects(cache.copy(src,out,()=>{throw Error("target moved");}),/target moved/);
  await cache.copy(src,out,check);
  await writeFile(src,"changed");
  assert.deepEqual(await readFile(out),bytes);
  assert.equal((await stat(out)).nlink,1);
  await assert.rejects(cache.copy(src,out,check),{code:"EEXIST"});
  assert.deepEqual(await readFile(out),bytes);
  if(process.platform!=="win32"){
    const alias=path.join(dir,"alias");
    await symlink(src,alias);
    await assert.rejects(cache.copy(alias,out+"2",check));
  }
});

test("eviction and manual clear touch only cache objects, never the original or user files",async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),"hcx-cache-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,"cache");
  await mkdir(root,{mode:0o700});
  const cache=new AttachmentStore(root,()=>false,15);
  for(const name of ["a".repeat(64),"b".repeat(64),"keep"]){
    await writeFile(path.join(root,name),Buffer.alloc(12));
  }
  await cache.prune();
  assert.equal((await readdir(root)).length,2);
  await cache.prune(true);
  assert.deepEqual(await readdir(root),["keep"]);
});
