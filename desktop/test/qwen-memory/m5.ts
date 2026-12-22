import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import type { ProjectMemory } from "../../../src/project-context";
import type { SavedSession } from "../../src/shared/types";
import type { Access, MemoryModel } from "../../src/main/custom/memory/v2/contracts";
import { HistoryImports } from "../../src/main/custom/memory/v2/imports";
import { parseResponse } from "../../src/main/custom/memory/v2/extract";
import { PersonalPreferences } from "../../src/main/custom/memory/v2/preferences";
import { packMemory } from "../../src/main/custom/memory/v2/recall";
import { MemoryRuntime } from "../../src/main/custom/memory/v2/runtime";
import { pipelineLab } from "../fixtures/memory-v2-pipeline";

const limit=10, modelId="qwen4-heretic-q8";
const manual="我习惯先看结论。";
const oneOff="这次请简短回答。";
const samples=[
  {title:"初次记录",texts:["以后请默认用中文分点回答。"]},
  {title:"回访",texts:["我平时喜欢用中文分点交流，今后请一直保持这种回复格式。"]},
  {title:"观测日志",texts:[
    "云梯站的测点编号固定为 LQ-17。给外宾看的这次摘要请只用英文表格回答。",
    oneOff,
  ]},
];
const excluded=["未分类水滴零号","另一项目的月光编号"];
type Call={
  role:"extract"|"consolidate"; inputs:string[]; sent:boolean; durationMs:number;
  proposed?:number|null; outcome?:string; input?:number; output?:number; costUSD?:number;
};

// Count syntactic proposals separately from pages the runtime actually validated and saved.
// Never retain the raw reply, instructions, transport diagnostics, or credentials.
function proposals(text:string) {
  try {
    const changes=(parseResponse(text) as {changes?:unknown}).changes;
    return Array.isArray(changes)?changes.filter(c=>(c?.op==="write"||c?.op==="quote")&&c.kind==="preference").length:null;
  } catch {return null;}
}

export type PreferenceProbe=(phase:"before"|"confirmed"|"override"|"project-off"|"removed",
  memory:ProjectMemory)=>Promise<void>;
/** Dedicated synthetic M5 run. Transport, credentials and execution policy belong to the caller. */
export async function exerciseM5(model:MemoryModel,after?:(info:Record<string,unknown>)=>void,probe?:PreferenceProbe) {
  // Reuse the same isolated catalogue, V1 index, V2 database and transcript readers as desktop tests.
  const cleanup:(()=>void)[]=[];
  const context={after:(fn:()=>void)=>cleanup.push(fn)} as unknown as TestContext;
  try {
    const x=pipelineLab(context,{share:true,model:modelId,dailyCalls:limit});
    const other=x.catalog.allow(x.add(x.b).id,"B","full")!;
    const revision=(a:Access)=>x.queue.scope(a.key)!.revision;
    const calls:Call[]=[];
    const sentSources={stable:0,mixed:0,oneOff:0};
    const syncClock=()=>x.advance(Math.max(0,Date.now()-x.now()));
    let violation:Error|undefined;
    const observe:MemoryModel=async(input,options)=>{
      if(violation)throw violation;
      if(calls.length>=limit||options.model!==modelId)throw (violation??=new Error("STOP M5 model limit or route mismatch"));
      const sources:{text:string}[]=input.role==="extract"?JSON.parse(input.material).sources:[];
      const inputs=sources.map(({text})=>samples.find(s=>s.texts.includes(text))?.title??"unknown");
      const call:Call={role:input.role,inputs,sent:false,durationMs:0};
      calls.push(call);
      if(inputs.includes("unknown")||excluded.some(s=>input.material.includes(s)))
        throw (violation??=new Error("STOP M5 encountered an unselected source"));
      const start=performance.now();
      try {
        const result=await model(input,{...options,onSend:()=>{
          syncClock();options.onSend();call.sent=true;
          for(const {text} of sources)sentSources[text===oneOff?"oneOff":text===samples[2].texts[0]?"mixed":"stable"]++;
        }});
        if(input.role==="consolidate")call.proposed=proposals(result.text);
        for(const key of ["input","output","costUSD"] as const)
          if(Number.isFinite(result.usage?.[key]))call[key]=result.usage[key];
        return result;
      } finally {
        call.durationMs=Math.round(performance.now()-start);
        syncClock();
      }
    };
    // Drive one cycle at a time. No interval, foreground turn or connection is started here.
    const runtime=new MemoryRuntime(x.sources,{
      eligible:()=>true,available:()=>true,model:a=>a.auth.owner==="A"&&calls.length<limit?observe:undefined,
      changed:()=>{},
    });
    let a=runtime.bind(x.full,x.policy,revision(x.access));
    let b=runtime.bind(other,{...x.policy,background:false,contribute:false,share:false},0);
    const preferences=new PersonalPreferences(x.sources);
    const shared=()=>preferences.list(a).map(p=>p.text).sort();
    const select=async(target:Access,personal=true,phase?:Parameters<PreferenceProbe>[0])=>{
      const recall=runtime.recall(target.auth,personal);
      const selection=await recall.select("继续吧","new-chat",new AbortController().signal);
      let i=0;
      const {value}=packMemory(selection,()=>"R"+(++i));
      if(probe&&phase){
        const expected=phase==="confirmed"||phase==="override"?shared():[];
        if(target!==b||!recall.valid()||value.items.length||value.partial||
          JSON.stringify([...(value.preferences??[])].sort())!==JSON.stringify(expected)||
          /LQ-17|云梯站|外宾|未分类水滴|另一项目的月光/.test(JSON.stringify(value)))
          throw Error("STOP unexpected cross-project preference packet");
        await probe(phase,value);
        if(!recall.valid())throw Error("STOP invalidated in-flight preference packet");
      }
      return {items:value.items.map(row=>row.excerpt),preferences:(value.preferences??[]).slice().sort(),partial:value.partial};
    };

    const day=86_400_000;
    const selected=samples.map(({title,texts},i)=>{
      const at=Date.UTC(2024,3,1)+day*i;
      const s=x.saved(texts[0],undefined,at);
      s.meta.title=title;
      for(let n=1;n<texts.length;n++){
        const turn=x.saved(texts[n],undefined,at+n*60_000);
        s.items.push(...turn.items);s.meta.updatedAt=turn.meta.updatedAt;
      }
      return s;
    });
    const orphan=x.saved(excluded[0],undefined,Date.UTC(2024,3,4));
    delete orphan.meta.projectId;
    const foreign=x.saved(excluded[1],undefined,Date.UTC(2024,3,5));
    foreign.connectionId="B";
    Object.assign(foreign.meta,{connectionId:"B",projectId:other.projectId,memoryIdentity:other.destination,workspace:x.b});
    // Include an actual copy of an existing turn under a different session and a duplicate inventory entry.
    const copy=x.saved("副本",undefined,Date.UTC(2024,3,6));
    copy.items=structuredClone(selected[0].items);
    copy.meta.title="重复记录";
    const inventory:SavedSession[]=[foreign,copy,orphan,...selected.slice().reverse()];
    const originals=inventory.map(s=>{const file=x.save(s);return {file,bytes:readFileSync(file)};});
    const unchanged=()=>originals.every(({file,bytes})=>readFileSync(file).equals(bytes));
    const imports=new HistoryImports(x.sources,()=>[...inventory.map(s=>s.meta),{...selected[1].meta}]);
    const preview=await imports.preview(a);
    const summary=({sessions,estimatedCalls,estimatedInputTokens,unclassified,skipped}:typeof preview)=>({
      sessions:sessions.map(({id,...s})=>s),estimatedCalls,estimatedInputTokens,unclassified,skipped,
    });
    const ids=selected.map(s=>s.meta.id);
    if(!ids.every(id=>preview.sessions.some(s=>s.id===id)))throw new Error("M5 fixture did not pass history preview");
    let confirmed=false;
    await imports.commit(a,revision(a),preview.ticket,ids,async()=>{confirmed=true;return true;});
    const batch=imports.batches(a)[0];
    const progress=()=>imports.batches(a).map(({total,processed})=>({total,processed}));
    const registered={progress:progress(),calls:calls.length,recall:await select(a)};
    const cycles:{phase:string;outcome:string;calls:number;processed:number}[]=[];
    const cycle=async(phase:string)=>{
      syncClock();
      const start=calls.length;
      const outcome=await runtime.cycle();
      // The product queue classifies thrown model errors. Propagate test guard failures out of it.
      if(violation)throw violation;
      if(calls.length>start)calls[start].outcome=outcome;
      const row={phase,outcome,calls:calls.length,processed:progress()[0]?.processed??0};
      cycles.push(row);after?.({...row});
      return outcome;
    };

    const first=await cycle("first");
    const checkpoint={progress:progress(),calls:calls.length};
    a=runtime.bind(x.full,{...x.policy,paused:true},revision(a));
    await cycle("paused");
    const paused={progress:progress(),calls:calls.length,unchanged:unchanged()};
    a=runtime.bind(x.full,x.policy,revision(a));
    // A failed transport must not trigger a hidden retry. Invalid content can be isolated by the queue.
    let outcome=first;
    while((outcome==="completed"||outcome==="invalid")&&calls.length<limit)
      outcome=await cycle("resumed");
    const resumed={progress:progress(),calls:calls.length,status:x.queue.status(a.key)};
    for(const s of selected)runtime.saved(s);
    const duplicate=await imports.preview(a);
    if(outcome==="idle")await cycle("rescan");
    const rescanned={...summary(duplicate),calls:calls.length-resumed.calls,progress:progress(),ran:outcome==="idle"};

    const basis=async(id:string,version?:number)=>{
      const refs=await runtime.controls.originals(a,id,version);
      return refs.map(r=>selected.find(s=>s.meta.id===r.session)?.meta.title??"unknown");
    };
    const snapshot=async()=>{
      const events=await Promise.all(x.graph.recentEvents(a.key,100,{review:true,archive:true}).map(async e=>({
        text:e.text,state:e.state,review:e.review,at:e.at,basis:await basis(e.id),
      })));
      const pages=await Promise.all(x.graph.pages(a.key,true).map(async p=>({
        kind:p.kind,title:p.title,text:p.text,state:p.state,review:!!p.review,conflict:!!p.conflict,
        version:p.version,basis:await basis(p.id,p.version),
      })));
      return {events,pages,progress:progress(),recall:await select(a),unchanged:unchanged(),
        sources:x.storage.get<{n:number}>("SELECT count(*) n FROM sources WHERE k=?",a.key)!.n};
    };
    const beforeUndo=await snapshot();
    b=runtime.bind(other,{...b.policy,share:true},revision(b));
    const beforeConfirmation={saved:shared(),target:await select(b,true,"before")};
    const candidates=x.graph.pages(a.key,true).filter(p=>p.kind==="preference");
    const reviews=[];
    for(const p of candidates) {
      // Simulated consent is scoped to the requested communication style. Never "fix" a failed
      // proposal by silently substituting a canned statement and counting that as model success.
      const refs=await basis(p.id,p.version);
      let decision:string;
      if(!refs.some(t=>t===samples[0].title||t===samples[1].title)||refs.includes(samples[2].title)||
        !/中文|汉语/u.test(p.text)||!/分点|分条|要点|列表/u.test(p.text)||/英文|英语|不要|不用|避免/u.test(p.text))
        decision="unsupported";
      else {
        try {
          await preferences.promote(a,revision(a),p.text,p.id);
          decision="confirmed";
        } catch {decision="rejected";}
      }
      reviews.push({text:p.text,basis:refs,decision});
    }
    const proposed=calls.filter(c=>c.role==="consolidate").reduce((n,c)=>n+(c.proposed??0),0);
    const proposalStatus=reviews.some(r=>r.decision==="confirmed")?"confirmed":
      candidates.length?"not-confirmed":proposed?"validation-failed":
      !calls.some(c=>c.role==="consolidate")?"not-run":
      calls.some(c=>c.role==="consolidate"&&c.outcome!=="completed")?"inconclusive":"none";
    const afterReview=shared();
    if(probe&&afterReview.length){
      await select(b,true,"confirmed");
      await select(b,true,"override");
    }
    // Exercise a distinct, explicitly authored preference even when no model result was usable.
    const mustReject=async(text:string)=>{
      try {await preferences.promote(a,revision(a),text);}
      catch {return true;}
      const added=preferences.list(a).find(p=>p.text===text.normalize("NFKC"));
      if(added)preferences.remove(a,revision(a),added.id);
      return false;
    };
    const temporaryRejected=await mustReject(oneOff);
    const projectRejected=await mustReject("以后请用中文回答云梯站的测点编号。");
    await preferences.promote(a,revision(a),manual);
    const saved=shared();
    const local=await select(a),enabled=await select(b),globalOff=await select(b,false);
    b=runtime.bind(other,{...b.policy,share:false},revision(b));
    const projectOff=await select(b,true,"project-off");
    b=runtime.bind(other,{...b.policy,share:true},revision(b));
    const restored=await select(b);

    imports.undo(a,revision(a),batch.id);
    const afterUndo=await snapshot();
    const retained=await select(b);
    const standalone=preferences.list(a).find(p=>p.text===manual);
    if(standalone)preferences.remove(a,revision(a),standalone.id);
    const removed={saved:shared(),target:await select(b,true,"removed"),local:await select(a)};
    const undoCalls=calls.length;
    for(const s of selected)runtime.saved(s);
    await cycle("undo-rescan");
    const reapproval=summary(await imports.preview(a));
    const usage=x.queue.status(a.key);
    const history={preview:summary(preview),confirmed,registered,checkpoint,paused,resumed,rescanned,reapproval,sentSources};
    const personal={proposed,proposalStatus,reviews,beforeConfirmation,afterReview,temporaryRejected,projectRejected,
      manual,saved,local,enabled,globalOff,projectOff,restored,retained,removed};
    const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
    const checks={
      preview:same(preview.sessions.map(s=>s.id),ids)&&preview.estimatedCalls===3&&preview.estimatedInputTokens>0&&
        preview.unclassified===1&&preview.skipped===2,
      registration:confirmed&&registered.calls===0&&!registered.recall.items.length&&batch.total===3,
      pause:checkpoint.progress[0]?.processed===1&&same(checkpoint.progress,paused.progress)&&checkpoint.calls===paused.calls,
      resume:resumed.progress[0]?.processed===batch.total&&resumed.status.pending===0&&resumed.status.pendingEvents===0,
      sourceFilter:sentSources.stable===2&&sentSources.mixed===1&&sentSources.oneOff===0,
      chronologicalOnce:same(calls.filter(c=>c.role==="extract"&&c.sent).map(c=>c.inputs),samples.map(s=>[s.title])),
      duplicate:rescanned.ran&&!rescanned.sessions.length&&rescanned.estimatedCalls===0&&!rescanned.calls&&
        same(resumed.progress,rescanned.progress),
      originals:paused.unchanged&&beforeUndo.unchanged&&afterUndo.unchanged&&unchanged(),
      confirmedOnly:!beforeConfirmation.saved.length&&!beforeConfirmation.target.preferences.length&&
        candidates.every(p=>p.review)&&temporaryRejected&&projectRejected,
      share:saved.includes(manual)&&same(enabled.preferences,saved)&&same(local.preferences,saved)&&
        !globalOff.preferences.length&&!projectOff.preferences.length&&same(restored.preferences,saved),
      isolated:[beforeConfirmation.target,enabled,globalOff,projectOff,restored,retained,removed.target]
        .every(r=>!r.items.length&&!r.partial),
      undo:!afterUndo.sources&&!afterUndo.events.length&&!afterUndo.pages.length&&!afterUndo.progress.length&&
        !afterUndo.recall.items.length&&same(retained.preferences,[manual])&&undoCalls===calls.length,
      removed:!!standalone&&!removed.saved.length&&!removed.target.preferences.length&&!removed.local.preferences.length,
      metering:usage.calls===calls.filter(c=>c.sent).length&&calls.length<=limit,
    };
    return {history,beforeUndo,afterUndo,preferences:personal,calls,cycles,usage,checks};
  } finally {
    // The fixture owns the SQLite handles. Closing runtime again would close its shared DB twice.
    for(const close of cleanup.reverse())close();
  }
}
