import {type EvidenceItem,MAX_EVIDENCE} from "../../../../../src/project-context";
import {bigrams,exactAllowed,exactKeys,normalize,retrievalQuery} from "./lexical";
import {concepts} from "./retrieval";

const size=(s:unknown)=>Buffer.byteLength(JSON.stringify(s));
const key=(s:string)=>/[a-z0-9_\-‐‑‒–—−]/i.test(s.normalize("NFKC"));
const sentence=/[。！？!?\n]/u;

/** Fit the serialized byte budget without privileging the opening of a long or amended record. */
export function cut(item:EvidenceItem,budget=MAX_EVIDENCE,query=""):EvidenceItem|undefined {
  if(size(item)<=budget)return item;
  const q=normalize(retrievalQuery(query).trim());
  const keys=exactKeys(q);
  const words=new Set([...bigrams(q),...(q.match(/[a-z0-9_-]{2,}/g)??[])]);
  const groups=concepts(q);
  const chars=Array.from(item.excerpt);
  const result={...item,excerpt:"",limited:true};
  const room=budget-size(result)-6; // allow an ellipsis at each boundary
  if(room<=0)return;
  const lengths=new Uint32Array(chars.length+1);
  for(let i=0;i<chars.length;i++)lengths[i+1]=lengths[i]+size(chars[i])-2;
  const inside=(i:number)=>i>0&&i<chars.length&&key(chars[i])&&key(chars[i-1]);
  let best=-1,start=0,end=0;
  const targetInBody=!!keys.length&&exactAllowed(q,item.excerpt);
  const test=(a:number,b:number)=>{
    while(a<b&&inside(a))a++;
    while(b>a&&inside(b))b--;
    if(b<=a)return;
    const sample=chars.slice(a,b).join("");
    if(!sample.trim())return;
    const text=normalize(sample);
    if(keys.length&&!exactAllowed(q,text)){
      if(targetInBody||exactKeys(text).length||!exactAllowed(q,[item.name,item.locator].join(" ")))return;
    }
    let score=q&&text.includes(q)?20:0;
    for(const word of words)if(text.includes(word))score+=3;
    for(const group of groups)if(group.some(w=>text.includes(w)))score+=3;
    // Prefer a complete ending over an open-ended tie, and complete sentences if possible.
    score+=Number(!a||sentence.test(chars[a-1]))*.1+Number(b===chars.length||sentence.test(chars[b-1]))*.1;
    if(score>best){best=score;start=a;end=b;}
  };
  let right=0;
  for(let left=0;left<chars.length;){
    right=Math.max(right,left);
    while(right<chars.length&&lengths[right+1]-lengths[left]<=room)right++;
    test(left,right);
    if(right===chars.length)break;
    left+=Math.max(1,Math.floor((right-left)/4));
  }
  let tail=chars.length;
  while(tail>0&&lengths[chars.length]-lengths[tail-1]<=room)tail--;
  test(tail,chars.length);
  if(best<0)return;
  result.excerpt=(start?"…":"")+chars.slice(start,end).join("")+(end===chars.length?"":"…");
  return result;
}
