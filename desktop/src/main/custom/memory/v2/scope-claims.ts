import type { Event } from "./contracts";

const normalize=(value:string)=>value.normalize("NFKC").toLowerCase();
// A file's "I" may be its author or a third party. A separate user
// reference does not establish that identity. Keep the attributed originals
// available, but do not silently publish a new speaker in a rewrite.
export function assignsToUser(text:string,quotes:string[]){
  return /用户|您|你|\b(?:user|you|your|yours)\b/u.test(normalize(text))&&
    !quotes.some(quote=>quote.trim()===text);
}
const sentences=(value:string)=>normalize(value).split(/[。!?;\n]|\.(?=\s|$)/u).map(s=>s.trim()).filter(Boolean);
const list=/[、,]|以及|并且|和|及|与|或|\b(?:and|or)\b/iu;
const subject=(s:string)=>s.match(/^(?:\p{Script=Han}{2}|[^\p{Script=Han}\P{L}]{4,})/u)?.[0];

// Overlapping Han pairs retain short subjects and modifiers. Elsewhere use
// complete words so a shared spelling fragment cannot link unrelated clauses.
function terms(text:string){
  const keys=new Set(text.replace(/\p{Script=Han}/gu," ").match(/\p{L}{3,}/gu)??[]);
  for(const match of text.matchAll(/(?=(\p{Script=Han}{2}))/gu))keys.add(match[1]);
  return keys;
}

// A modifier inserted into an otherwise intact sentence is different from
// two independent facts being retold in new wording.
function expanded(line:string,unit:string){
  if(line.length<=unit.length)return false;
  let i=0;
  while(i<unit.length&&line[i]===unit[i])i++;
  return line.endsWith(unit.slice(i));
}

function parallelRisk(units:Set<string>,body:string,title:string){
  const index=new Map<string,Set<string>>();
  for(const unit of units)for(const term of terms(unit)){
    if(!index.has(term))index.set(term,new Set());
    index.get(term)!.add(unit);
  }
  const matches=(text:string)=>[...terms(text)].flatMap(key=>index.has(key)?[index.get(key)!]:[]);
  const crosses=(text:string)=>{
    const hits=matches(text);
    if(hits.length<2)return false;
    // Start at the least frequent term, not every pair of source sentences.
    const smallest=hits.reduce((a,b)=>a.size<=b.size?a:b);
    for(const unit of smallest)if(hits.every(rows=>rows.has(unit)))return false;
    return true;
  };
  // A heading can extend one item's qualifier to the entire group. A joint
  // heading may still name the different objects separately.
  if(title&&matches(title).some(rows=>rows.size<units.size)&&crosses(title+"\n"+body)&&
    (!list.test(title)||title.split(list).some(crosses)))return true;
  return sentences(body).some(line=>{
    if(units.has(line)||!crosses(line))return false;
    const items=line.split(list).map(s=>s.trim()).filter(Boolean);
    if(items.every(part=>units.has(part)))return false;
    if(items.length>1)return true;
    for(const unit of units)if(expanded(line,unit))return true;
    return false;
  });
}

// Near-verbatim statements can still move a date, subject or modifier
// from another clause. Require an unchanged head AND ending, plus the
// corresponding local phrase in a second statement with a different ending.
function borrowedPhrase(body:string,lines:string[]){
  if(lines.length<2)return false;
  const tokens=(s:string)=>s.match(/\p{Script=Han}|[^\p{Script=Han}\P{L}]+|\p{N}+|[^\s]/gu)??[];
  const bases=[...new Set(lines)].map(tokens);
  if(bases.length<2)return false;
  for(const sentence of sentences(body)){
    if(lines.some(line=>line.includes(sentence)))continue;
    const words=tokens(sentence);
    const matches=new Map<string,string[][]>();
    for(const base of bases){
      let left=0,right=0;
      const n=Math.min(base.length,words.length);
      while(left<n&&base[left]===words[left])left++;
      if(left<2)continue;
      while(left+right<n&&base.at(-right-1)===words.at(-right-1))right++;
      const inserted=words.slice(left,words.length-right);
      if(!right||words.slice(-right).join("").length<2||base.length-left-right>4||
        !inserted.length||inserted.length>4||inserted.some(w=>!/^[\p{L}\p{N}]+$/u.test(w)))continue;
      // Many source lines may vary in exactly the same place. Search the
      // same phrase once. Two matches suffice to find one outside the base.
      const key=left+":"+inserted.length;
      let donors=matches.get(key);
      if(!donors){
        donors=[];
        const phrase=[words[left-1],...inserted];
        for(const other of bases){
          if(other.some((_,i)=>i>0&&i+phrase.length<other.length&&
            phrase.every((part,j)=>part===other[i+j])&&other[i+phrase.length]!==words[left+inserted.length])){
            donors.push(other);
            if(donors.length===2)break;
          }
        }
        matches.set(key,donors);
      }
      if(donors.some(other=>other!==base))return true;
    }
  }
  return false;
}

// An entire sentence or line can still be only an example, or be limited
// by a later condition. Check explicit links within one source, never across
// independent messages. Keep unrelated sentences independently usable.
const forward=/(?:不同意|禁止|不要|不得|严禁|不许|不应|反对).{0,8}(?:以下|下列|下面)|(?:以下|下列|下面).{0,14}(?:示例|例子|假设|不许|不能|禁止|不要|无效)|错误示例|反例[一二三四五六七八九十\d]*[。！：:\n]|(?:do not|don't|never)\b.{0,24}\b(?:the )?following\b|\b(?:bad example|counterexample|incorrect example)\b/iu;
const backward=/^(?:但(?:是)?|不过)?\s*(?:前提是|(?:仅在|只在|只有).{1,48}(?:才能?|方可)|(?:上[述面]|前述|刚才|以上|前面|这句|该).{0,12}(?:撤回|作废|有误|不成立|无效)|(?:but\s+)?(?:only if|provided that|ignore the above|disregard the previous)\b)/iu;
// Restrict this to the clause before an outcome. 别 can also be part
// of an unrelated noun or adverb, e.g. 别名 or 分别.
export const negativeDirective=/(?:请勿|切勿|不要|严禁|禁止|(?<![分区个特识类])(?:别|勿|莫)(?:再|直接|随意|误|擅自|轻易)?(?:把|将|算|当|标|记|视|认|写|填|看|报|说|判|作|按|计|解读|理解|称|假定))/u;
const illustration=/(?:占位|模拟|虚构|练习|格式)(?:用的?)?(?:示例|例句|样本)[:：。!！\n]/u;
const exampleNote=/^(?:以上|前面|前述|上述|这句|该句)(?:内容)?(?:仅|只)?(?:为|是|作)(?:示例|举例|例句|模拟|占位|练习)/u;
export function qualifiedResult(text:string){
  return forward.test(text)||illustration.test(text)||sentences(text).some(s=>backward.test(s)||exampleNote.test(s));
}
// A numbered sentence can also occur as the end of a longer, earlier
// sentence. Align it with the complete sentence before examining neighbours.
export function literalOffsets(body:string,source:string){
  const all:number[]=[],sentences:number[]=[];
  if(!body)return all;
  const complete=/[。！？!?]$/u.test(body);
  for(let i=source.indexOf(body);i>=0;i=source.indexOf(body,i+1)){
    all.push(i);
    if(complete){
      let j=i-1;
      while(j>=0&&/[ \t\r]/u.test(source[j]))j--;
      if(j<0||/[。！？!?\n]/u.test(source[j]))sentences.push(i);
    }
  }
  return sentences.length?sentences:all;
}
export function dependentSentence(body:string,source:string){
  if(forward.test(source)||illustration.test(source))return true;
  if(body===source)return false;
  return literalOffsets(body,source).some(index=>{
    const intro=source.slice(0,index).trimEnd();
    if(/[:：]$/u.test(intro)&&negativeDirective.test(intro.split(/[。！？!?；;，,\n]/u).at(-1)!))return true;
    const next=source.slice(index+body.length).replace(/^[。！？.!?\s]+/u,"");
    return backward.test(next)||exampleNote.test(next)||
      /^(?:但|不过)?(?:后来|之后|现已|随后)(?:又)?改(?:由|交|为|成|放|送|归)/u.test(next);
  });
}

/** Detect a parallel series in one paragraph or across consecutive events.
 * Two complementary claims or an incidental shared term do not make a list.
 * This check only flags review. It never rewrites evidence or links pages. */
export function scopeRisk(body:string,basis:string[],title=""){
  if(basis.some(text=>dependentSentence(body,text)))return true;
  if(!title&&basis.some(text=>text.includes(body)))return false;
  const rows=basis.flatMap(sentences);
  if(borrowedPhrase(body,rows))return true;
  for(let i=0;i<rows.length;){
    const head=subject(rows[i]),start=i++;
    if(!head)continue;
    while(i<rows.length&&subject(rows[i])===head)i++;
    if(i-start<3)continue;
    const group=new Set(rows.slice(start,i));
    if(group.size>=3&&parallelRisk(group,normalize(body),normalize(title)))return true;
  }
  return false;
}

// Check narrowly identifiable edits, not the truth of arbitrary paraphrases.
// Keep both sides of the changed words, including the subject and object.
const current=/^(?:目前|当前|现在)|(?:目前|当前|现在)$/u;
const negative=/(?:尚|并|还|暂时?|仍然?|依然)?(?:未|没(?:有)?)|不再|不得|禁止|不|\b(?:not(?: yet)?|never|no longer)\b/iu;
const positive=/已经|已|仍然?|继续|可以|\balready\b/iu;
const planned=/(?:原(?:先|本)?|曾(?:经)?)(?:计划|拟|定|打算)|计划|\b(?:was|were) (?:scheduled|planned) (?:for|to)\b/iu;
const pending=/(?:当前|现在|目前)?(?:仍然?|还|依然)(?:待|需(?:要)?|要|未)|(?:当前|现在|目前)(?:待|需(?:要)?)|\b(?:is |are )?still (?:pending|to be)\b/iu;
const clauses=(text:string)=>sentences(text).flatMap(s=>s.split(/[,，]/u)).map(s=>s.trim()).filter(Boolean);
const omit=(line:string,modifier:RegExp)=>line.replace(modifier,"").replace(/\s+/gu," ").trim();
function changedPhase(line:string,rows:string[]){
  if(rows.some(row=>row.includes(line)))return false;
  const assertion=omit(line,positive);
  if(assertion.length>=3&&rows.some(row=>{
    const at=row.search(negative);
    if(at<0)return false;
    if(omit(row,negative)===assertion)return true;
    // A present-time marker may precede the subject or the negative.
    // Retain dates and all other qualifiers on either side of the edit.
    const subject=row.slice(0,at).replace(current,"");
    return subject.length<at&&omit(subject+row.slice(at),negative)===assertion;
  }))return true;
  if(!pending.test(line))return false;
  const task=omit(line,pending);
  return task.length>=3&&rows.some(row=>planned.test(row)&&omit(row,planned)===task);
}

// Only compare decisions with an identical explicit subject and an explicit
// transition. The order of event IDs (even within one source) has no meaning.
const decision=/敲定|决定|确定|选定|采用|采纳|定下|定案|定稿|定夺|确认/u;
const later=/^(?:后来|随后|之后|此后|最终|最后)|(?:后来|随后|之后|此后|最终|最后|现(?=已))(?=(?:已经?|正式)?$)/u;
const undecided=/(?:尚|并|还|暂时?|仍然?|依然)?(?:未|没(?:有)?)(?:正式|最终)?$/u;
function decisionOf(line:string,open:boolean){
  const match=decision.exec(line);
  if(!match)return;
  const prefix=line.slice(0,match.index);
  if(open!==undecided.test(prefix)||!open&&!later.test(prefix))return;
  const subject=(open?prefix.replace(undecided,"").replace(current,"").replace(/^至今/u,""):
    prefix.replace(later,"").replace(/(?:已经?|正式)$/u,"")).trim();
  const object=line.slice(match.index+match[0].length).replace(/^(?:是否|为|了)/u,"").trim();
  if(subject.length>=2)return {subject,object};
}

// A question qualifies its own sentence. Keep a comma-separated transition
// with the immediately following clause, preserving the verbatim line for
// the check that the page already reports the decision.
function* resolutions(value:string){
  for(const sentence of normalize(value).split(/(?<=[。!?;\n])|(?<=\.)\s+/u)){
    if(sentence.includes("?"))continue;
    const lines=clauses(sentence);
    for(const [i,line] of lines.entries()){
      const previous=lines[i-1];
      const prefix=previous&&later.exec(previous)?.[0]===previous?previous:"";
      const resolution=decisionOf(prefix+line,false);
      if(resolution)yield {line,...resolution};
    }
  }
}

/** Only the organizer has page titles and related events. A shared source
 * can warn against a reversal but never supplies a missing citation. */
export function pageRisk(body:string,title:string,events:Event[],available:Iterable<Event>){
  const rows=events.flatMap(e=>clauses(e.text)),text=clauses(body),head=clauses(title.replace(/记录$/u,""));
  if(text.some(line=>changedPhase(line,rows))||head.some(line=>changedPhase(line,text)))return true;
  // A literal body and a title copied only from a different event can be
  // individually supported while attributing the statement to the wrong item.
  const topic=normalize(title).replace(/(?:记录|状态|进度)$/u,"").trim();
  const unbound=events.some(e=>e.text===body)&&!normalize(body).includes(topic)&&terms(topic).size>0;
  const open=[...text,...head].flatMap(line=>{
    const claim=decisionOf(line,true);
    return claim?[{...claim,heading:head.includes(line)}]:[];
  });
  if(!unbound&&!open.length)return false;
  const sources=new Set(events.flatMap(e=>e.sources));
  for(const e of available){
    if(!e.sources.some(id=>sources.has(id)))continue;
    if(unbound&&clauses(e.text).some(line=>line.startsWith(topic)))return true;
    if(!open.length||e.state==="proposal"||e.state==="unverified"||e.state==="superseded")continue;
    for(const resolution of resolutions(e.text)){
      if(open.some(claim=>(claim.heading||!text.includes(resolution.line))&&claim.subject===resolution.subject&&
        (!claim.object||claim.object===resolution.object)))return true;
    }
  }
  return false;
}
