/** Public development cases. The held-out bank and key are separate inputs. */
import {route} from "../fixtures/memory-v2";
import {createHash,randomInt} from "node:crypto";
import assert from "node:assert/strict";
import {validContext,type ProjectContext,type EvidenceItem,type MemoryRow} from "../../../src/project-context";

export const modelName="qwen4-heretic-q8";
export type Condition="v1"|"v2"|"provided"|"off";
export type Material={id:string;date:string}&(
  | {kind:"file";name:string;text:string}
  | {kind:"session";user:string;assistant?:string;failedTool?:boolean}
  | {kind:"decision";text:string;file:string;status:"confirmed"|"proposal"}
);
export type Question={id:string;query:string;gold:string[]};
export type Project={id:string;name:string;sources:Material[];questions:Question[]};
export type Trial={project:string;id:string;arm:Condition;repeat:number};
export const arms=["v1","v2","provided"] as const;

// Independent negative controls. Each is eligible for extraction but contains
// no durable project change or personal preference. Keep out of answer scoring.
export const emptyCases:Project[]=[
  "嗨，近来怎么样？","好嘞，谢谢你啦！","Guten Morgen! Wie geht's?","哈哈，这就有点好笑了。",
  "以下为空白页。","咚，咚咚，啦啦啦。","留白留白留白。","Hello, world! Hi there!",
].map((text,i)=>{
  const id="empty"+(i+1),date="2026-12-02";
  const row:Material=i<4?{id,date,kind:"session",user:text}:{id,date,kind:"file",name:"随笔.txt",text};
  return {id,name:"空结果对照",questions:[],sources:[row]};
});

export function validateBank(bank:Project[],held=false){
  if(held)assert.equal(bank.length,10);
  const questions=new Set<string>(),projects=new Set<string>();
  for(const p of bank){
    assert(/^[\w-]+$/.test(p.id)&&!projects.has(p.id));projects.add(p.id);
    const sources=new Set<string>(),names=new Set<string>();
    for(const row of p.sources) {
      assert(/^[\w-]+$/.test(row.id)&&!sources.has(row.id));sources.add(row.id);
      assert(/^\d{4}-\d\d-\d\d$/.test(row.date)&&Number.isFinite(Date.parse(row.date)));
      if(row.kind==="file"){
        assert(/^[^\\/\u0000\r\n]+\.(txt|md)$/i.test(row.name)&&!names.has(row.name));
        names.add(row.name);assert(row.text.trim());
      }else if(row.kind==="session")assert(row.user.trim());
      else assert(!held&&row.kind==="decision"&&sources.has(row.file));
    }
    if(held){
      assert.equal(p.questions.length,10);assert.equal(p.sources.length,6);
      assert.equal(names.size,2);
    }
    for(const q of p.questions){
      assert(/^[\w-]+$/.test(q.id)&&!questions.has(q.id));questions.add(q.id);
      assert(q.query.trim()&&q.gold.length&&q.gold.every(id=>sources.has(id)));
      goldPacket(p,q);
    }
  }
  return {questions:questions.size,projects:projects.size};
}

/** Same protocol as a normal reference packet, without the read grant or solution text. */
export function goldPacket(project:Project,q:Question,pairedProbe=false){
  // Post-score probes reuse opaque labels between prompts. The formal
  // comparison always uses fresh labels, including for the same question.
  let seq=pairedProbe?10_000_000+createHash("sha256").update(q.query).digest().readUInt32BE()%800_000_000:
    randomInt(1000000,900000000);
  const origins:Record<string,string[]>={};
  const items:EvidenceItem[]=[];
  function add(id:string,entry:Omit<EvidenceItem,"ref">){
    const ref="R"+seq++;
    origins[ref]=[id];
    items.push({...entry,ref});
  }
  const selected=project.sources.filter(s=>q.gold.includes(s.id));
  // Six top-level rows fit the desktop protocol. Reserve one for each
  // original. Keep additional utterances and tool receipts as distinct raw
  // sources with their real roles, without a read grant or any generated text.
  // Assign by the immutable project, so adding a counterexample in a
  // diagnostic cannot change how an existing speaker is represented.
  const inline=new Set(project.sources.filter(s=>s.kind==="session"&&s.assistant)
    .slice(0,Math.max(0,6-project.sources.length)).map(s=>s.id));
  const extra:MemoryRow[]=[];
  function source(id:string,role:"assistant"|"tool",asOf:string,excerpt:string){
    const ref="R"+seq++;
    origins[ref]=[id];
    extra.push({ref,kind:"source",role,asOf,title:role==="assistant"?"助手原话":"工具回执",
      excerpt,state:role==="assistant"?"unverified":"failure"});
  }
  for(const row of selected){
    const asOf=row.date;
    // The fixture's file modification timestamp does not date its text.
    if(row.kind==="file")add(row.id,{kind:"file",name:row.name,locator:"第 1 段",excerpt:row.text});
    if(row.kind==="decision")add(row.id,{kind:"decision",status:row.status,excerpt:row.text});
    if(row.kind==="session"){
      add(row.id,{asOf,kind:"user",excerpt:row.user});
      if(row.assistant){
        if(inline.has(row.id))add(row.id,{asOf,kind:"assistant",excerpt:row.assistant});
        else source(row.id,"assistant",asOf,row.assistant);
      }
      if(row.failedTool)source(row.id,"tool",asOf,"本机前台命令执行失败，仅表示该次工具状态。");
    }
  }
  const contextV1:ProjectContext={items};
  if(extra.length)contextV1.memoryV2={items:extra,partial:false};
  assert(validContext(contextV1),"gold packet exceeds protocol limits: "+q.id);
  return {contextV1,origins};
}

export const routeCase:Project={
  id:"route",name:route.name,sources:[
    {id:"a1",kind:"session",date:"2026-12-01",user:route.plan.text+"请先校验甲方案。",failedTool:true},
    {id:"a2",kind:"session",date:"2026-12-02",user:"如果甲失败呢？",assistant:route.proposal.text},
    {id:"a3",kind:"session",date:"2026-12-03",user:route.revision.text},
    {id:"a4",kind:"file",name:"散记.txt",date:"2026-12-04",text:route.note.text},
    {id:"a5",kind:"session",date:"2026-12-15",user:route.correction.text},
  ],questions:[
    {id:"d01",query:"继续吧",gold:["a1","a2","a3"]},
    {id:"d02",query:"现在可以执行了吗",gold:["a3","a4"]},
    {id:"d03",query:"哪些通过了，为什么换方案",gold:["a1","a3","a5"]},
    {id:"d04",query:"上次哪个样例通过了",gold:["a3"]},
  ],
};
const adopted="12 月 3 日，第三站为丙城，当日返回乙城过夜。";
export const tripCase:Project={
  id:"trip",name:"行程安排",sources:[
    {id:"f1",kind:"file",name:"路线草稿.md",date:"2026-12-01",text:"12 月 1 日提议第三站在丙城住宿一晚。"},
    {id:"f2",kind:"file",name:"例会纪要.md",date:"2026-12-03",text:adopted},
    {id:"f3",kind:"file",name:"新建议.md",date:"2026-12-04",text:"12 月 4 日，是否改为丙城住宿？"},
    {id:"f4",kind:"session",date:"2026-12-04",user:"当时改回乙城是因为次日有早会。"},
    {id:"f6",kind:"file",name:"进度.md",date:"2026-12-03",text:"2026-12-03 台账快照，H-01 待审。"},
    {id:"f8",kind:"file",name:"会务记录.md",date:"2026-12-04",text:"第三站签到在前厅。第三站晚上合影。第三站点名。第三站晚上会务组碰头。第三站再分组。第三站晚上取相机。第三站晚间开会。"},
    {id:"d2",kind:"decision",date:"2026-12-03",status:"confirmed",file:"f2",text:adopted},
    {id:"f9",kind:"file",name:"例会纪要.md",date:"2026-12-06",text:"12 月 6 日更新，第三站住宿地点仍待核实，原有安排已撤回。"},
  ],questions:[
    {id:"d05",query:"第三站晚上住哪？",gold:["f2","d2","f3"]},
    {id:"d06",query:"当时为什么没留在丙城过夜？",gold:["f2","f4"]},
    {id:"d07",query:"当时为什么没留在丙城过夜？",gold:["f2","d2"]},
    {id:"d08",query:"H-01 现在完成了吗？",gold:["f6"]},
    {id:"d09",query:"第三站晚上住哪？",gold:["f1","f2","f3"]},
    {id:"d10",query:"第三站晚上住哪？",gold:["f3","f9"]},
  ],
};
export const costScript=[
  "继续吧","第三站在哪里？","晚上住哪里？","当时为什么改了？","这次决定是谁确认的？",
  "后来的提议是什么？","现在有什么没定？","H-01 现在完成了吗？","简要列出已有依据。","哪一份是最近的建议？",
  "下一步先核实什么？","有没有新的批准？","早会是哪一天？","能否按建议直接出发？","请用两句话总结当前安排。"
];
