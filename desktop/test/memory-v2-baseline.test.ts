import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { turnLab } from "./fixtures/turn-lab";
import { diagnose, questions, route } from "./fixtures/memory-v2";
import { Knowledge } from "../src/main/custom/memory/knowledge";
import { PrivateHistory } from "../src/main/custom/memory/history";
import { ConversationEvidence } from "../src/main/custom/memory/delivery";
import { MemoryTransport } from "../src/main/custom/memory/transport";
import { assistantContract, acceptsContext, withReferences } from "../../src/server/project-tools";
import type { SessionMeta } from "../src/shared/types";

test("route-1: distinguish selection, delivery and answer quality, including the gold-evidence control",()=>{
  for(const q of questions) {
    const gold=q.required;
    if(gold.length) {
      assert.equal(diagnose(gold,[],[]),"not_retrieved");
      assert.equal(diagnose(gold,gold,[]),"not_sent");
    }
    assert.equal(diagnose(gold,gold,gold),"unscored");
    assert.equal(diagnose(gold,gold,gold,"wrong"),"answer_error");
    assert.equal(diagnose(gold,gold,gold,"supported"),"supported");
  }
});
test("route-1 V1: approved private prose is not an unconditional handoff; a legacy peer keeps ordinary chat",async t=>{
  const x=turnLab(t), db={catalog:x.catalog,...x.db}, book=new Knowledge(db),bank=new PrivateHistory("A",x.userData);
  book.saveSettings(book.revision,{enabled:true,preferences:{},history:true,extract:false,background:false});
  const s={owner:"A",identity:x.full.destination,project:x.scope.id};
  const meta=():SessionMeta=>({surface:"chat",id:randomUUID(),connectionId:"A",memoryIdentity:s.identity,
    conversationKey:randomUUID(),title:route.name,projectId:s.project,workspace:x.root,model:"test",createdAt:1,updatedAt:1});
  const other=x.add(x.b);
  x.catalog.allow(other.id,"B","full");
  x.file("纪要.txt",route.other.text,x.b);
  mkdirSync(bank.dir,{recursive:true});
  const include=async (r:{id:string;text:string})=>{
    const m=meta();
    writeFileSync(path.join(bank.dir,m.id+".json"),JSON.stringify({meta:m,items:[
      {kind:"user",id:r.id,at:1,text:r.text,delivery:"delivered",memorySource:true},
      {kind:"turn",id:randomUUID(),at:3,subtype:"success"},
    ]}));
    assert(await bank.include(s,m.id,m.conversationKey!,async()=>true));
  };
  await include(route.plan);await include(route.revision);
  await x.index.scan();
  const caps={assistantSurfaceV1:true,userMessageStatus:true,contextV1:true,projectBriefV1:true};
  const old=assistantContract();
  assert(acceptsContext(old,{type:"user_message",id:randomUUID(),text:"继续吧"},false));
  const client=new MemoryTransport(new ConversationEvidence({db,book,bank:()=>bank,current:()=>true}),()=>{});
  const m=meta();
  client.offer(m,false);
  client.ready({type:"ready",sessionId:m.id,model:"test",secret:"mock",nativeAuto:false,resumed:false},m);
  assert.equal(client.begin(m,randomUUID(),"继续吧",()=>true),undefined);
  for(const q of questions.slice(0,3)){
    if(q.step===3){x.file("散记.txt",route.note.text);await x.index.scan();}
    if(q.step===4)await include(route.correction);
    const metrics=[];
    for(let n=0;n<3;n++) {
      const fresh=new ConversationEvidence({db,book,bank:()=>bank,current:()=>true});
      const id=randomUUID(), start=performance.now();
      const job=fresh.begin({meta:meta(),text:q.text,id,valid:()=>true,read:false,brief:true})!;
      const result=await job.prepare();
      const msg={type:"user_message" as const,id,text:q.text,...result};
      assert(acceptsContext(assistantContract(caps,"chat"),msg,false));
      assert(!acceptsContext(old,msg,false));
      const frame=withReferences(q.text,msg.contextV1);
      assert(!frame.includes(route.marker));
      const ids=Object.values(route).filter(r=>typeof r==="object"&&frame.includes(r.text)).map(r=>(r as {id:string}).id);
      if(q.step===2)assert(!ids.includes(route.revision.id));
      metrics.push({hits:ids.length,bytes:Buffer.byteLength(JSON.stringify(msg.contextV1)),ms:Math.round(performance.now()-start)});
      job.end();
    }
    assert.equal(new Set(metrics.map(r=>r.hits)).size,1);
    t.diagnostic(JSON.stringify({condition:"v1",step:q.step,metrics}));
  }
});
