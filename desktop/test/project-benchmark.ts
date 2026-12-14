// Development fixtures and generated load only. Keep sealed experiment inputs separate.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {projectTemp} from "./fixtures/project-temp";
import assert from "node:assert/strict";
import { ProjectCatalog } from "../src/main/custom/memory/catalog";
import { EmbeddingQueue } from "../src/main/custom/memory/embedding-queue";
import { ProjectIndex } from "../src/main/custom/memory/project-index";
import { retrieve,type Method } from "../src/main/custom/memory/retrieval";
import { sha } from "../src/main/custom/memory/paths";
import { CrossEncoder,rankerSha } from "./fixtures/cross-encoder";
import { projectModel } from "../src/shared/project-model";
const file=readFileSync(process.argv.includes("--noise")?"test/fixtures/retrieval-noise.json":"../scripts/batch0/cases.json");
const dev=JSON.parse(file.toString()) as {sources:Record<string,string>;queries:string[][]};
const dir=process.env.HC_E5_DIR;
assert(dir);
const root=realpathSync(mkdtempSync(path.join(projectTemp(),"hc-ranking-")));
const enc=new EmbeddingQueue(path.resolve("out/main/encoder-worker.js"),dir);
const create=(tag:string)=>{
  const base=path.join(root,tag),userData=path.join(base,"profile"),source=path.join(base,"sources");
  mkdirSync(userData,{recursive:true});mkdirSync(source);
  const c=new ProjectCatalog({userData,managedRoots:[]},()=>"synthetic");
  const scope=c.add(source,c.inspect(source).identity,"示例",["txt"]);
  const db=new ProjectIndex(scope,c.home,undefined,undefined,enc.encode);
  return {source,db,home:c.home};
};
const init=performance.now();
const bge=process.env.HC_BGE_DIR?await CrossEncoder.create(process.env.HC_BGE_DIR):undefined;
const bgeInit=Math.round(performance.now()-init);
const methods:(Method|"bge")[]=["lexical","vector","fusion","hybrid","rerank"];
if(bge)methods.push("bge");
async function run(db:ProjectIndex,q:string,limit:number,method:typeof methods[number]){
  if(method!=="bge")return retrieve(db,q,limit,{method});
  const r=await retrieve(db,q,Math.max(limit,12),{method:"rerank"});
  r.matches=(await bge!.rank(q,r.matches)).slice(0,limit);
  return r;
}
const ms=(t:number)=>Math.round(performance.now()-t);
const timing=(times:number[])=>{
  times.sort((a,b)=>a-b);
  return {n:times.length,p50:times[Math.ceil(times.length*.5)-1],p95:times[Math.ceil(times.length*.95)-1],max:times.at(-1)};
};
async function development() {
  const {source,db}=create("small");
  try {
    for(const [key,value] of Object.entries(dev.sources))writeFileSync(path.join(source,key+".txt"),value);
    const t=performance.now();
    await db.scan();await db.encoded();
    const readyMs=ms(t);
    assert.equal(db.coverage().semantic?.done,Object.keys(dev.sources).length);
    const queries=[];
    const scores:Record<string,Record<string,number>>={};
    for(const [group,question,...targets] of dev.queries){
      const result:Record<string,number[]>={};
      const lists=new Map<string,string[]>();
      const record=(method:string,ids:string[])=>{
        lists.set(method,ids);
        const grades=scores[method]??={};
        const ranks=result[method]=targets.map(k=>ids.indexOf(k)+1);
        grades[group]=(grades[group]??0)+Number(ranks.every(i=>i>0&&i<=5));
      };
      for(const method of methods) {
        const {matches}=await run(db,question,20,method);
        assert(matches.every(m=>m.source.count===1&&m.part===0));
        record(method,matches.map(m=>path.parse(m.source.name).name));
      }
      // Replay only in these single-passage fixtures. No extra routes or encodings in the live product.
      const hybrid=lists.get("hybrid")!,vectors=lists.get("vector")!,literal=lists.get("lexical")!;
      const leaders=[vectors[0],literal[0],vectors[1]].filter(Boolean);
      record("leaders",[...new Set([...leaders,...hybrid])].slice(0,20));
      record("retained",[...new Set([...hybrid.slice(0,1),...leaders,...hybrid])].slice(0,20));
      queries.push({question,targets,ranks:result});
    }
    return {caseSha256:sha(file),model:projectModel.revision,...(bge?{bgeSha:rankerSha,bgeInit}:{}),readyMs,scores,queries};
  } finally {db.close();}
}
async function load(count:number) {
  const {source,db,home}=create("load"+count);
  try {
    const texts=Object.values(dev.sources);
    for(let i=0;i<count/10;i++){
      const chunks=Array.from({length:10},(_,j)=>"批次 "+i+" 记录 "+j+"。"+texts[(i*10+j)%texts.length]);
      writeFileSync(path.join(source,("0000"+i).slice(-4)+".txt"),chunks.join("\n\n"));
    }
    const start=performance.now();
    await db.scan();
    const lexicalMs=ms(start);
    await db.encoded();
    const totalMs=ms(start);
    const progress=db.coverage().semantic!;
    assert.equal(progress.done,count);
    const disk=readdirSync(home).filter(f=>f.includes(".sqlite")).reduce((n,f)=>n+statSync(path.join(home,f)).size,0);
    const results:Record<string,object>={};
    for(const method of methods) {
      const times:number[]=[];
      let fallback=0;
      for(let i=0;i<110;i++) {
        const t=performance.now();
        const r=await run(db,dev.queries[i%dev.queries.length][1],5,method);
        if(i>=10) {
          times.push(ms(t));
          if(/超时|不可用/.test(r.method))fallback++;
        }
      }
      results[method]={...timing(times),fallback};
    }
    return {count,lexicalMs,totalMs,disk,peakRSSKiB:process.resourceUsage().maxRSS,results};
  } finally {db.close();}
}
try {
  const small=await development();
  const performanceData=[];
  if(process.argv.includes("--load"))for(const n of [1000,10000])performanceData.push(await load(n));
  console.log(JSON.stringify({...small,performanceData},null,2));
} finally {
  await bge?.close();
  enc.stop();
  rmSync(root,{recursive:true,force:true});
}
