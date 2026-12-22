import fs from "node:fs";
import path from "node:path";
import {verifySnapshot,type ContextPlan,projectDir,inspectContext,importContext} from "./import-native-context";
const source="/srv/slot/data/heyclaude/sessions",target="/srv/slot/data/heyclaude-x/sessions";
process.umask(0o077);
try{
  const req=JSON.parse(fs.readFileSync(0,"utf8"));
  if(req.op==="preview"){
    const data=req.ids.map((id:string)=>inspectContext(projectDir(source,id),id));
    process.stdout.write(JSON.stringify(data));
  }else if(req.op==="create"){
    if(!Array.isArray(req.plans)||req.plans.length>12)throw Error();
    const results=[];
    for(const plan of req.plans){
      try{
        const {record,secret}=importContext(source,target,plan,req.workspace);
        results.push({sessionId:record.sessionId,secret});
      }catch{break;}
    }
    process.stdout.write(JSON.stringify(results));
  }else if(req.op==="verify"){
    const result=req.entries.map(({plan,destination}:{plan:ContextPlan;destination:string})=>{
      const {id,digest}=plan,from=projectDir(source,id),to=projectDir(target,destination);
      const old=inspectContext(from,id),current=inspectContext(to,id);
      const src=verifySnapshot(from,plan,old),dst=verifySnapshot(to,plan,current);
      return {original:old.digest===digest,same:current.digest===digest,preserved:dst.preserved,
        sourcePreserved:src.preserved,extraDialogue:src.dialogue,extraRows:src.added,files:old.files-plan.files,bytes:old.bytes-plan.bytes};
    });
    process.stdout.write(JSON.stringify(result));
  }else throw Error();
}catch(e){process.stderr.write("Native archive validation failed:"+(e instanceof Error&&/^archive-stage[0-9]+$/.test(e.message)?e.message:e instanceof SyntaxError?"json":"io"));process.exitCode=1;}
