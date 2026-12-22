// Usage: node desktop/scripts/agent-report.mjs /path/to/logs/agent.jsonl
import fs from "node:fs";
import path from "node:path";
import {createInterface} from "node:readline";

const input=process.argv[2];
if(!input||path.basename(input)!=="agent.jsonl")throw Error("请指定一个连接的 agent.jsonl 文件");
const counts={records:0,invalid:0,turns:0,successful:0,tools:0,toolErrors:0,denied:0,modelCalls:0,modelFailures:0,
  profileAdded:0,profileRemoved:0,profilePending:0,accepted:0,dismissed:0,recallTimeouts:0};
const sent=new Set(),received=new Set(),project=new Set(),personal=new Set(),cited=new Set();
const timings={turn:[],recall:[],model_end:[]};
const usage=()=>({input:0,output:0,cacheRead:0,cacheWrite:0,costUSD:0,costReports:0});
const totals={foreground:usage(),personal:usage(),project:usage()};
const number=v=>typeof v==="number"&&Number.isFinite(v)&&v>=0?v:0;
for(const f of [input+".1",input]){
  const info=fs.lstatSync(f,{throwIfNoEntry:false});
  if(!info)continue;
  if(!info.isFile()||info.nlink!==1||info.size>16*1024*1024)throw Error("日志文件不符合预期");
  for await(const line of createInterface({input:fs.createReadStream(f)})){
    let r;
    try{r=JSON.parse(line);}catch{counts.invalid++;continue;}
    if(r?.v!==1||r.kind!=="agent"){counts.invalid++;continue;}
    counts.records++;
    if(Object.hasOwn(timings,r.event)&&typeof r.ms==="number")timings[r.event].push(number(r.ms));
    if(r.event==="turn"||r.event==="model_end"){
      const u=totals[r.event==="turn"?"foreground":r.source==="project"?"project":"personal"];
      u.input+=number(r.input);u.output+=number(r.output);u.cacheRead+=number(r.read);u.cacheWrite+=number(r.write);
      if(typeof r.cost==="number"){u.costReports++;u.costUSD+=number(r.cost);}
    }
    switch(r.event){
      case "turn":counts.turns++;if(r.outcome==="success")counts.successful++;if(r.citedMemory>0&&r.turn)cited.add(r.turn);break;
      case "tool":if(["done","error","denied"].includes(r.outcome))counts.tools++;
        if(r.outcome==="error")counts.toolErrors++;if(r.outcome==="denied")counts.denied++;break;
      case "recall":if(r.outcome==="timeout")counts.recallTimeouts++;if(r.outcome==="sent"&&r.turn)sent.add(r.turn);break;
      case "delivery":if(r.outcome==="received"&&r.turn){
        received.add(r.turn);if(r.personal>0)personal.add(r.turn);if(r.memories>0)project.add(r.turn);
      }break;
      case "model_end":counts.modelCalls++;if(r.outcome!=="success")counts.modelFailures++;break;
      case "personal_result":counts.profileAdded+=number(r.added);counts.profileRemoved+=number(r.removed);counts.profilePending+=number(r.pending);break;
      case "personal_settings":counts.accepted+=number(r.accepted);counts.dismissed+=number(r.dismissed);break;
    }
  }
}
if(!counts.records)throw Error("未找到有效事件");
const latencyMs={};
for(const [stage,a] of Object.entries(timings)){
  a.sort((x,y)=>x-y);
  latencyMs[stage]={samples:a.length,p50:a[Math.ceil(a.length*.5)-1],p95:a[Math.ceil(a.length*.95)-1]};
}
console.log(JSON.stringify({counts,contextTurns:{submitted:sent.size,received:received.size,personal:personal.size,
  project:project.size,projectWithExplicitCitation:[...project].filter(id=>cited.has(id)).length},latencyMs,totals},null,2));
