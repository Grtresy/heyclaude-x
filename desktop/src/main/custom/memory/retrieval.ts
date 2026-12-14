import type { Match, SearchResult } from "../../../shared/projects";
import { rerank } from "./ranking";
import { exactKeys, normalize } from "./lexical";
import { bounded, type ProjectIndex } from "./project-index";

export type Method="lexical"|"vector"|"fusion"|"hybrid"|"rerank";
export type SearchOptions={folder?:string;method?:Method;signal?:AbortSignal;timeout?:number};
// Ordinary activity vocabulary, never a person, a place, or an assignment from a project.
const topics=[
  "住宿 过夜 下榻 留宿 入住 住哪 旅馆 宾馆 酒店 民宿 lodging overnight accommodation",
  "机票 飞机 航班 飞行 航空 flight air",
  "交通 出行 路线 行程 乘坐 接送 车程 itinerary transport route",
  "归还 还给 退还 借用 借来 归还期限 return borrow",
  "联系 联络 对接 沟通 负责人 经办人 contact liaison",
  "取消 停止 停办 暂停 中止 作废 cancel cancellation",
  "翻译 口译 译员 传译 translation interpretation",
  "公开 刊登 刊发 报道 发布 传播 publish publicity",
  "采访 访谈 受访 访问 interview",
  "缴费 付款 支付 费用 经费 开支 预算 垫付 报销 票据 reimbursement expense",
  "截止 到期 时限 期限 最迟 deadline due",
  "同意 允许 许可 授权 准许 permission consent",
  "简历 履历 cv resume",
  "就医 看病 医院 医疗 保险 healthcare insurance",
  "天气 雨天 下雨 降雨 雨季 weather rain",
  "电源 插座 插头 转换器 充电 adapter power",
  "原因 缘由 理由 因为 为何 为什么 导致 why reason",
  "问题 风险 隐患 应急 预案 紧急 emergency risk",
].map(row=>row.split(" "));
export const concepts=(q:string)=>{
  const query=normalize(q);
  return topics.filter(words=>words.some(w=>/^[a-z]/.test(w)?new RegExp("\\b"+w+"\\b").test(query):query.includes(w))).slice(0,4);
};
export const evidenceKey=(hit:Match)=>hit.source.id+":"+hit.source.version+":"+hit.part;
export function diverse(ranked:Match[],limit:number) {
  const first:Match[]=[],tail:Match[]=[];
  const known=new Set<string>();
  const counts=new Map<string,number>();
  for(const hit of ranked) {
    const fingerprint=JSON.stringify([hit.source.id,hit.heading,hit.text]);
    if(known.has(fingerprint))continue;
    known.add(fingerprint);
    const total=counts.get(hit.source.id)??0;
    counts.set(hit.source.id,total+1);
    (total>=2?tail:first).push(hit);
  }
  return first.concat(tail).slice(0,limit);
}
export function fuse(lists:Match[][]) {
  const byId=new Map<string,{hit:Match;score:number}>();
  for(const list of lists) list.forEach((hit,rank)=>{
    const key=evidenceKey(hit),value=byId.get(key)??{hit,score:0};
    value.score+=1/(60+rank+1);
    byId.set(key,value);
  });
  return [...byId.values()].sort((a,b)=>b.score-a.score).map(v=>v.hit);
}
export async function retrieve(db:ProjectIndex,q:string,limit=10,{folder,method="hybrid",signal,timeout=600}:SearchOptions={}):Promise<SearchResult> {
  if(typeof q!=="string"||q.length>512)throw new Error("查询限 512 字");
  signal?.throwIfAborted();
  const query=q.trim(), amount=bounded(limit,10,80,1), n=Math.max(20,amount);
  const exact=exactKeys(query).length>0;
  const short=[...query].length<=2;
  if(!query || exact || short || method==="lexical") {
    const result=db.lookup(query,n,folder);
    return {...result,...(result.matches.length>amount?{truncated:true}:{}),matches:diverse(result.matches,amount),method:exact?"编号精确匹配":"词法"};
  }
  const hasVectors=!!db.coverage(folder).semantic?.done;
  let vector:Match[]=[],late=false;
  if(hasVectors) {
    const budget=new AbortController();
    let timer:NodeJS.Timeout|undefined;
    const stop=signal?AbortSignal.any([signal,budget.signal]):budget.signal;
    try{
      vector=await Promise.race([db.semantic(query,n,stop,folder),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{budget.abort();reject(new Error("timeout"));},timeout);
      })]);
    } catch {late=true;}
    finally {clearTimeout(timer);}
  }
  signal?.throwIfAborted();
  if(method==="vector")return {matches:diverse(vector,amount),...(late||vector.length>=n||vector.length>amount?{truncated:true}:{}),coverage:db.coverage(folder),method:vector.length?"语义":"语义不可用"};
  const base=db.lookup(query,n,folder);
  const groups=method==="hybrid"||method==="rerank"?concepts(query):[];
  const lists=[base.matches];
  const related=groups.length?db.lookup(groups.flat().join(" ").slice(0,512),n,folder):undefined;
  if(related)lists.push(related.matches);
  if(vector.length)lists.push(vector);
  const ranked=method==="rerank"?rerank(query,base.matches,vector,related?.matches??[],groups):fuse(lists);
  const matches=diverse(ranked,amount+1);
  const truncated=!!(base.truncated||related?.truncated||late||vector.length>=n||matches.length>amount);
  const label=vector.length ? "词法 + 本地语义" : late ? "语义超时或不可用 · 词法" : "词法";
  return {matches:matches.slice(0,amount),...(truncated?{truncated}:{}),coverage:db.coverage(folder),method:label+(groups.length?" + 关联词":"")+(method==="rerank"?" + 重排":"")};
}
