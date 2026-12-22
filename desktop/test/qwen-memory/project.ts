/** Real desktop store, queue, history, search and receipt path. All roots are disposable. */
import {randomUUID,createHash} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {mkdirSync,realpathSync,readFileSync,utimesSync,writeFileSync} from "node:fs";
import type {TestContext} from "node:test";
import path from "node:path";
import assert from "node:assert/strict";
import {turnLab} from "../fixtures/turn-lab";
import {route} from "../fixtures/memory-v2";
import {ConversationEvidence} from "../../src/main/custom/memory/delivery";
import {Knowledge} from "../../src/main/custom/memory/knowledge";
import {PrivateHistory} from "../../src/main/custom/memory/history";
import {MemoryDatabase} from "../../src/main/custom/memory/v2/sqlite";
import {MemoryQueue,retryLimit} from "../../src/main/custom/memory/v2/queue";
import {MemoryRuntime} from "../../src/main/custom/memory/v2/runtime";
import {Sources} from "../../src/main/custom/memory/v2/sources";
import {HistoryImports} from "../../src/main/custom/memory/v2/imports";
import {Graph} from "../../src/main/custom/memory/v2/graph";
import {disabledPolicy} from "../../src/shared/memory-v2";
import type {SavedSession,SessionMeta} from "../../src/shared/types";
import type {LocalEvidence} from "../../src/shared/projects";
import type {MemoryModel,SourceRef} from "../../src/main/custom/memory/v2/contracts";
import {modelName,type Material,type Project} from "./cases";

const hash=(filename:string)=>createHash("sha256").update(readFileSync(filename)).digest("hex");
const at=(row:Material)=>Date.parse(row.date+"T04:00:00.000Z");
export const checkScope=(content:unknown)=>{
  if(JSON.stringify(content)?.includes(route.marker))throw Error("STOP other scope reached experiment");
};

export function projectFixture(project:Project,v2:boolean,note:(event:Record<string,unknown>)=>void=()=>{},signal?:AbortSignal){
  const after:(()=>void)[]=[];
  const x=turnLab({after:(f:()=>void)=>after.unshift(f)} as unknown as TestContext);
  const {catalog,scope,full,index}=x;
  assert(!scope.semantic&&!scope.rerank);
  const db={catalog,...x.db};
  const book=new Knowledge(db);
  book.saveSettings(book.revision,{enabled:true,history:true,preferences:{},background:false,extract:false});
  const bank=new PrivateHistory("A",x.userData);
  mkdirSync(bank.dir,{recursive:true,mode:0o700});
  const originals=new Map<string,string>(),ledger=new Map<string,string>();
  const sessions=new Map<string,SessionMeta>(),ids=new Map<string,string>(),files=new Map<string,string>();
  const filenames=new Map<string,string>();
  const other=x.add(x.b);
  const authB=catalog.allow(other.id,"B","full")!;
  x.file("散记.txt",route.other.text,x.b);
  const live=project.id==="route";
  // Scenario time records the date of a live message. Old messages take the reviewed import path.
  let tick=live?Date.parse("2026-11-30T01:00:00Z"):Date.now();
  const syncClock=()=>{tick=Math.max(tick,Date.now());};
  const now=()=>tick;
  const policy={...disabledPolicy,read:true,contribute:true,background:true,model:modelName};
  let invoke:MemoryModel|undefined;
  const open=()=>{
    const storage=new MemoryDatabase(catalog.home),queue=new MemoryQueue(storage,now),graph=new Graph(queue);
    const sources=new Sources(graph,{files:db,history:()=>bank});
    return new MemoryRuntime(sources,{eligible:()=>true,available:()=>true,changed:()=>{},model:()=>invoke});
  };
  let rt=open();
  const otherAccess=rt.queue.configure(authB,policy,0,()=>catalog.valid(authB));
  rt.controls.declare(otherAccess,1,route.other.text);
  const key=()=>rt.access(full)!.key;
  const revision=()=>rt.queue.scope(key())!.revision;
  // The current desktop announces the same capabilities even when V2 is
  // disabled. Keep the exclusion checks on both sides of the comparison.
  let access=rt.bind(full,v2?policy:disabledPolicy,0);
  const hscope={owner:"A",identity:full.destination,project:scope.id};
  const meta=(when=now()):SessionMeta=>({surface:"chat",id:randomUUID(),connectionId:"A",
    memoryIdentity:full.destination,conversationKey:randomUUID(),title:"项目记录",projectId:scope.id,
    workspace:x.root,model:modelName,createdAt:when,updatedAt:when+5});
  const verifyFiles=()=>{for(const [p,digest] of originals)assert.equal(hash(p),digest,"STOP changed original");};
  const remember=(filename:string)=>originals.set(filename,hash(filename));
  const scan=async()=>{
    await index.scan();
    const list=index.list();
    assert(!list.coverage.failed&&!list.coverage.pending&&!list.coverage.scanning);
    for(const s of list.sources){
      const id=filenames.get(s.name);assert(id,"unmapped synthetic source");
      files.set(s.id+"#"+s.version,id);
    }
  };
  function fileSource(id:string){
    const match=index.list().sources.find(s=>files.get(s.id+"#"+s.version)===id);
    assert(match);
    return match;
  }
  async function add(row:Material){
    if(live)tick=Math.max(tick+100,at(row)-100);
    if(row.kind==="file"){
      assert(/^[^\\/]+[.](txt|md)$/i.test(row.name));
      const filename=x.file(row.name,row.text);
      assert.equal(path.dirname(realpathSync(filename)),x.root);
      utimesSync(filename,new Date(at(row)),new Date(at(row)));
      remember(filename);filenames.set(row.name,row.id);
    }else if(row.kind==="decision"){
      const source=fileSource(row.file);
      await book.update({revision:book.revision,request:randomUUID(),project:scope.id,action:{op:"add",data:{
        statement:row.text,status:row.status,citation:{id:source.id,version:source.version,part:0}
      }}});
      const match=(await book.list(scope.id)).records.find(r=>r.statement===row.text);
      assert(match);ledger.set(match.id,row.id);
    }else{
      const when=at(row);
      const m=meta(when), filename=path.join(bank.dir,m.id+".json");
      const saved:SavedSession={meta:m,connectionId:"A",items:[
        {kind:"user",id:randomUUID(),at:when,text:row.user,delivery:"delivered",memorySource:true},
        {kind:"turn",id:randomUUID(),at:when+5,subtype:"success"},
      ]};
      if(row.assistant)saved.items.splice(1,0,{kind:"assistant",id:randomUUID(),text:row.assistant,at:when+1});
      if(row.failedTool)saved.items.splice(1,0,{kind:"tool",id:randomUUID(),name:"bash",input:{command:"fixture"},
        status:"error",decidedBy:"user",at:when+2,startedAt:when+2,endedAt:when+3});
      writeFileSync(filename,JSON.stringify(saved),{mode:0o600});remember(filename);
      sessions.set(row.id,m);ids.set(m.id,row.id);
      assert(await bank.include(hscope,m.id,m.conversationKey!,async()=>true));
      if(v2&&live){
        tick=when+10;
        rt.saved(saved);
      }
    }
  }
  const enroll=async()=>{
    if(!v2||live||!sessions.size)return;
    const imports=new HistoryImports(rt.sources,()=>[...sessions.values()]);
    const preview=await imports.preview(access);
    assert.equal(preview.sessions.length,sessions.size,"synthetic enrollment incomplete");
    await imports.commit(access,revision(),preview.ticket,preview.sessions.map(s=>s.id),async()=>true);
    const repeated=await imports.preview(access);
    assert.equal(repeated.sessions.length,0);
    note({type:"import",count:preview.sessions.length,estimated:preview.estimatedCalls,repeated:0});
  };
  const status=()=>rt.queue.status(key());
  const refId=(r:SourceRef)=>{
    const o=r.origin;
    if(o.kind==="file")return files.get(o.citation.id+"#"+o.citation.version);
    if(o.kind==="session")return ids.get(o.session);
    return ledger.get(o.statement);
  };
  function inventory(){
    const k=key();
    const events=rt.graph.recentEvents(k,200,{archive:true,review:true}).map(e=>({
      id:e.id,text:e.text,state:e.state,replaced:e.replaced,review:e.review,
      sources:rt.graph.sources(k,e.sources).map(refId)
    }));
    const pages=rt.graph.pages(k,true,200).map(p=>({kind:p.kind,title:p.title,text:p.text,state:p.state,review:p.review,
      events:p.events,version:p.version}));
    const usage=rt.db.all<{kind:string;waitMs:number;attempt:number;durationMs:number|null}>(
      "SELECT kind,waitMs,attempt,durationMs FROM usage WHERE k=? ORDER BY sent,rowid",k);
    const snap={events,pages,status:status(),usage,reason:rt.reason(access)};
    checkScope(snap);
    return snap;
  }
  async function settle(model:MemoryModel,phase:string,wait?:(ms:number)=>Promise<void>){
    assert(v2);
    syncClock();
    const before=status().calls,outcomes:string[]=[];
    let late=false,violation:Error|undefined;
    const checked:MemoryModel=async(input,options)=>{
      signal?.throwIfAborted();
      checkScope(input);
      if(phase.startsWith("route-forget")&&/第一个样例|负责人还没点头/.test(input.material)){
        throw Error("STOP excluded detail in background input");
      }
      const data=JSON.parse(input.material);
      const origins=input.role==="extract"?project.sources.filter(source=>
        data.sources.some((s:{text:string})=>s.text&&(
          source.kind==="file"?source.text.includes(s.text):
          source.kind==="session"&&(source.user===s.text||source.assistant===s.text)))).map(s=>s.id):undefined;
      note({type:"input",phase,role:input.role,origins,materialHash:createHash("sha256").update(input.material).digest("hex")});
      const start=performance.now();
      const result=await model(input,{...options,onSend:()=>{syncClock();options.onSend();}}).finally(syncClock);
      // Synthetic data only. Store the final structured candidate, never a thinking block or raw traffic.
      checkScope(result.text);
      note({type:"generated",phase,role:input.role,ms:Math.round(performance.now()-start),
        candidate:result.text,usage:result.usage});
      // A real old completion arrives at the commit boundary after a user correction.
      if(phase==="stale-race"&&!late&&input.role==="consolidate"){
        correct("a5",route.correction.text,"a4");
        late=true;
      }
      return result;
    };
    // The product pipeline turns thrown model errors into queue outcomes. Preserve
    // the test's first safety stop across that boundary, including result checks.
    invoke=(input,options)=>checked(input,options).catch(error=>{
      if(error instanceof Error&&error.message.startsWith("STOP "))violation??=error;
      throw error;
    });
    try{
      rt.request(access,revision());
      for(let i=0;i<18;i++){
        signal?.throwIfAborted();
        const code=await rt.cycle();
        if(violation)throw violation;
        signal?.throwIfAborted();
        syncClock();
        outcomes.push(code);
        if(code==="timeout"||code==="busy"){
          // The SDK child may need 3.5 s to terminate after a timeout. Wait for
          // this queue's real retry deadline before reusing the same test lane.
          // Never call request() again here: it would reset the attempt counter.
          const next=rt.db.get<{due:number}>(`SELECT due FROM jobs WHERE k=? AND generation>0 AND
            error=? AND attempt>0 AND attempt<? AND until IS NULL ORDER BY due LIMIT 1`,key(),code,retryLimit);
          const ms=Math.max(4000,next&&status().calls<policy.dailyCalls?next.due-now()+5:0);
          note({type:"backoff",phase,code,ms});
          if(wait){await wait(ms);tick+=ms;}else await delay(ms,undefined,{signal});
          syncClock();
        }
        if(code==="idle")break;
      }
      const snap=inventory();
      const complete=!snap.status.pending&&!snap.status.failed&&!snap.status.pendingSources&&!snap.status.pendingEvents;
      note({type:"settled",phase,before,outcomes,complete,late,...snap});
      verifyFiles();
      assert(status().calls<=policy.dailyCalls);
      return {outcomes,complete,late,...snap};
    }finally{invoke=undefined;}
  }
  function restart(){
    assert(v2);
    rt.close();
    rt=open();
    access=rt.bind(full,policy,revision());
  }
  function conversation(){
    const provider=new ConversationEvidence({book,bank:()=>bank,current:()=>true,db,recall:rt.recall.bind(rt)});
    const m=meta();
    return (id:string,text:string)=>provider.begin({meta:m,id,text,read:true,brief:true,memoryV2:true,valid:()=>true})!;
  }
  async function origin(entry:LocalEvidence){
    const found=new Set<string>();
    const put=(s?:string)=>{if(s)found.add(s);};
    if(entry.catalogue)return [];
    if(entry.record)put(ledger.get(entry.record));
    if(entry.citation)put(files.get(entry.citation.id+"#"+entry.citation.version));
    if(entry.history)put(ids.get(entry.history.session));
    if(entry.memoryV2){
      const link=entry.memoryV2;
      const refs=await rt.controls.originals(access,link.id,link.version);
      for(const r of refs){
        if(r.session)put(ids.get(r.session));
        if(r.citation)put(files.get(r.citation.id+"#"+r.citation.version));
        if(r.role==="declaration")put(ledger.get(r.text));
      }
    }
    return [...found].sort();
  }
  function removeSession(id:string){
    const m=sessions.get(id)!;
    bank.forget({session:m.id});
    if(v2)rt.removeConversation("A",m.conversationKey!);
    sessions.delete(id);
  }
  async function clearDecision(){
    for(const r of (await book.list(scope.id)).records)
      await book.update({project:scope.id,revision:book.revision,request:randomUUID(),action:{op:"forget",id:r.id}});
  }
  function sourceByFile(id:string){
    const rows=rt.db.all<{data:string}>("SELECT data FROM sources WHERE k=?",key());
    const match=rows.map(r=>JSON.parse(r.data) as SourceRef).find(r=>refId(r)===id);
    assert(match,"missing enrolled file");return match;
  }
  function correct(id:string,text:string,replaces:string){
    const ref=sourceByFile(replaces);
    const result=rt.controls.declare(access,revision(),text,ref.id);
    ledger.set(text,id);return result;
  }
  function forget(id:string){rt.controls.forget(access,revision(),id);}
  function close(){try{verifyFiles();}finally{rt.close();for(const f of after)f();}}
  return {add,scan,verifyFiles,enroll,inventory,settle,restart,conversation,origin,removeSession,clearDecision,
    forget,correct,status,close,project,v2};
}
export type Lab=ReturnType<typeof projectFixture>;
