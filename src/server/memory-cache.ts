import {createHash} from "node:crypto";
import type {MemoryLayout, MemoryRun} from "../memory-model.js";

type Block={type:string;text:string;cache_control?:{type:string;ttl?:string}};
type Request={system:Block[];messages:{content:Block[]}[];cache_control?:unknown};
const digest=(text:string)=>createHash("sha256").update(text).digest("hex").slice(0,16);
const short={type:"ephemeral",ttl:"5m"};

// Split only already verified text at structural boundaries. No permission, SDK
// control field, transcript or extra material can be introduced by the planner.
export function planMemoryCache(request:Request,run:MemoryRun):MemoryLayout|undefined {
  const sys=request.system,last=Array.isArray(sys)&&sys.at(-1);
  const content=request.messages[0].content;
  if(!last||last.type!=="text"||!last.text.endsWith(run.instructions)||last.cache_control?.type!=="ephemeral"||
    request.cache_control||content.length!==1||content[0].cache_control)return;
  const prior=sys.slice(0,-1).filter(b=>b.cache_control).length;
  if(prior>1)return;
  const pieces:Block[]=[],data:Block[]=[];
  const prompt=content[0].text;
  // Only HCX's own schema variants opt in. Personal profiles are unchanged.
  if(run.role==="extract"&&run.instructions.startsWith("你是长期记忆提取员。")){
    const a=last.text.indexOf("\n【本批格式】"),b=last.text.indexOf("\n【本批限制】");
    if(a<=0||b<=a)return;
    pieces.push({...last,text:last.text.slice(0,a)},
      {type:"text",text:last.text.slice(a,b),cache_control:short},
      {type:"text",text:last.text.slice(b)});
  }else if(run.role==="consolidate"&&run.instructions.startsWith("你是项目记忆编辑。")){
    pieces.push(last);
    // The first eight historical events usually survive local edits to the tail.
    // Leave unique increments and all revision metadata after the last breakpoint.
    let offset=0;
    try {
      const rows=JSON.parse(prompt).events;
      if(!Array.isArray(rows)||rows.length>42)return;
      const n=rows.findIndex(e=>e.increment===true);
      for(const end of new Set([Math.min(8,n),n])){
        if(end<4)continue;
        const prefix='{"events":['+rows.slice(0,end).map(e=>JSON.stringify(e).replaceAll("@","\\u0040")).join(",")+",";
        if(!prompt.startsWith(prefix)||Buffer.byteLength(prefix.slice(offset))<640)continue;
        data.push({type:"text",text:prefix.slice(offset),cache_control:short});
        offset=prefix.length;
      }
    }catch{return;}
    if(offset)data.push({...content[0],text:prompt.slice(offset)});
  }else return;
  if(!data.length)data.push(content[0]);
  if(pieces.map(b=>b.text).join("")!==last.text||data.map(b=>b.text).join("")!==prompt)return;
  sys.splice(-1,1,...pieces);
  request.messages[0].content=data;
  return [...pieces,...data].map((b,i)=>({
    kind:i<pieces.length?(i===0?"rules":i===1?"format":"limits"):b.cache_control?"history":"batch",
    bytes:Buffer.byteLength(b.text),hash:digest(b.text),ttl:b.cache_control?(b.cache_control.ttl==="1h"?3600:300):0,
  }));
}
