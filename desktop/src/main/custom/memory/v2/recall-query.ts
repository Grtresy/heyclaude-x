import { prepareRelevance } from "../knowledge";
import { sha } from "../paths";
import type { SourceRef } from "./contracts";

// Keyword matches are bounded so they cannot outrank an explicit ID.
// A verified handoff leads a date-only match, then a general overview.
export const overviewPriority=88;
export const handoffPriority=overviewPriority+1;
export const datePriority=overviewPriority+0.5;
export const matchBonus=(score:number)=>Math.min(40,score*4);

export type RecallQuery=ReturnType<typeof recallQuery>;

// Hints affect ordering only. Permissions, source verification and byte
// limits always belong to Recall, regardless of how the question is worded.
export function recallQuery(query:string){
  const {keys,score:match}=prepareRelevance(query);
  const exact=keys.length>0;
  const focus=exact?query:subject(query);
  return {
    query,keys,hashes:keys.map(sha),exact,match,
    topic:focus===query?match:prepareRelevance(focus).score,
    resume:!exact&&!focus,
    proposal:!exact&&priorSuggestion.test(query),
    day:exact?undefined:messageDay(query),
  };
}

// Only subjectless requests can expand otherwise unmatched conversation evidence.

// A question about a past suggestion can name its speaker without repeating
// any of the suggestion itself. This only ranks previously admitted proposals.
const priorSuggestion=/(?:你|助手)(?:当时|那时|之前|先前|上次|起先|原先|最早|最初|曾经|曾|一开始)(?:给|说|提|支|建议|推荐|教|赞成|设计)|\b(?:your (?:earlier|original|first|previous) (?:proposal|suggestion|advice)|did you (?:suggest|recommend|propose))\b/iu;

// The UTC date identifies a message, never the event it describes. Require
// one date attached to a request for conversation evidence, not an object,
// a deadline or an ID. Impossible dates cannot equal a real UTC day.
function messageDay(query:string){
  const q=query.normalize("NFKC").replace(/\s+/gu,"");
  const dates=[...q.matchAll(/(?<![\w年./-])(?:(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]|(\d{4}-\d\d-\d\d))(?![\w./-])/gu)];
  if(dates.length!==1)return;
  const [date,year,month,day,iso]=dates[0],pos=dates[0].index;
  if(/(?:编号|编码|序号|批次|单号|型号|版本|ID)[为是:#]?$/iu.test(q.slice(0,pos)))return;
  const tail=q.slice(pos+date.length).replace(/^(?:那天|当天|那次|当日)?,?(?:我们|我|用户)?(?:当时)?的?(?:那条)?/u,"");
  if(!/^(?:(?:记录|聊天记录|对话|消息|原话|发言)(?=$|[里中上有是说提写记了的,?。!]|怎么|什么|哪些)|说[了过的]|提[到过]|写[了过的]|记[下了过的]|聊[了过])/u.test(tail))return;
  const [y,m,d]=iso?iso.split("-"):[year,month,day];
  return (ref:SourceRef)=>{
    if(ref.role!=="user"||ref.origin.kind!=="session")return false;
    const at=new Date(ref.at);
    return (!y||at.getUTCFullYear()===Number(y))&&at.getUTCMonth()+1===Number(m)&&at.getUTCDate()===Number(d);
  };
}
// Generic requests ("please check", "怎么核对") are not a shared subject.
// Leave exact IDs alone and keep word boundaries when removing question words.
function subject(query:string){
  const focus=query.replace(
    /请问|麻烦|帮我|继续|接着|上回|做到哪|下一步|吧|呢|了|接下去|接下来|核对|确认一下|查一下|看看|之前|上次|什么|怎么|如何|哪个|哪些|是否|可以|告诉我|\b(?:please|check|continue|resume|next|what|when|where|who|which|how|the|was|were|are|did|this|that)\b/giu," ",
  ).trim();
  return /[\p{L}\p{N}]/u.test(focus)?focus:"";
}
