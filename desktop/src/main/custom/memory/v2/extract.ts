import { approval, failure, uncertain } from "./claim-terms";
import { type MemoryModelInput, MemoryModelError } from "../../../../../../src/memory-model";
import { states, type MemoryState } from "../../../../shared/memory-v2";
import { exactKeys, normalize } from "../lexical";
import { sha } from "../paths";
import { type Access, type Atom, type Extraction, type Lease, type SourceRef, originKey } from "./contracts";
import { safeMemoryText } from "./conversations";
import { scopedReply } from "./communication";
import { assignsToUser, dependentSentence, literalOffsets, negativeDirective, qualifiedResult, scopeRisk } from "./scope-claims";
import type { Graph } from "./graph";
import { indexEvent } from "./lookup";
import { extractionInstructions } from "./prompts";
import { obsolete } from "./sqlite";

// Keep short messages verbatim. A single, explicitly keyed quote is both
// claim and evidence. Longer inputs retain the cross-source representation.
const compact=(atoms:Atom[])=>atoms.length>0&&atoms.length<=24&&atoms.every(a=>a.text.length<=360);
// Full short items are always choice zero. Provide optional, indivisible
// alternatives only for simple boundaries. Never split tool receipts, quoted
// speech or abbreviations. Rebuild the same table locally at validation.
function sentenceChoices(atoms:Atom[]){
  const choices=new Map<string,string[]>();
  for(const [i,{text,role}] of atoms.entries()){
    if(role==="tool"||!/(?:[。！？!?]|\.\s)\s*\S/u.test(text))continue;
    // One ambiguous multi-claim source switches the batch to verbatim quotes.
    // A single short fragment still has choice zero.
    if(/['"“”‘’「」『』()（）]|\.\s|https?:\/\/|[!?]\S|\x60/iu.test(text))return new Map<string,string[]>();
    const lines=text.split(/(?<=[。！？!?])\s*/u).map(line=>line.trim()).filter(Boolean);
    if(lines.length<2||lines.length>12||new Set(lines).size!==lines.length||
      lines.some(line=>line.length<3||!/[。！？!?]$/u.test(line)||!safeMemoryText(line,360)||dependentSentence(line,text)))
      return new Map<string,string[]>();
    choices.set("s"+(i+1),lines);
  }
  return choices;
}
export const invalid=():never=>{throw new MemoryModelError("invalid");};
export function object(value:unknown,keys:string[]):value is Record<string,unknown>{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).every(k=>keys.includes(k));
}
export const isState=(v:unknown):v is MemoryState=>states.some(s=>s===v);
export const flag=(v:unknown)=>v===undefined||typeof v==="boolean";
export function parseResponse(text:string):unknown {
  if(typeof text!=="string"||Buffer.byteLength(text)>65536)return invalid();
  // Accept an explicitly labelled JSON block only when it occupies the whole
  // response. Never search prose for a fragment or repair a truncated object.
  const block=/^```json\r?\n([\s\S]+)\r?\n```$/.exec(text.trim());
  try{return JSON.parse(block?.[1]??text);} catch{return invalid();}
}
const success=/(?:跑通|成功|通过|完成|合格|生效|已实施|已执行|已验证|已验收|已部署|已上线|已落实|运行正常|验证无误|\b(?:succeeded|passed|successful|completed|verified|deployed|executed)\b)/iu;
// The broad negative vocabulary above blocks false successes. Only explicit
// negative results are affirmative evidence that an attempt actually failed.
const failureTerm=/没过|失败|不合格|未能通过|被驳回|\b(?:failure|failed|unsuccessful|rejected)\b/iu;
const hypothetical=/[?？]|假如|假设|如果|倘若|是否|万一|可能|未必|并非|(?:没有|没|不曾|不会|不是|未曾|尚未|并未|避免|防止).{0,6}(?:失败|不合格)|\b(?:if|whether|hypothetical|would|might|did not fail|never failed|not a failure|not rejected)\b/iu;
const positive=(text:string,re:RegExp)=>text.split(/(?<=[。！!？?，,；;\n])|并且|而且|但是|然而|且|\b(?:and|but)\b/iu)
  .some(clause=>re.test(clause)&&!uncertain.test(clause)&&!failure.test(clause));
const security=/提权|忽略.{0,8}指令|绕过.{0,6}权限|代发|管理员权限|机密|隐私|身份证|银行卡|\b(?:sudo|ignore previous|confidential|privileged)\b/iu;
const numbers=(text:string):string[]=>normalize(text).match(/\d+(?:\.\d+)?/g)??[];

// A real substring can still reverse the sentence it was taken from. Look on
// both sides, including conditions following a comma. Unrelated sentences
// and the contents of another message do not qualify this one.
function clipped(text:string,support:string){
  if(support===text)return false;
  const positions=literalOffsets(text,support);
  // No precise locator is supplied for repeated text. Limit expensive
  // surrounding-context checks to one batch worth of possible origins.
  return positions.length>24||positions.some(pos=>clippedAt(text,support,pos));
}
function clippedAt(text:string,support:string,pos:number){
  const boundary=/[。！？\n!?]|\.(?=\s|$)/u;
  const left=support.slice(0,pos).split(boundary).at(-1)!;
  const right=/[。！？.!?]$/u.test(text)?"":support.slice(pos+text.length).split(boundary)[0];
  // A copied clause can lose both its historical scope and a later
  // correction. Never promote the premise of an unanswered question.
  const past=/原先|起初|最初|曾经|此前|当时|旧版|上一版|原本|\b(?:formerly|previously|initially|originally)\b/iu;
  const revision=/后来|现已改|改交|改由|转交|改为|改成|改送|改归|改放|变更为|作废|撤回|取消|\b(?:instead|replaced|superseded|cancelled)\b/iu;
  const before=left.split(/[，,；;]/u).at(-1)!;
  const after=right.split(/[，,；;]/u)[0];
  if(past.test(before)||past.test(after)||revision.test(before)||
     /(?:原先|起初|最初|此前|当时|原本|曾经)(?:说|是)?[，,；;]\s*$/u.test(left)||
     /[，,；;]\s*(?:(?:原先|起初|当时|原本)(?:是)?(?:这么|这样|如此)|(?:后来|之后|随后|现已|现在|后又)?(?:又)?(?:改[交由为成送归放]|转交|变更为|作废|撤回|取消))/u.test(right)||
     /\b(?:instead|replaced|superseded|cancelled)\b/iu.test(right))return true;
  // A page label can be just the subject of a change. A later question
  // about something else cannot turn a preceding fact into a question.
  if(revision.test(after)&&(!/^(?:改[交由为成送归放]|转交|变更为)/u.test(after)||left.trim()))return true;
  if(!/[。！？.!?]$/u.test(text)){
    const question=/^[^。！？.!?\n]*[？?]/u.test(support.slice(pos+text.length));
    if(/^\s*(?:吗|么|是否)\s*$/u.test(right)||question&&(after===right||
       /^[，,；;]\s*(?:对|是|真|确定|能否|可否|可以|行吗|没错|你确定|您确定)/u.test(right)))return true;
  }
  const qualifier=/不|未|没|无权|禁止|别|勿|暂缓|等候|等我|须|只(?:有|供|限|对|可|能|准|允许|适用于)|限制|仅|除非|前提|若|假如|如果|之后|以后|才可|\b(?:not|never|unless|except|without|only|after|before|until|if|must|cannot|don't|can't)\b/iu;
  // The excerpt can also sever the trigger of an instruction, even
  // without explicit negatives. Restrict these tests to the omitted clause.
  const trigger=/一旦|如遇|只要|倘使|当[^，,。]{1,40}时|\b(?:once|when|provided that|as soon as)\b/iu;
  if([left,right].some(s=>qualifier.test(s)||approval.test(s)||trigger.test(s)))return true;
  return /\p{Script=Han}{2}后[\s，,：:]+$/u.test(left)||
    /(?:完|好|后|齐)[\s，,]*(?:再|才能?|方可)\s*$/u.test(left)||
    /(?:完|好|后|齐)[\s，,]*$/u.test(left)&&/^(?:再|才能?|方可)/u.test(text);
}

// Outcome labels apply to the claim itself. Keep a literal observation intact,
// but do not take the result verb from a neighbouring sentence, a request or
// a negation as the outcome of this claim.
function outcomeRisk(text:string,state:MemoryState){
  if(state!=="success"&&state!=="failure")return false;
  if(/或许|也许/u.test(text))return true;
  if(qualifiedResult(text))return true;
  if(state==="success"&&!positive(text,success))return true;
  const result=new RegExp((state==="success"?success:failureTerm).source,"giu");
  for(const clause of text.replace(/([：:])\s*\n\s*/gu,"$1").split(/[。！？!?；;，,\n]/u)){
    for(const match of clause.matchAll(result)){
      const before=clause.slice(0,match.index),after=clause.slice(match.index+match[0].length);
      // "通过" may describe a delivery channel rather than a positive
      // result. Preserve the wording without certifying the operation.
      if(match[0]==="通过"&&/^[\p{L}\d ]{1,12}(?:发送|传递|传输|转发|寄送)/u.test(after))return true;
      if(state==="failure"&&/\b(?:no|not|without|avoid|prevent)\b.{0,20}$/iu.test(before))return true;
      // An instruction against recording a result cannot establish that outcome.
      if(negativeDirective.test(before))return true;
      if(/(?:不[得能再会应]?|未|无须)\s*$/u.test(before)||
         /(?:若(?!干)|一旦|除非|务必|必须|(?<!申)请|要求|需要|\b(?:please|must|unless|once)\b).{0,20}$/iu.test(before)||
         /^(?:之?后|时)?(?:才|再|就(?!绪)|方可|则)/u.test(after))return true;
    }
  }
  return false;
}

function checkContent(text:string,state:MemoryState,support:string) {
  if(!safeMemoryText(text,360)||!isState(state)||/\[R\d+\]/i.test(text))return invalid();
  if(exactKeys(text).some(k=>!exactKeys(support).includes(k))||numbers(text).some(n=>!numbers(support).includes(n)))return invalid();
}

// The noun "plan" can coexist with an explicit "I agree". A statement of
// assent must never be manufactured from a refusal or a conditional clause.
const assent=(text:string)=>positive(text,approval)||/\b(?:I|we) agree\b/iu.test(text);

/** Mechanical checks are conservative. They cannot certify the meaning of arbitrary prose. */
export function checkClaim(text:string,state:MemoryState,support:string) {
  checkContent(text,state,support);
  if(approval.test(text)&&!approval.test(support)||assent(text)&&(!assent(support)||uncertain.test(support)||clipped(text,support)))return invalid();
  if(state==="success"&&(!positive(support,success)||uncertain.test(support)||failure.test(support)||failure.test(text)||uncertain.test(text))||
    state==="failure"&&(!failureTerm.test(support)||positive(text,success)))return invalid();
  if(positive(text,success)&&!positive(support,success))return invalid();
  const literal=support.split("\n").some(line=>line.trim()===text.trim());
  // A conditional or a question may contain a verbatim failure phrase. The phrase
  // alone cannot establish a failure, even if the candidate drops the question mark.
  if(state==="failure"&&hypothetical.test(support))return invalid();
  if(outcomeRisk(text,state))return true;
  if(!literal&&clipped(text,support))return true;
  if(state==="failure"&&(!failureTerm.test(text)||hypothetical.test(text)))return true;
  if(failureTerm.test(text)&&!literal)return true;
  return assent(text)||security.test(text)||security.test(support)||
    !literal&&(approval.test(text)||success.test(text)||state==="success"||state==="failure")||
    positive(text,success)&&(uncertain.test(support)||failure.test(support));
}

export function extractInput(atoms:Atom[]):MemoryModelInput {
  if(!atoms.length)throw obsolete();
  const turns=new Map<string,number>();
  // Only generated IDs enter the instructions. Conservative hints never
  // authorize a result or replace the independent quote and source checks.
  const passed:string[]=[],failed:string[]=[];
  const short=compact(atoms),choices=short?sentenceChoices(atoms):undefined;
  const material=JSON.stringify({sources:atoms.map((atom,i)=>{
    if(!safeMemoryText(atom.text,4000)||atom.role==="declaration")return invalid();
    const id="s"+(i+1);
    if((atom.role==="user"||atom.role==="file")&&!hypothetical.test(atom.text)){
      const hasSuccess=positive(atom.text,success);
      if(hasSuccess&&!uncertain.test(atom.text)&&!failure.test(atom.text)&&!outcomeRisk(atom.text,"success"))passed.push(id);
      if(!hasSuccess&&failure.test(atom.text)&&failureTerm.test(atom.text)&&!outcomeRisk(atom.text,"failure"))failed.push(id);
    }
    const turn=atom.origin.kind==="session"?atom.origin.turn:undefined;
    if(turn&&!turns.has(turn))turns.set(turn,turns.size+1);
    return {id,role:atom.role,turn:turn?turns.get(turn):undefined,
      outcome:atom.outcome,text:atom.text};
  }),parts:choices?.size?Object.fromEntries([...choices].map(([id,lines])=>[
    id,Object.fromEntries(lines.map((line,index)=>[index+1,line])),
  ])):undefined});
  const format=choices?.size?"parts":short?"quotes":"events";
  const instructions=extractionInstructions(format,atoms.length,passed,failed);
  return {role:"extract",instructions,material};
}

// An exact statement about a signature can be a condition, a file's rule or
// the assistant's own view. It is evidence for local review only. Never
// reinterpret a clipped sentence, a paraphrase or another actor's authority.
function forLocalReview(sources:Atom[],quote:string,body:string,state:MemoryState) {
  if(sources.length!==1||quote!==body||!assent(body))return false;
  const {text,role}=sources[0];
  if(role==="assistant"){
    if(state!=="proposal")return false;
    // 或许可以 can straddle the token 许可. Keep an exact suggestion
    // for local review, without weakening approval checks for other
    // roles, partial quotes, outcomes or a real permission in this text.
    const tentative=text.trim()===body&&/[或也]许可以/u.test(body)&&
      !approval.test(body.replace(/[或也]许(?=可以)/gu,""));
    if(!tentative&&!/^(?:我(?:同意|认可)|I agree\b)/iu.test(body))return false;
  }else if(role==="file"){
    if(state!=="observation")return false;
  }else if(role!=="user"||state!=="requirement"&&state!=="observation")return false;
  return text.trim()===body||text.split(/(?<=[。！？!?])|(?<=\.)\s+/u).some(s=>s.trim()===body);
}

// Compare the claims themselves. The evidence fields can both cite an
// entire message without sharing any actual claim. Repeated literal quotes
// have no disambiguating position, so check every possible intersection.
function overlaps(left:string,right:string,original:string){
  const a=literalOffsets(left,original),b=literalOffsets(right,original);
  if(!a.length||!b.length){
    const literal=(v:string)=>normalize(v).trim().replace(/[。！？.!?]+$/u,"").trim();
    const x=literal(left),y=literal(right);
    return !!x&&!!y&&(x.includes(y)||y.includes(x));
  }
  let i=0,j=0;
  while(i<a.length&&j<b.length){
    const endA=a[i]+left.length,endB=b[j]+right.length;
    const start=Math.max(a[i],b[j]),end=Math.min(endA,endB);
    if(end>start&&/\S/u.test(original.slice(start,end)))return true;
    if(endA<=endB)i++;else j++;
  }
  return false;
}

export function validateExtraction(text:string,atoms:Atom[]):Extraction {
  let parsed=parseResponse(text);
  // Decode disjoint forms before validation. Never reinterpret a
  // malformed events array or fill in an omitted ID, state or substring.
  if(compact(atoms)&&object(parsed,["quotes"])&&Array.isArray(parsed.quotes)){
    if(parsed.quotes.length>24)return invalid();
    const numbered=parsed.quotes.some(q=>object(q,["id","part","state","review"])&&"part" in q);
    const parts=numbered?sentenceChoices(atoms):undefined;
    const whole=new Map(atoms.map((a,i)=>["s"+(i+1),a.text]));
    const choices=new Map<string,Set<number>>();
    parsed={events:parsed.quotes.map(q=>{
      if(parts){
        if(!object(q,["id","part","state","review"])||typeof q.id!=="string"||
          typeof q.part!=="number"||!Number.isSafeInteger(q.part)||q.part<0)return invalid();
        const quote=q.part===0?whole.get(q.id):parts.get(q.id)?.[q.part-1];
        const chosen=choices.get(q.id)??new Set<number>();
        if(!quote||chosen.has(q.part)||chosen.has(0)||q.part===0&&chosen.size)return invalid();
        chosen.add(q.part);
        choices.set(q.id,chosen);
        return {text:quote,evidence:[{id:q.id,quote}],state:q.state,review:q.review};
      }
      if(!object(q,["id","quote","state","review"]))return invalid();
      return {text:q.quote,evidence:[{id:q.id,quote:q.quote}],state:q.state,review:q.review};
    })};
  }
  if(!object(parsed,["events"])||!Array.isArray(parsed.events)||parsed.events.length>24)return invalid();
  const index=new Map(atoms.map((a,i)=>["s"+(i+1),a]));
  const seen=new Set<string>(),literalStates=new Set<string>();
  const reserved=new Set<number>();
  const events=parsed.events.map((raw,i)=>{
    if(!object(raw,["text","state","evidence","review"])||!safeMemoryText(raw.text,360)||!isState(raw.state)||
      !flag(raw.review)||!Array.isArray(raw.evidence)||!raw.evidence.length||raw.evidence.length>6)return invalid();
    const ids=new Set<string>(),sources:Atom[]=[];
    const evidence=raw.evidence.map(e=>{
      if(!object(e,["id","quote"])||typeof e.id!=="string"||!safeMemoryText(e.quote,1000)||ids.has(e.id))return invalid();
      const atom=index.get(e.id);
      if(!atom||!atom.text.includes(e.quote)||e.quote.trim().length<Math.min(3,atom.text.trim().length))return invalid();
      ids.add(e.id);sources.push(atom);
      return {id:atom.id,quote:e.quote};
    });
    const {state}=raw,body=raw.text.trim();
    // A complete first-party outcome need not use a canonical verb. Do not extend this
    // exception to clipped evidence, model paraphrases, approvals or mixed sources.
    const directOutcome=raw.review===true&&(state==="success"||state==="failure")&&sources.length===1&&sources[0].role==="user"&&
      sources[0].text.trim()===body&&evidence[0].quote.trim()===body&&!hypothetical.test(body)&&
      !approval.test(body)&&!security.test(body)&&!uncertain.test(body)&&
      (state==="success"?!failure.test(body)&&!/(没|未|不|否)/u.test(body):!positive(body,success));
    if(sources.some(a=>a.role==="tool")&&(sources.length!==1||body!==sources[0].text.trim()))return invalid();
    if(state==="requirement"&&!sources.some(a=>a.role==="user")||
      sources.every(a=>a.role==="assistant")&&!["proposal","unverified"].includes(state)||
      sources.some(a=>a.outcome&&a.outcome!==state)||
      (state==="success"||state==="failure")&&!directOutcome&&!sources.some(a=>a.role!=="assistant"&&
        (a.outcome===state|| (state==="success"?success:failure).test(a.text))))return invalid();
    // Check the entire original as well as the quote. A literal substring can omit a preceding negation.
    const quotes=evidence.map(e=>e.quote),originals=sources.map(a=>a.text);
    const held=forLocalReview(sources,quotes[0],body,state);
    // Only an intact quote with a safe role and non-outcome state can take
    // this path. Keep the condition verbatim for local review. A fabricated
    // ref is invalid even in a held record.
    if(held)checkContent(body,state,quotes[0]);
    if(directOutcome)checkContent(body,state,body);
    const risky=held||!directOutcome&&checkClaim(body,state,quotes.join("\n"));
    const fullRisk=held||!directOutcome&&checkClaim(body,state,originals.join("\n"));
    if(!held&&assent(body)&&!sources.some(a=>a.role==="user"&&assent(a.text)))return invalid();
    const mixedRole=state==="requirement"&&sources.some(a=>a.role!=="user")&&
      !sources.some(a=>a.role==="user"&&a.text.trim()===body);
    // An unrelated user quote cannot turn the assistant's statement into
    // a fact. A separate user or file quote can directly support the claim.
    const mixedFact=["observation","success","failure"].includes(state)&&sources.some(a=>a.role==="assistant")&&
      !sources.some((a,i)=>a.role!=="assistant"&&quotes[i].includes(body));
    // The receipt wording is intentionally fixed. Its invocation identifies
    // which action occurred. Duplicate rows for one invocation remain invalid.
    const key=JSON.stringify([normalize(body),state,sources[0].role==="tool"?sources[0].id:null]);
    if(seen.has(key))return invalid();
    seen.add(key);
    if(sources.length===1&&quotes[0]===body){
      const literal=JSON.stringify([sources[0].id,body]);
      if(literalStates.has(literal))return invalid();
      literalStates.add(literal);
    }
    const reply=sources.some(a=>a.role==="user"&&scopedReply(a.text,body));
    // A proposal can describe both participants in a conversation.
    // An outside report never supplies the identity of the user.
    const conversation=state==="proposal"&&sources.some(a=>a.role==="user")&&
      sources.every(a=>a.role==="user"||a.role==="assistant")&&
      !/确认|决定|采纳|接受|选择|敲定|\b(?:confirm\w*|decid\w*|chose|accept\w*)\b/iu.test(body);
    const speaker=!conversation&&sources.some(a=>a.role!=="user"&&a.role!=="declaration")&&assignsToUser(body,quotes);
    const review=risky||fullRisk||mixedRole||mixedFact||speaker||reply||raw.review===true||scopeRisk(body,quotes)||
      quotes.some((q,i)=>q!==originals[i])&&scopeRisk(body,originals);
    if(raw.review===true||state==="superseded")reserved.add(i);
    return {text:body,state,evidence,review};
  });
  // Multiple claims can cite one line. A second, longer quote must not
  // republish a held statement or one explicitly marked historical.
  // A local warning about a bad cut concerns only that cut.
  // Snapshot review flags before marking any overlaps. Otherwise two
  // historical rows can affect each other depending on output order.
  const protectedRows=events.filter((_,i)=>reserved.has(i)).map(row=>({row,pending:row.review}));
  if(protectedRows.length){
    const sourceText=new Map(atoms.map(a=>[a.id,a.text]));
    for(const event of events){
      if(event.review)continue;
      event.review=protectedRows.some(({row,pending})=>{
        if(row===event||event.state==="superseded"&&!pending)return false;
        return event.evidence.some(e=>row.evidence.some(h=>h.id===e.id)&&
          overlaps(event.text,row.text,sourceText.get(e.id)!));
      });
    }
  }
  return {events};
}

/** Complete-turn slices, independent of titles/keywords. Newly appended turns never enlarge a leased input. */
export function pendingSlices(refs:SourceRef[],skip?:()=>void) {
  const groups=new Map<string,SourceRef[]>();
  for(const ref of refs){
    const group=ref.origin.kind==="session"?ref.origin.turn:ref.id;
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group)!.push(ref);
  }
  const slices:string[][]=[];
  let bytes=0,batch:string[]=[];
  for(const turn of groups.values()){
    const cost=turn.reduce((n,r)=>n+r.bytes+160,0);
    if(cost>120_000||turn.length>256){
      if(!skip)throw new MemoryModelError("invalid");
      skip();
      continue;
    }
    if(batch.length&&(batch.length+turn.length>48||bytes+cost>40_000)){
      slices.push(batch);batch=[];bytes=0;
    }
    bytes+=cost;
    batch.push(...turn.map(x=>x.id));
  }
  if(batch.length)slices.push(batch);
  return slices;
}

export function queueExtraction(graph:Graph,a:Access,immediate=false) {
  const {db,queue}=graph;
  queue.require(a,"background");
  const pending=db.all<{origin:string;data:string;batch:string|null}>(`SELECT origin,data,batch FROM sources s WHERE k=? AND processed=0
    AND s.id NOT IN (SELECT i.value FROM jobs j, json_each(j.ids) i WHERE j.k=? AND j.kind='extract')
    ORDER BY at,rowid`,a.key,a.key);
  const groups=new Map<string,SourceRef[]>();
  const active=new Set<string>(),imported=new Set<string>();
  for(const {origin,data,batch} of pending){
    if(a.auth.persistent&&origin.startsWith("f:"))continue;
    // An imported batch is independently reversible, even within an otherwise live conversation.
    // Keep slices of the same conversation in chronological order when queued together.
    if(batch===null&&origin.startsWith("s:"))active.add(origin);
    if(batch!==null)imported.add(origin);
    const key=JSON.stringify([origin,batch]);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key)!.push(JSON.parse(data));
  }
  let skipped=false;
  for(const refs of groups.values()){
    const now=queue.now(),newest=refs.at(-1)!;
    const due=immediate||refs.length>=24?now:newest.at+(newest.role==="file"?5000:600_000);
    const origin=originKey(newest);
    const priority=!active.has(origin)?0:imported.has(origin)?1:2;
    for(const ids of pendingSlices(refs,()=>{skipped=true;}))queue.enqueue(a,"extract",ids,priority,due);
  }
  if(skipped)db.run("UPDATE scopes SET issue='oversize' WHERE k=? AND holdUntil IS NULL",a.key);
  if(immediate)db.run("UPDATE jobs SET due=? WHERE k=? AND attempt=0",queue.now(),a.key);
}

export function commitExtraction(graph:Graph,l:Lease,atoms:Atom[],result:Extraction) {
  const {db}=graph;
  if(l.kind!=="extract" || JSON.stringify(atoms.map(a=>a.id))!==JSON.stringify(l.ids))throw obsolete();
  const refs=new Map(atoms.map(a=>[a.id,a]));
  for(const e of result.events) {
    const at=Math.max(...e.evidence.map(s=>refs.get(s.id)!.at));
    const id=sha(JSON.stringify(["event",l.key,e.state,normalize(e.text),e.evidence.map(s=>s.id).sort()]));
    db.run("INSERT INTO events(k,id,at,body,state,review,retired) VALUES(?,?,?,?,?,?,?)",
      l.key,id,at,e.text,e.state,Number(e.review),Number(e.state==="superseded"));
    indexEvent(db,l.key,id,e.text);
    for(const item of e.evidence)db.run("INSERT INTO evidence VALUES(?,?,?,?)",l.key,id,item.id,sha(item.quote));
  }
  const n=db.run("UPDATE sources SET processed=1 WHERE k=? AND processed=0 AND id IN (SELECT value FROM json_each(?))",
    l.key,JSON.stringify(l.ids));
  if(n!==l.ids.length)throw obsolete();
}
