/**
 * E01 local benchmark. Run from desktop/ with an independently sealed set. Only counts go to stdout.
 * Add --audit to select the paired second set. First-set replays keep the original scoring and instructions.
 * --smoke uses invented public fixtures and a deterministic stand-in. --smoke-mlx tries the real local pipe.
 */
import {randomUUID} from "node:crypto";
import {language as localLanguage,planning,answering,type Sample} from "./fixtures/offline-language";
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {formats} from "../src/shared/projects";
import {ProjectCatalog} from "../src/main/custom/memory/catalog";
import {EmbeddingQueue} from "../src/main/custom/memory/embedding-queue";
import {ProjectIndex,type Parse} from "../src/main/custom/memory/project-index";
import {ProjectTurn,bytes} from "../src/main/custom/memory/turn";
import {retrieve,type Method} from "../src/main/custom/memory/retrieval";
import {sha} from "../src/main/custom/memory/paths";
import {projectModel} from "../src/shared/project-model";
import {CrossEncoder,rankerSha} from "./fixtures/cross-encoder";
import {loadCorpus,measure,manifest,auditManifest,auditMethods,syntheticPassages,citationPattern,parsePlan,requireValid,type Source,type Piece,type Labels,type Question} from "./fixtures/blind";
import {acceptsContext,assistantContract,assistantInstructions,checkedReply,withReferences} from "../../src/server/project-tools";
import {validContext,validReadParams,type EvidenceItem,type ProjectTool,type ReadParams} from "../../src/project-context";

type Variant=typeof auditMethods[number]|Method|"bge"|"basic"|"basicTools"|"hybridTools"|"rerankTools";
const methods:Variant[]=["lexical","basic","vector","fusion","hybrid","rerank","bge","basicTools","hybridTools","rerankTools"];
const asOf="2031-12-31 23:59:59 +08:00";
const audit=process.argv.includes("--audit");
const params=process.argv.slice(2).filter(p=>p!=="--audit");
const [flag,destination]=params;
const control=JSON.parse(readFileSync(new URL("./fixtures/control-instructions.json",import.meta.url),"utf8")) as string[];
const digest=(instructions:string[])=>sha(JSON.stringify({planning,answering,asOf,instructions}));
const controlSha=digest(control);
requireValid(controlSha==="446ec564b507caa2c59f65b1577d4258426b5b98dfebc1860e98f15da19a8f50");
const simulated=flag==="--smoke",smoke=simulated||flag==="--smoke-mlx";
const language=()=>localLanguage(simulated);
function example():ReturnType<typeof loadCorpus>{
  const body="第三站为丙城，当日返回乙城过夜";
  return {
    sources:[
      {id:"x",project:"a",title:"汇总",format:"md",body},
      {id:"y",project:"a",title:"汇总",format:"pdf",body:"建议留在丙城，尚未决定"},
      {id:"z",project:"b",title:"汇总",format:"md",body:"丙城留宿"},
    ],
    queries:[{id:"s",question:"第三站住哪？",answer:"乙城",expected:["x"],forbidden:["z"],group:"phrase"}],
    labels:{s:{anchors:[{sid:"x",quote:body,start:0,end:body.length}],primary:false}},
  };
}
const parse:Parse=async (bytes,kind)=>{
  const text=Buffer.from(bytes).toString("utf8");
  return {state:"ready",passages:syntheticPassages(text,kind,audit)};
};
type Bank={catalog:ProjectCatalog;all:Map<string,ProjectIndex>;visible:string;names:Map<string,string>};
async function build(root:string,sources:Source[],opened:ProjectIndex[],enc?:EmbeddingQueue):Promise<Bank>{
  mkdirSync(root);
  const userData=path.join(root,"home");
  mkdirSync(userData);
  const catalog=new ProjectCatalog({userData,managedRoots:[]},()=>"synthetic");
  const names=new Map<string,string>(),all=new Map<string,ProjectIndex>();
  let visible="";
  for(const group of ["a","b"] as const){
    const folder=path.join(root,group);
    mkdirSync(folder);
    const rows=new Map<string,string>();
    for(const [i,s] of sources.entries()) {
      if(s.project!==group)continue;
      requireValid(!/[\\/\0]/.test(s.title)&&formats.includes(s.format));
      const dir=String(i).padStart(5,"0");
      mkdirSync(path.join(folder,dir));
      const relative=dir+"/"+s.title+"."+s.format;
      writeFileSync(path.join(folder,relative),s.body,{flag:"wx",mode:0o600});
      rows.set(relative.normalize("NFC"),s.id);
    }
    let scope=catalog.add(folder,catalog.inspect(folder).identity,"隔离评测 "+group,[...formats]);
    if(enc)scope=catalog.configure(scope.id,{semantic:true});
    const db=new ProjectIndex(scope,catalog.home,parse,undefined,enc?.encode);
    opened.push(db);
    all.set(scope.id,db);
    await db.scan();
    await db.encoded();
    const c=db.coverage();
    requireValid(c.complete===rows.size&&(!enc||c.semantic?.done===rows.size));
    for(let i=0;i<rows.size;i+=100)for(const row of db.list(i,100).sources){
      const id=rows.get(row.name.normalize("NFC"));
      requireValid(id&&!names.has(row.id));
      names.set(row.id,id);
    }
    if(group==="a")visible=scope.id;
    else requireValid(!catalog.access(scope.id,"offline"));
  }
  requireValid(names.size===sources.length);
  return {visible,names,all,catalog};
}

const contract=(tools:boolean)=>assistantContract({assistantSurfaceV1:true,userMessageStatus:true,contextV1:true,
  projectReadV1:tools,cancel:true},"chat");
const candidate=(tools:boolean)=>assistantInstructions(contract(tools));
const variant=(m:string)=>m==="oldBasic"?"basic":m==="oldHybrid"?"hybrid":m==="oldHybridTools"?"hybridTools":m;
async function assess(bank:Bank,model:ReturnType<typeof language>,cross:CrossEncoder|undefined,method:Variant,question:string,prefix:number){
  const {names,visible,catalog,all}=bank;
  const canRead=method.endsWith("Tools");
  const system=(tools:boolean)=>audit&&!method.startsWith("old")?candidate(tools):control[Number(tools)];
  const kind=variant(method).replace(/Tools$/,"");
  const rank:Method=kind==="basic"?"hybrid":kind==="bge"?"rerank":kind as Method;
  const authorized=catalog.allow(visible,"offline",canRead?"full":"excerpts");
  requireValid(authorized);
  const source=(id?:string)=>{
    const sid=id&&names.get(id);
    requireValid(sid);
    return sid;
  };
  const index=(id:string)=>{
    const i=all.get(id);
    requireValid(i&&id===authorized.projectId&&catalog.valid(authorized));
    return i;
  };
  const searches:{elapsed:number;fallback:boolean;raw:Piece[]}[]=[];
  const start=performance.now(),message=randomUUID();
  const turn=new ProjectTurn({
    authorize:a=>requireValid(catalog.valid(a)),
    list:async(id,offset,count,folder,type)=>index(id).list(offset,count,folder,type),
    search:async(id,query,count=10,folder)=>{
      const then=performance.now();
      const result=await retrieve(index(id),query,count,{method:rank,folder});
      if(kind==="bge")result.matches=await cross!.rank(query,result.matches);
      const raw=result.matches.map(m=>({sid:source(m.source.id),text:m.text}));
      searches.push({raw,elapsed:Math.round(performance.now()-then),fallback:/超时|不可用/.test(result.method)});
      return result;
    },
    read:async(id,c,count,folder)=>index(id).read(c.id,c.version,c.part,count,folder),
    validate:(id,refs,folder)=>index(id).validate(refs,folder),
  },{authorized,owner:"offline",conversation:randomUUID(),message,valid:()=>true});
  try{
    // Paired comparisons use the same opaque tag sequence for this repetition, in the isolated harness only.
    if(audit)turn["prefix"]=prefix;
    const context=await turn.prepare(question);
    requireValid(validContext(context)&&acceptsContext(contract(canRead),{
      type:"user_message",id:message,text:question,contextV1:context,projectReadGrant:canRead?turn.grant:undefined,
    },false));
    const resolve=(items:EvidenceItem[])=>items.map(i=>({
      ref:i.ref,sid:source(turn.refs.get(i.ref)?.citation?.id),text:i.excerpt,
    }));
    const initial=resolve(context.items);
    const prepareMs=Math.round(performance.now()-start);
    const prompt={asOf,user:withReferences(question,context,canRead)};
    let planCost:Omit<Sample,"text">|undefined;
    let badPlan=0,rejected=0,reads=0,requests=0;
    const tools:{name:ProjectTool;args:ReadParams;reply:string}[]=[];
    const delivered=initial.slice();
    if(canRead){
      const {text,...cost}=await model.generate("plan",system(true)+"\n"+planning,prompt);
      planCost=cost;
      const plan=parsePlan(text,new Set(context.items.map(item=>item.ref)));
      if(!plan)badPlan++;
      async function call(name:ProjectTool,args:ReadParams) {
        if(!validReadParams(name,args)){rejected++;return;}
        const result=checkedReply(name,await turn.call(turn.grant,randomUUID(),name,args));
        tools.push({name,args,reply:result.text});
        if(result.isError){rejected++;return;}
        delivered.push(...resolve(JSON.parse(result.text).items));
      }
      for(const query of plan?.search??[]){requests++;await call("project_search",{query,limit:6});}
      for(const ref of plan?.read??[]){reads++;await call("project_read_source",{ref});}
    }
    await turn.revalidate();
    const {text:answer,...responseCost}=await model.generate("answer",system(canRead)+"\n"+answering,{...prompt,tools});
    const refs=Array.from(answer.matchAll(citationPattern(audit)),m=>m[1]);
    const wrongRef=refs.some(r=>!turn.refs.has(r));
    const cited=delivered.filter(p=>refs.includes(p.ref));
    return {method,initial,delivered,cited,answer,wrongRef,searches,planCost,responseCost,prepareMs,
      ...(audit?{contextSha:sha(JSON.stringify(prompt))}:{}),
      badPlan,rejected,requests,reads,bytes:bytes(context),usage:turn.usage};
  } finally {turn.end();catalog.revoke(visible);}
}
type Observation=Awaited<ReturnType<typeof assess>>;
function mark(item:Observation,q:Question,label:Labels,sources:Map<string,Source>,rep:number) {
  const grade=(items:Piece[])=>measure(q,label,sources,items);
  for(const search of item.searches)grade(search.raw);
  const first=item.searches[0];
  return {id:q.id,rep,group:q.group,primary:label.primary,...item,grade:{
    first:grade(first.raw.slice(0,5)),initial:grade(item.initial),sent:grade(item.delivered),cited:grade(item.cited),
  }};
}

async function main(){
  const e5=process.env.HC_E5_DIR,bge=process.env.HC_BGE_DIR;
  requireValid(flag&&e5&&(audit||bge)&&params.length===(smoke?1:2));
  const promptSha=audit?digest([candidate(false),candidate(true)]):controlSha;
  if(audit)requireValid(promptSha==="46f36b7afeeacb129334478d38e44ac5f0aa53ce3f2e94686f9f09b1c70d24ec");
  const {sources,queries,labels}=smoke?example():loadCorpus(flag,audit);
  if(!smoke){
    requireValid(destination&&path.isAbsolute(destination));
    mkdirSync(destination,{mode:0o700});
  }
  const temp=realpathSync(mkdtempSync(path.join(tmpdir(),"hc-blind-")));
  const opened:ProjectIndex[]=[];
  const enc=new EmbeddingQueue(path.resolve("out/main/encoder-worker.js"),e5);
  let cross:CrossEncoder|undefined,model:ReturnType<typeof language>|undefined;
  try{
    const sourcesById=new Map(sources.map(s=>[s.id,s]));
    const basic=await build(path.join(temp,"base"),sources,opened);
    const enhanced=await build(path.join(temp,"semantic"),sources,opened,enc);
    if(!audit)cross=await CrossEncoder.create(bge!);
    console.log("Both profiles indexed, sources",sources.length);
    model=language();
    const log=smoke?"":path.join(destination,"observations.jsonl");
    const entries=(rep:number)=>queries.filter(q=>rep===1||labels[q.id].primary).map(q=>({q,rep}));
    const all=entries(1).concat(entries(2),entries(3));
    const chosen=flag==="--smoke-mlx"?["rerankTools" as const]:audit?auditMethods:methods;
    let total=0;
    for(const {q,rep} of all){
      const prefix=(1000+parseInt(sha(JSON.stringify([q.id,rep])).slice(0,8),16)%999000)*1000;
      const pairs=new Map<string,string>();
      for(const method of chosen) {
        const bank=variant(method).startsWith("basic")||method==="lexical"?basic:enhanced;
        const result=await assess(bank,model,cross,method,q.question,prefix);
        if(audit){
          const key=variant(method);
          requireValid(result.contextSha&&(!pairs.has(key)||pairs.get(key)===result.contextSha));
          pairs.set(key,result.contextSha);
        }
        const row=mark(result,q,labels[q.id],sourcesById,rep);
        if(smoke){
          requireValid(result.answer.length>0&&row.grade.sent.complete);
          if(method.endsWith("Tools"))console.log("Smoke planner",result.badPlan,"attempted",result.requests+result.reads,"rejected",result.rejected);
        } else appendFileSync(log,JSON.stringify(row)+"\n",{mode:0o600});
        total++;
        if(total%50===0)console.log("Completed",total,"of",all.length*chosen.length,new Date().toISOString());
      }
    }
    const meta={total,methods:chosen,startedWith:audit?auditManifest:manifest,e5:projectModel.revision,promptSha,
      ...(audit?{controlSha}:{bge:rankerSha}),
      calls:await model.done()};
    if(!smoke)writeFileSync(path.join(destination,"metadata.json"),JSON.stringify({
      ...meta,observationsSha:sha(readFileSync(log)),
    },null,2)+"\n",{flag:"wx",mode:0o600});
    console.log(smoke?"Smoke completed":"Run completed",JSON.stringify(meta.calls));
  }finally{
    model?.close();
    for(const db of opened)db.close();
    enc.stop();
    await cross?.close();
    rmSync(temp,{recursive:true,force:true});
  }
}
main().catch((error:unknown)=>{
  // A stack header can include the sealed text or an absolute path, so print only test source locations.
  console.error("Evaluation failed",error instanceof Error?error.stack?.split("\n").filter(s=>/^\s+at .*\.ts:\d+/.test(s)).slice(0,4):"");
  process.exitCode=1;
});
