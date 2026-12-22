/** Public regression only. A synthetic extractor and organizer reproduce the
 * same relative dates every time. The SDK answers in fresh, read-only chats. */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import type {TestContext} from "node:test";
import {organizeLab} from "../fixtures/memory-v2-organize";
import {fake,predicted} from "../fixtures/memory-v2-pipeline";
import {queueExtraction} from "../../src/main/custom/memory/v2/extract";
import {HistoryImports} from "../../src/main/custom/memory/v2/imports";
import {Recall,packMemory} from "../../src/main/custom/memory/v2/recall";
import {validContext} from "../../../src/project-context";
import type {Work,Write} from "./experiment";
import {checkScope} from "./project";

export const dateCases=[
  ["今天我把窗帘送到洗衣铺。","我后来把挂钩交给了店员。","我把窗帘送到洗衣铺是哪天？","2026-02-13","2026-02-17","2026-02-13"],
  ["昨天我挑好了展览的底纸。","我又另选了一款信封。","展览的底纸是哪一天选好的？","2026-03-01","2026-03-11","2026-02-28"],
  ["今天我把抄本搬进了蓝柜。","我后来往绿柜放了影印本。","哪天把抄本搬进了蓝柜？","2026-05-30","2026-06-04","2026-05-30"],
  ["昨天我把圆桌摆进北厅。","我还把长凳挪到了后院。","我把圆桌摆进北厅是哪一天？","2026-08-12","2026-08-25","2026-08-11"],
] as const;

export async function datePacket(index:number,withOriginals:boolean) {
  const after:(()=>void)[]=[];
  try{
    const x=organizeLab({after:(f:()=>void)=>after.unshift(f)} as unknown as TestContext);
    const [first,other,query,d1,d2,day]=dateCases[index];
    const time=(date:string)=>Date.parse(date+"T04:00:00Z");
    const history=[[first,d1],[other,d2]].map(([body,date])=>{
      const s=x.saved(body,randomUUID(),time(date));
      x.save(s);return s.meta;
    });
    const imports=new HistoryImports(x.sources,()=>history);
    const preview=await imports.preview(x.a);
    assert.equal(preview.sessions.length,2);
    await imports.commit(x.a,x.revision(),preview.ticket,preview.sessions.map(s=>s.id),async()=>true);
    queueExtraction(x.graph,x.a,true);
    for(;;){
      const outcome=await x.step(fake(rows=>({events:rows.map(r=>predicted(r))})));
      if(outcome==="idle")break;
      assert.equal(outcome,"completed");
    }
    assert.equal(await x.run(({events})=>{
      assert.equal(events.length,2);
      return [{op:"write",kind:"topic",title:"交接记录",text:first+other,state:"observation",events:events.map(e=>e.id)}];
    }),"completed");
    const signal=new AbortController().signal;
    // New mixed-date prose must first wait for review. Reproduce the older
    // ambiguous summary through a local synthetic confirmation, not a DB edit.
    const [draft]=x.graph.pages(x.a.key,true);
    assert(draft?.review);
    const before=await new Recall(x.sources,x.full,x.current).select("","new-chat",signal,"topics");
    assert(before.partial&&!before.records.length);
    await x.controls.accept(x.a,x.revision(),draft.id);
    const recall=new Recall(x.sources,x.full,x.current);
    const topics=await recall.select("","new-chat",signal,"topics");
    const topic=topics.records.find(r=>r.item.kind==="topic")!;
    assert.equal(topic.at,time(d2)); // Sort by the last observation locally.
    assert.equal(topic.item.asOf,undefined); // Cannot date the whole paragraph from it.
    const originals=await recall.select("","new-chat",signal,"basis",topic.link);
    assert.equal(originals.records.length,2);
    for(const [body,date] of [[first,d1],[other,d2]]){
      const original=originals.records.find(r=>r.item.excerpt===body)!;
      assert.equal(original.item.asOf,new Date(time(date)).toISOString());
    }
    assert(recall.valid());
    let n=8100+index*10;
    const records=withOriginals?[topic,...originals.records]:[topic];
    // Both are excerpts. Coverage must not signal which question has an answer.
    const memoryV2=packMemory({records,partial:true,dependencies:[]},()=>"R"+(++n)).value;
    const contextV1={items:[],memoryV2};
    assert.equal(memoryV2.items.length,records.length);
    assert(validContext(contextV1));
    return {query,contextV1,expected:withOriginals?day:"unknown"};
  } finally {for(const fn of after)fn();}
}

export function dateTrials(write:Write):Work[]{
  return dateCases.flatMap((_,i)=>[false,true].map(full=>{
    const tag={project:"date-"+(i+1),repeat:1,id:full?"source":"merged",arm:"v2" as const};
    return {tag,run:async(lane,meter)=>{
      const {query,contextV1,expected}=await datePacket(i,full);
      checkScope(contextV1);
      const reply=await lane.chat({id:randomUUID(),text:query,v2:true,contextV1});
      checkScope(reply.text);
      const sent=meter.flatMap(e=>Array.isArray(e.refs)?e.refs:[]);
      const delivered=contextV1.memoryV2.items.every(r=>sent.includes(r.ref));
      write({type:"date-check",...tag,query,contextV1,expected,delivered,syntheticApproval:true,answer:reply.text,
        error:reply.error,http:meter.length,ms:reply.ms});
      assert(!reply.error&&meter.length===1&&delivered);
    }};
  }));
}
