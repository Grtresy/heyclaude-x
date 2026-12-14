import type {Match} from "../../../shared/projects";
import {bigrams,exactKeys,normalize} from "./lexical";

type Hit={row:Match;body:string;weight:number;keys:string[];anchors:Set<string>};
const key=(m:Match)=>m.source.id+":"+m.source.version+":"+m.part;
const word=(w:string)=>new RegExp("\\b"+w+"\\b");
const contains=(text:string,w:string)=>/^[a-z]+$/.test(w)?word(w).test(text):text.includes(w);
const anchors=(s:string)=>{
  const set=new Set<string>();
  for(const seq of s.match(/[\p{Script=Han}]{3,}|[a-z][a-z0-9_-]{4,}/gu)??[]){
    if(/^[a-z]/.test(seq))set.add(seq);
    else {
      const a=Array.from(seq);
      for(const width of [3,5])for(let i=0;i<=a.length-width;i++)set.add(a.slice(i,i+width).join(""));
    }
  }
  return set;
};
const count=(rows:Hit[],choose:(h:Hit)=>Set<string>)=>{
  const totals=new Map<string,number>();
  for(const r of rows)for(const w of choose(r))totals.set(w,(totals.get(w)??0)+1);
  return totals;
};

/** Use only the visible candidate pool. Never interpret agreement, date, or file recency as confirmation. */
export function rerank(query:string,lexical:Match[],vectors:Match[],related:Match[],topics:string[][]) {
  const q=normalize(query);
  const terms=[...new Set([...bigrams(q),...(q.match(/[a-z][a-z0-9_-]{2,}/g)??[])])].slice(0,40);
  const hits=new Map<string,Hit>();
  for(const [list,scale] of [[vectors,1.5],[lexical,.75],[related,.32]] as const){
    for(const [rank,row] of list.entries()){
      const id=key(row);
      let hit=hits.get(id);
      // The vector row ends at the split. Lexical search may have verified a matching continuation.
      if(!hit || row.through===row.part+1 && hit.row.through===undefined &&
        row.locator===hit.row.locator && row.text.startsWith(hit.row.text)){
        const body=normalize((row.heading??"")+"\n"+row.text);
        hit={row,body,weight:hit?.weight??0,keys:exactKeys(body),anchors:anchors(body)};
        hits.set(id,hit);
      }
      hit.weight+=scale/(1+rank/4);
    }
  }
  const all=[...hits.values()];
  const common=count(all,h=>h.anchors);
  for(const hit of all){
    if(q.length>=3&&hit.body.includes(q))hit.weight+=1.2;
    let matches=0;
    for(const t of terms)if(contains(hit.body,t))matches++;
    hit.weight+=.65*Math.min(1,matches/Math.max(1,Math.min(5,terms.length)));
    for(const group of topics)if(group.some(w=>contains(hit.body,w)))hit.weight+=1.28;
  }
  all.sort((a,b)=>b.weight-a.weight);
  // A candidate can clarify a reference in another. Allow a single bounded hop among uncommon shared phrases.
  const seeds=all.slice(0,3);
  for(const hit of all){
    let best=0;
    for(const seed of seeds){
      if(hit===seed||hit.keys.length&&seed.keys.length&&!hit.keys.some(k=>seed.keys.includes(k)))continue;
      let shared=0;
      for(const w of seed.anchors){
        if(!q.includes(w)&&common.get(w)!<=4&&hit.anchors.has(w))shared+=w.length>=5?3:1;
        if(shared>=6)break;
      }
      best=Math.max(best,Math.min(1.55,shared*.32));
    }
    hit.weight+=best;
  }
  return all.sort((a,b)=>b.weight-a.weight).map(h=>h.row);
}
