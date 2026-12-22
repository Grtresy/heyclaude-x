import { Buffer } from "node:buffer";
const tokenizer=new Intl.Segmenter("zh-CN",{granularity:"word"});
const skip=new Set("是否 这个 什么 怎么 一下 可以 哪个 还有 现在 告诉 请问 有关 根据 之前 当时 查找 我们 情况 帮我 找到 then the what when where which with are was were from have".split(" "));
export const normalize=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/[‐‑‒–—−]/g,"-");
export function exactKeys(s:string) {
  const found=normalize(s).match(/(?<![a-z0-9_-])(?:[a-z][a-z0-9]{0,20}(?:[-_][a-z0-9]{1,24})*[-_]\d+[a-z0-9]*(?:[-_][a-z0-9]+)*|[a-z]{1,10}\d{2,}[a-z]?)(?![a-z0-9_-])/g)??[];
  return [...new Set(found)];
}
function codes(s:string) { return exactKeys(s).map(t=>"k"+Buffer.from(t).toString("hex")); }
function tokens(s:string) {
  return [...tokenizer.segment(normalize(s))].filter(t=>t.isWordLike && !skip.has(t.segment) && t.segment.length<=80).map(t=>t.segment);
}
export function bigrams(s:string) {
  return normalize(s).split(/[^\p{Script=Han}]+/u).flatMap(t=>{
    const a=[...t];
    return a.slice(1).map((x,i)=>a[i]+x);
  });
}
export function lexicalFields(text:string,title:string,adjacent="") {
  const edge=adjacent ? bigrams(text.slice(-1)+adjacent.slice(0,1)) : [];
  return [tokens(text).join(" "),[...bigrams(text),...edge].join(" "),codes(exactKeys(text).length?text:title).join(" "),
    [...tokens(title),...bigrams(title)].join(" ")];
}
const clause=(key:string,terms:string[])=>key+" : ("+[...new Set(terms)].slice(0,48)
  .map(term=>'"'+term.replaceAll('"','""')+'"').join(" OR ")+")";
export function expression(q:string,mode:"all"|"words"|"pairs"="all") {
  const keys=codes(q);
  if(keys.length) return clause("codes",keys);
  const words=tokens(q).filter(x=>x.length>1 || /[a-z0-9]/.test(x) || q.trim().length<=2);
  const pairs=bigrams(q).filter(p=>!skip.has(p));
  const clauses=[];
  if(mode!=="pairs" && words.length) clauses.push(clause("words",words));
  if(mode!=="words" && pairs.length) clauses.push(clause("pairs",pairs));
  if(words.length || pairs.length) clauses.push(clause("title",[...words,...pairs]));
  return clauses.join(" OR ");
}
export function matchesKeys(keys:readonly string[],source:string){
  if(!keys.length)return true;
  const ids=exactKeys(source);
  return keys.some(k=>ids.includes(k));
}
export const exactAllowed=(q:string,source:string)=>matchesKeys(exactKeys(q),source);

/** Prefer identifiers in the actual passage. A heading can supply missing context but never override a different key. */
export function exactPassage(q:string,body:string,heading:string|null,rel:string) {
  if(!exactKeys(q).length)return true;
  const strongest=[body,heading??"",rel.split("/").at(-1)!].find(s=>exactKeys(s).length);
  return !!strongest&&exactAllowed(q,strongest);
}
export function retrievalQuery(raw:string) {
  if(raw.length<=512)return raw;
  const keys=exactKeys(raw);
  if(keys.length) {
    let result="";
    for(const id of keys) {
      if(result.length+id.length+1>512)break;
      result+=(result?" ":"")+id;
    }
    return result;
  }
  // Cutting through a longer ASCII word must never invent an exact key.
  return raw.slice(0,512).replace(/[\uD800-\uDBFF]$/u,"").replace(/[a-z0-9_\-‐‑‒–—−]+$/i,"");
}

/** Never turn the prefix of an identifier into a seemingly different identifier. */
export function intactPrefix(chars:string[],length:number) {
  const key=(c?:string)=>!!c&&/[a-z0-9_\-‐‑‒–—−]/i.test(c.normalize("NFKC"));
  while(length && key(chars[length-1]) && key(chars[length]))length--;
  return chars.slice(0,length).join("");
}
