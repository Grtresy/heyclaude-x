import { memoryCommand, type MemoryAction, type MemoryFeedback, type MemoryLine } from "../../../../shared/memory-v2";
import type { ChatItem } from "../../../../shared/types";
import type { MemoryDesk } from "./desk";
import type { Knowledge } from "../knowledge";
import { safeMemoryText } from "./conversations";
import { obsolete } from "./sqlite";

/** The caller has checked the active turn, literal user quote and quota.
 * Resolve only the reference from that turn, never a model-supplied record ID. */
export function projectAction(book:Knowledge,project:string,op:"remember"|"update"|"forget",
  text:unknown,review:unknown,record?:string){
  if(op!=="remember"&&!record)throw obsolete();
  if(op!=="forget"&&!safeMemoryText(text,500))throw obsolete();
  return book.applyLocal(project,book.revision,[op==="forget"?{op,id:record!}:
    {op:"add",data:{statement:String(text),status:op==="remember"&&review===true?"proposal":"confirmed",
      supersedes:op==="update"?record:undefined}}]);
}

type Target={id:string;version?:number;kind?:string};
function resolve(query:string,rows:MemoryLine[],items:ChatItem[]):Target|undefined {
  if(!query)return;
  const ref=query.match(/^\[?(R[1-9]\d{0,9})\]?$/iu)?.[1].toUpperCase();
  if(ref){
    const matches=items.flatMap(item=>item.kind==="user"&&item.memoryReceipt?.phase==="received"?
      item.memoryReceipt.refs.filter(r=>r.ref===ref&&r.memoryV2).map(r=>r.memoryV2!):[]);
    if(matches.length===1)return matches[0];
    return;
  }
  const literal=query.replace(/^[“「"]|[”」"]$/gu,"").trim();
  if(!literal)return;
  const exact=rows.filter(r=>r.title===literal||r.text===literal);
  const matches=exact.length?exact:rows.filter(r=>r.text.includes(literal)||r.title.includes(literal));
  if(matches.length===1){
    const found=matches[0];
    return {id:found.id,version:found.version||undefined};
  }
}

/** Resolves a standalone local command, without adding it to a transcript or the remote message queue. */
export async function applyCommand(desk:MemoryDesk,owner:string,project:string,text:string,items:ChatItem[]):Promise<MemoryFeedback>{
  const request=memoryCommand(text);
  if(!request)throw obsolete();
  if(request.op==="remember"&&desk.hasDecisions){
    await desk.remember(owner,project,request.text);
    return {notice:"已保存为项目决定，获准的连接可使用。"};
  }
  const query=request.query;
  const linked=query?resolve(query,[],items):undefined;
  const filter=linked?{focus:linked.id}:query&&query.length<=360?{query:query.replace(/^[“「"]|[”」"]$/gu,"").trim()}:undefined;
  const view=await desk.view(owner,project,filter);
  if(!view.active)return {open:true,keepDraft:true,notice:"请先核准项目长期记忆。输入已保留，本次没有记住或发送。"};
  if(request.op==="view")return {open:true,notice:"已打开项目长期记忆。"};
  const target=request.query?resolve(request.query,view.rows,items):undefined;
  if(request.op==="basis"){
    if(!target)return {open:true,keepDraft:true,notice:"请在当前项目里选择要核对的依据。"};
    await desk.originals(owner,project,target.id,target.version);
    return {open:true,memoryId:target.id,memoryVersion:target.version,
      ...target.kind==="source"||target.kind==="recent"?{memorySource:true as const}:{},notice:"已核对当前授权下的原始依据。"};
  }
  let action:MemoryAction,notice:string;
  if(request.op==="correct"||request.op==="forget"){
    const row=target&&view.rows.find(r=>r.id===target.id);
    if(!row||target?.version!==undefined&&row.version!==target.version||row.replaced&&request.op==="correct")
      return {open:true,keepDraft:true,notice:"无法唯一定位有效记录，请选择要处理的记忆。输入已保留，本次未做修改。"};
    action=request.op==="correct"?{op:"correct",id:row.id,text:request.text}:{op:"forget",id:row.id};
    notice=request.op==="correct"?"已更正当前项目和连接的记忆。旧记录和依赖同一来源的其他记忆已停止自动使用。":"已从当前项目和连接的自动记忆中移除，原始资料保留。";
  }else if(request.op==="pause"){
    action={op:"pause"};notice="已暂停当前项目和连接的后台处理，原有读取与贡献设置保留。";
  }else{
    action={op:request.op,text:request.text};
    notice=request.op==="promote"?"已保存为全局个人偏好，仅用于明确允许共享的项目。":"已记在当前项目和连接中。";
  }
  await desk.change(owner,project,view.revision,action);
  return {notice};
}
