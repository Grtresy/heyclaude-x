// Run after building desktop on macOS. All input files and sessions are disposable.
import assert from "node:assert/strict";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {Workspace} from "../../src/client/tools";
import {WorkspaceFiles} from "../src/main/workspace-files";
import {importIntoWorkspace} from "../src/main/workspace-import";
import {AttachmentStore,cloneFile} from "../src/main/custom/attachment-store";
import {ChatWorkspaces,managedRoots} from "../src/main/custom/chat-workspaces";
import {ShareInbox} from "../src/main/custom/share-inbox";
import {DraftStore} from "../src/main/drafts";
import {ZipFile} from "yauzl";

assert.equal(process.platform,"darwin");
assert(cloneFile,"run node scripts/build-clone.mjs first");
const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"hcx-clone-lab-")));
const data=path.join(base,"profile"),root=path.join(data,"attachment-cache-v1");
const stats=path.join(base,"stats");
const alloc=(files:string[])=>execFileSync(stats,files,{encoding:"utf8"}).trim().split("\n").map(line=>{
  const [bytes,id]=line.split(" ");return {bytes:Number(bytes),id};
});
const MiB=1024**2;

const digest=(p:string)=>createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const attach=new AttachmentStore(root);
const chat=new ChatWorkspaces("lab",path.join(data,"lab","registry.json"),managedRoots(data,true)[0],data,()=>"lab",new DraftStore({file:path.join(data,"lab","drafts.json")}));
const importer=(dir:string,paths:string[],store=attach)=>importIntoWorkspace(paths,new WorkspaceFiles(new Workspace(dir,{userData:data})).importTarget(),{userData:data,attachments:store});
async function session(files:string[],store=attach){
  const d=chat.prepare(undefined,new Set(),true);
  const names=await chat.attach(d.draftId,dir=>importer(dir,files,store));
  let workspace="";
  await chat.launch(d.draftId,randomUUID(),async req=>{workspace=req.workspace;req.seal();});
  return names.map(n=>path.join(workspace,n));
}
try{
  execFileSync("/usr/bin/clang",["test/fixtures/apfs-stats.c","-o",stats]);
  const src=path.join(base,"original.bin");
  const size=64*MiB;
  fs.writeFileSync(src,randomBytes(size));
  const original=digest(src);
  const plain=new AttachmentStore(root,()=>false);

  const controls:string[]=[];
  for(let i=0;i<5;i++)controls.push(...await session([src],plain));
  const control=alloc(controls);

  const clones:string[]=[];
  for(let i=0;i<5;i++)clones.push(...await session([src]));

  const physical=alloc([src,path.join(root,original),...clones]);
  const sum=(rows:ReturnType<typeof alloc>)=>rows.reduce((n,r)=>n+r.bytes,0);
  console.log({logicalPerGroup:5*size,controlPrivate:sum(control),clonePrivate:sum(physical),physical});
  assert.equal(sum(control),5*size);
  assert.equal(new Set(physical.map(r=>r.id)).size,1);
  assert.equal(sum(physical),0);
  assert.equal(new Set([src,...clones].map(p=>fs.statSync(p).ino)).size,6);
  for(const f of clones)assert.equal(fs.statSync(f).nlink,1);
  const fd=fs.openSync(clones[0],"r+");
  fs.writeSync(fd,Buffer.alloc(MiB,42),0,MiB,2*MiB);fs.fsyncSync(fd);fs.closeSync(fd);
  const after=alloc(clones);
  console.log("after 1MiB in-place write",after);
  assert.equal(after[0].bytes,MiB);
  assert.equal(sum(after.slice(1)),0);
  assert.notEqual(digest(clones[0]),original);
  for(const file of [src,...clones.slice(1)])assert.equal(digest(file),original);
  // Different source inode, title and parent; reuse by content, including after restart.
  const second=path.join(base,"different.bin");
  fs.writeFileSync(second,fs.readFileSync(src));
  const [other]=await session([second],new AttachmentStore(root));
  assert.equal(alloc([other])[0].id,physical[0].id);
  // Same-size damage must not leak to the next session.
  const blob=path.join(root,original);
  const corrupt=fs.openSync(blob,"r+");
  fs.writeSync(corrupt,Buffer.from("damaged"));fs.closeSync(corrupt);
  const [repaired]=await session([second]);
  assert.equal(digest(repaired),original);
  assert.equal(digest(blob),original);
  fs.unlinkSync(clones[0]);fs.unlinkSync(src);
  await attach.prune(true);
  assert.deepEqual(fs.readdirSync(root),[]);
  for(const file of [...clones.slice(1),other])assert.equal(digest(file),original);

  const inboxDir=path.join(base,"inbox"),id=randomUUID(),batch=path.join(inboxDir,id);
  fs.mkdirSync(batch,{recursive:true});
  const zip=path.join(batch,"1-聊天记录.zip");
  execFileSync("python3",["-c",`import sys,zipfile
with zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:
 z.writestr("聊天记录.txt","模拟分享")
 z.write(sys.argv[2],"文件/附件.bin")`,zip,second]);
  let inflated=0;
  const proto=ZipFile.prototype as ZipFile & {openReadStreamPromise:(...args:unknown[])=>Promise<unknown>};
  const open=proto.openReadStreamPromise;
  proto.openReadStreamPromise=function(...args){inflated++;return open.apply(this,args);};
  const inbox=new ShareInbox(inboxDir,attach);
  const importZip=(box:ShareInbox)=>box.import([id],true,paths=>session(paths));
  const a=await importZip(inbox);
  const first=inflated;
  const b=await importZip(new ShareInbox(inboxDir,new AttachmentStore(root)));
  assert.equal(first,2);assert.equal(inflated,first);
  console.log("ZIP streams opened per import",first,inflated-first);
  proto.openReadStreamPromise=open;
  const docs=[a,b].map(r=>path.join(r.paths[0],"文件/附件.bin"));
  const zstats=alloc(docs);
  console.log("ZIP media",zstats);assert.equal(zstats[0].id,zstats[1].id);
  fs.writeFileSync(docs[0],"changed");
  await inbox.remove(id);
  await attach.prune(true);
  assert.equal(digest(docs[1]),original);

  const draft=new DraftStore({file:path.join(data,"drafts.json")});
  const image=randomBytes(MiB);
  draft.setImages("A",[image]);draft.setImages("B",[image]);draft.flush();
  const dir=path.join(data,"draft-images");
  const draftStats=alloc(fs.readdirSync(dir).map(name=>path.join(dir,name)));
  console.log("draft image sets",draftStats);
  assert.equal(draftStats.length,2);assert.equal(draftStats[0].id,draftStats[1].id);
  draft.delete("A");draft.flush();
  assert.deepEqual(draft.getImages("B"),[image]);
  console.log("Isolation, deletion, cache eviction and restart checks passed");
}finally{fs.rmSync(base,{recursive:true,force:true});}
