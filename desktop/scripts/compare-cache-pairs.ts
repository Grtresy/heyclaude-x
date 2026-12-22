// Compare only synthetic outputs from check-cache-pairs.ts. No server or real history.
import {readFileSync} from "node:fs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {organizeLab} from "../test/fixtures/memory-v2-organize";
import {Recall,packMemory} from "../src/main/custom/memory/v2/recall";
type Row={id:number;role:string;input:number;output:number;costUSD:number;cache:{read:number;write:number};valid:boolean;quality:boolean;text:string};
const files=process.argv.slice(2);
const pairs:Record<string,Row[]>=files.length?Object.fromEntries(files.map(file=>[file,
  readFileSync(file,"utf8").trim().split("\n").map(l=>JSON.parse(l) as Row)])):
  JSON.parse(readFileSync(new URL("../../docs/v2/cache-samples.json",import.meta.url),"utf8"));
for(const [file,rows] of Object.entries(pairs)){
  assert.equal(rows.length,12);
  for(const role of ["extract","consolidate","all"]){
    const group=rows.filter(v=>role==="all"||v.role===role);
    const sum=(fn:(v:Row)=>number)=>group.reduce((a,v)=>a+fn(v),0);
    console.log(file,role,{input:sum(v=>v.input),read:sum(v=>v.cache.read),write:sum(v=>v.cache.write),
      hit:sum(v=>v.cache.read)/sum(v=>v.input),output:sum(v=>v.output),cost:sum(v=>v.costUSD),
      valid:sum(v=>+v.valid),strict:sum(v=>+v.quality)});
  }
  test("independent downstream retrieval "+file,async t=>{
    const x=organizeLab(t);
    const targets:string[]=[];
    for(const row of rows.filter(r=>r.role==="consolidate")){
      const extract=rows.find(r=>r.role==="extract"&&r.id===row.id)!;
      const fact=JSON.parse(extract.text).quotes.find((v:{id:string})=>v.id==="s1").quote;
      const {changes}=JSON.parse(row.text);
      assert.equal(changes.length,1);assert.equal(changes[0].event,"e1");
      x.addTurn(fact);await x.extract();
      assert.equal(await x.run(()=>changes),"completed");
      targets.push(fact);
    }
    // Same controlled user-source fixture in both arms, only page placement varies.
    const recall=async(query:string)=>{
      const s=await new Recall(x.sources,x.full,x.current).select(query,"other",new AbortController().signal,undefined,undefined,true);
      let n=0;return packMemory(s,()=>"R"+(++n)).value.items.map(i=>i.excerpt);
    };
    let matched=0;
    for(const target of targets)if((await recall(target.slice(0,2)+"的布景是什么？")).includes(target))matched++;
    const generic=await recall("继续吧");
    console.log({matched,generic:targets.filter(f=>generic.includes(f)).length});
  });
}
