import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { indexPermission } from "../src/main/custom/memory/catalog";
import { projectLab } from "./fixtures/project-lab";
import { checkFile, inventory, readSource } from "../src/main/custom/memory/paths";

test("separate project identities and independent grants, reconnect, expiration by removal, no grant on restart",t=>{
  const {catalog,open,scope,profiles,add,b}=projectLab(t);
  const other=add(b);
  assert.notEqual(scope.id,other.id);
  const a=catalog.allow(scope.id,"A","excerpts")!;
  const same=catalog.allow(scope.id,"B","full")!;
  assert(!catalog.access(other.id,"A"));
  assert(catalog.valid(same));
  profiles.set("A","new output");
  assert(!catalog.valid(a));
  profiles.set("A","first");
  assert(!catalog.valid(a));
  assert(catalog.valid(same));
  assert.equal(open().list("B")[0].access,"local");
  const replacement=catalog.allow(scope.id,"A","full")!;
  catalog.revoke(undefined,"A");
  assert(!catalog.valid(replacement));
  assert(catalog.valid(same));
  catalog.configure(scope.id,{exclude:"notes.md"});
  assert(!catalog.valid(same));
  assert.deepEqual(open().get(scope.id).excluded,["notes.md"]);
  const json=path.join(catalog.home,"catalog.json");
  if (process.platform!=="win32") assert.equal(statSync(json).mode & 0o777,0o600);
  assert(!readFileSync(json,"utf8").includes(same.id));
});

test("untrusted folders, overlapping roots, changed folder and paused policy fail closed",t=>{
  const {catalog,scope,root,userData,managed,base,b,add}=projectLab(t);
  const nested=path.join(root,"nested");
  mkdirSync(nested);
  const link=path.join(base,"alias");
  symlinkSync(b,link,"junction");
  for (const p of [nested,userData,managed,base,root,link]) assert.throws(()=>add(p));
  assert.throws(()=>catalog.configure(scope.id,{exclude:"../other"}));
  const grant=catalog.allow(scope.id,"A","full")!;
  renameSync(root,root+"-old");
  mkdirSync(root);
  assert(!catalog.valid(grant));
  assert.throws(()=>catalog.get(scope.id));
  assert(catalog.list("A")[0].unavailable);
  catalog.configure(scope.id,{enabled:false});
  assert.throws(()=>catalog.configure(scope.id,{enabled:true}));
  assert.throws(()=>catalog.get(scope.id));
  catalog.remove(scope.id);
  assert.deepEqual(catalog.all,[]);
});

test("scan metadata only within scope. No hard links, credentials, omitted paths or old file identity",async t=>{
  const {catalog,scope,file,b,root}=projectLab(t);
  const txt=file("子目录/计划.txt","日程"), outside=file("note.md","other",b);
  for (const rel of ["token.txt","id_rsa.txt",".env.md",".cache/input.md","build/input.md","CLAUDE.md","密码.md","exclude/note.md"]) file(rel,"ignored");
  file("老表.xlsx","skip");
  symlinkSync(b,path.join(root,"alias"),"junction");
  linkSync(outside,path.join(root,"twin.md"));
  const restricted=catalog.configure(scope.id,{formats:["txt"],exclude:"exclude"});
  const controller=new AbortController();
  const found=await inventory(restricted,controller.signal);
  assert.equal(found.entries.length,2);
  const entry=found.entries.find(e=>e.kind==="txt")!;
  assert.equal((await readSource(restricted,entry)).toString(),"日程");
  await assert.rejects(readSource(restricted,found.entries.find(e=>e.kind==="xlsx")!));
  for (const rel of ["../note.md","/plan.txt","alias/note.md","twin.md","exclude/note.md"]) assert.throws(()=>checkFile(restricted,rel));
  renameSync(txt,txt+".old");
  writeFileSync(txt,"替换");
  await assert.rejects(readSource(restricted,entry));
  assert((await inventory(restricted,controller.signal,{depth:1,entries:1,sources:1})).clipped);
  controller.abort();
  await assert.rejects(inventory(restricted,controller.signal));
});

test("failed revocation disables all local reads and sends even on restart, old copy is never silently trusted",t=>{
  const {open,scope}=projectLab(t);
  const broken=open(()=>{ throw new Error("ENOSPC"); });
  const grant=broken.allow(scope.id,"A","full")!;
  assert.throws(()=>broken.configure(scope.id,{enabled:false}));
  assert(!broken.valid(grant));
  assert.throws(()=>broken.get(scope.id));
  assert(existsSync(path.join(broken.home,"catalog.json.blocked")));
  assert.throws(()=>open());
});
test("damaged registry does not overwrite the original",t=>{
  const {catalog,open}=projectLab(t);
  const p=path.join(catalog.home,"catalog.json");
  writeFileSync(p,"broken");
  assert.throws(()=>open());
  assert.equal(readFileSync(p,"utf8"),"broken");
});

test("ranking changes leave the existing authorization and index epoch intact",t=>{
  const {catalog,scope,open}=projectLab(t);
  const a=catalog.allow(scope.id,"A","full")!;
  assert(!catalog.list("A")[0].rerank);
  catalog.setRanking(scope.id,true);
  assert(catalog.valid(a));
  assert.equal(catalog.get(scope.id).epoch,scope.epoch);
  assert(open().get(scope.id).rerank);
  assert.throws(()=>catalog.setRanking(scope.id,"true" as unknown as boolean));
  catalog.setRanking(scope.id,false);
  assert(!open().get(scope.id).rerank);
  assert(catalog.valid(a));
});

test("a listed identity change revokes every old grant even after restoring the original folder",t=>{
  const {catalog,root,scope}=projectLab(t);
  const a=catalog.allow(scope.id,"A","full")!,b=catalog.allow(scope.id,"B","excerpts")!;
  renameSync(root,root+"-old");
  mkdirSync(root);
  assert(catalog.list("A")[0].unavailable);
  renameSync(root,root+"-replacement");
  renameSync(root+"-old",root);
  assert(!catalog.valid(a)&&!catalog.valid(b));
  assert.equal(catalog.list("B")[0].access,"local");
});
test("restrictive publication updates the backup, downgrades cannot reactivate a project",t=>{
  const {catalog,scope,open}=projectLab(t);
  const file=path.join(catalog.home,"catalog.json");
  const before=readFileSync(file);
  catalog.configure(scope.id,{enabled:false,exclude:"sensitive-notes"});
  const current=readFileSync(file);
  assert.deepEqual(readFileSync(file+".previous"),current);
  writeFileSync(file,before);
  assert.throws(()=>open());
  writeFileSync(file,current);
  assert(!open().get(scope.id,true).enabled);
  catalog.remove(scope.id);
  assert(!readFileSync(file+".previous","utf8").includes(scope.root));
});
test("legacy registry migration can only restore a paused scope with all its exclusions",t=>{
  const {catalog,scope,open,userData}=projectLab(t);
  const file=path.join(catalog.home,"catalog.json");
  let backup=0;
  const clearGuards=()=>{
    backup++;
    renameSync(path.join(userData,".memory-checkpoints"),path.join(userData,"guard-backup-"+backup));
    renameSync(file+".head",file+".head-backup-"+backup);
  };
  clearGuards();
  writeFileSync(file,JSON.stringify({schema:1,revision:7,projects:[{...scope,excluded:["test.txt"]}]}));
  const imported=open();
  assert(!imported.get(scope.id,true).enabled);
  assert.deepEqual(imported.get(scope.id,true).excluded,["test.txt"]);
  assert.notEqual(imported.get(scope.id,true).epoch,scope.epoch);
  assert(open().configure(scope.id,{enabled:true}).enabled);
  clearGuards();
  assert.throws(()=>open());
});

test("Linux fixtures avoid excluded scratch roots without relaxing product checks",async()=>{
  const {projectTemp}=await import("./fixtures/project-temp");
  const {hiddenPart}=await import("../src/main/custom/memory/paths");
  assert(hiddenPart("tmp"));
  assert.equal(projectTemp("/tmp","linux","/home/runner/work/_temp"),"/home/runner/work/_temp");
  assert.equal(projectTemp("/tmp/sub","linux","","/work/repo"),"/work/repo");
  assert.equal(projectTemp("/tmp","linux","/tmp/_temp","/tmp/repo","/home/test"),"/home/test");
  assert.equal(projectTemp("/tmp","linux","/tmp/_temp","/tmp/repo","/root"),"/home");
  assert.equal(projectTemp("/var/tmp","linux","/x/.build","/work/repo"),"/work/repo");
  assert.equal(projectTemp("/home/test/scratch","linux","/runner"),"/home/test/scratch");
  assert.equal(projectTemp("/private/tmp","darwin","/runner"),"/private/tmp");
});

test("worker reads only the checked current registration, including after lost stop or stale restore",t=>{
  const {catalog,scope,add,b}=projectLab(t);
  const check=indexPermission(catalog.home,scope);
  const json=path.join(catalog.home,"catalog.json");
  const old=readFileSync(json);
  check();
  add(b);
  catalog.setRanking(scope.id,true);
  check();
  assert.throws(indexPermission(catalog.home,{...scope,excluded:["new.md"]}));
  catalog.configure(scope.id,{enabled:false});
  assert.throws(check);
  const next=catalog.configure(scope.id,{enabled:true});
  assert.throws(check);
  indexPermission(catalog.home,next)();
  writeFileSync(json,old);
  assert.throws(check);
  assert.deepEqual(readFileSync(json),old);
});

test("Windows path policy precedes filesystem access at selection, restore and narrowing",async t=>{
  const {scope,safety}=projectLab(t);
  const {projectRoot,verifyRoot,grantFolder}=await import("../src/main/custom/memory/paths");
  const platform=Object.getOwnPropertyDescriptor(process,"platform")!;
  try {
    Object.defineProperty(process,"platform",{...platform,value:"win32"});
    for (const raw of ["\\\\example.invalid\\folder\\team","\\\\?\\C:\\selection","C:\\docs\\AUX.md","C:\\Windows\\System32","C:\\PROGRA~1\\Logs"]) {
      const reason=/普通本地磁盘路径|请避开系统目录/;
      assert.throws(()=>projectRoot(raw,safety),reason);
      assert.throws(()=>verifyRoot({...scope,root:raw}),reason);
      assert.throws(()=>grantFolder(scope,raw),reason);
    }
  } finally { Object.defineProperty(process,"platform",platform); }
});

test("persistent grants require the original directory, owner, epoch and destination",t=>{
  const {catalog,open,scope,profiles}=projectLab(t);
  const initial=catalog.allow(scope.id,"A","full",undefined,true)!;
  catalog.rememberPolicy(initial,"b".repeat(64));
  const next=open();
  assert(!next.access(scope.id,"A"));
  assert.equal(next.restore("B").length,0);
  const [restored]=next.restore("A");
  assert(restored.auth.persistent);
  assert.notEqual(initial.id,restored.auth.id);
  assert.equal(restored.policy,"b".repeat(64));
  profiles.set("A","changed");
  assert(!next.valid(restored.auth));
  profiles.set("A","first");
  const reopened=open();
  assert.equal(reopened.restore("A").length,0);
  reopened.allow(scope.id,"A","full",undefined,true);
  reopened.allow(scope.id,"A","local");
  assert.equal(open().restore("A").length,0);
  reopened.allow(scope.id,"A","full",undefined,true);
  reopened.configure(scope.id,{exclude:"demo.md"});
  assert.equal(open().restore("A").length,0);
});

test("Code can discover only an exact persistently trusted project for its own connection",t=>{
  const {catalog,scope,profiles}=projectLab(t);
  const find=()=>catalog.codeProject(scope.root,"A");
  catalog.allow(scope.id,"A","full");
  assert.equal(find(),undefined);
  catalog.allow(scope.id,"A","full",undefined,true);
  assert.equal(find(),scope.id);
  assert.equal(catalog.codeProject(scope.root,"B"),undefined);
  assert.equal(catalog.codeProject(path.join(scope.root,"child"),"A"),undefined);
  profiles.set("A","different");
  assert.equal(find(),undefined);
});
