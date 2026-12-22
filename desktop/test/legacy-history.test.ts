import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,realpathSync,readdirSync,symlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {LegacyHistory} from "../src/main/custom/memory/v2/legacy";
import {readConversation,readEvidenceTurns} from "../src/main/custom/memory/v2/conversations";
import {TranscriptStore} from "../src/main/transcript-store";

function fixture(t:TestContext){
  const root=realpathSync(mkdtempSync(join(tmpdir(),"legacy-test-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const src=join(root,"old"),dir=join(src,"A","sessions"),target=join(root,"X","sessions");
  for(const d of [dir,target])mkdirSync(d,{recursive:true});
  const scope={root,owner:"X",identity:"1".repeat(64),project:randomUUID()};
  const id=randomUUID(),message=randomUUID();
  const meta={workspace:root,title:"旧项目",id,connectionId:"A",createdAt:1,updatedAt:4};
  const old={meta,resume:{secret:"NO_COPY"},items:[
    {kind:"user",id:message,at:1,text:"请保留旧的设计",delivery:"delivered"},
    {kind:"assistant",id:randomUUID(),at:2,text:"NO_COPY"},
    {kind:"turn",id:randomUUID(),at:3,subtype:"success"},
    {kind:"user",id:randomUUID(),at:4,text:"NO_COPY",delivery:"delivered"}]};
  const file=join(dir,id+".json");
  writeFileSync(file,JSON.stringify(old));
  writeFileSync(join(dir,"index.json"),JSON.stringify({version:2,sessions:{[id]:{meta}}}));
  const tool=new LegacyHistory(src,target,scope);
  return {tool,file,old,scope,target,message};
}
test("selected legacy text is history-only, independently resolvable, repeatable and reversible",async t=>{
  const {tool,file,scope,target,message}=fixture(t);
  const original=readFileSync(file);
  const [r]=tool.preview().rows;
  assert.equal(r.count,1);
  assert.deepEqual(readdirSync(target),[]);
  const batch=tool.apply([r.fingerprint]);
  const store=new TranscriptStore(target);
  store.list();store.flushIndex();
  const [meta]=store.memoryInventory();
  const key=meta.conversationKey!;
  const opt={...scope,directory:target,id:r.id,key,allowed:()=>true};
  const data=readFileSync(join(target,r.id+".json"),"utf8");
  assert.doesNotMatch(data,/NO_COPY|memorySource|resume/);
  assert.equal((await readConversation({...opt,since:"history"})).turns.length,1);
  assert.equal((await readEvidenceTurns(opt,new Set([message]))).turns.length,1);
  await assert.rejects(readConversation({...opt,since:0}));
  await assert.rejects(readConversation({...opt,since:"history",project:randomUUID()}));
  assert.equal(tool.preview().rows[0].status,"same");
  assert.throws(()=>tool.apply([r.fingerprint]));
  assert.equal(tool.rollback(batch,k=>assert.equal(k,key)),1);
  assert.equal(tool.rollback(batch,()=>assert.fail()),0);
  assert.deepEqual(readFileSync(file),original);
  assert.equal(tool.preview().rows[0].status,"new");
});
test("changed source, changed target, symlinks and other workspaces fail closed",async t=>{
  const {tool,file,old,target}=fixture(t);
  const [r]=tool.preview().rows;
  old.items[0].text="确认新的设计";
  writeFileSync(file,JSON.stringify(old));
  assert.throws(()=>tool.apply([r.fingerprint]));
  const batch=tool.apply([tool.preview().rows[0].fingerprint]);
  const dest=join(target,r.id+".json");
  writeFileSync(dest,"{}");
  assert.equal(tool.preview().rows[0].status,"conflict");
  assert.throws(()=>tool.rollback(batch,()=>assert.fail()));
  assert.equal(readFileSync(dest,"utf8"),"{}");
  old.meta.workspace+="/other";
  writeFileSync(file,JSON.stringify(old));
  assert.equal(tool.preview().skipped,1);
  rmSync(file);symlinkSync(dest,file);
  assert.equal(tool.preview().skipped,1);
});
