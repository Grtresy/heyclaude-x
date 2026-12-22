// Run from the repo root. No credentials or transcript bodies in console output, backups or manifests.
import fs from "node:fs";
import {maintenanceConfig} from "./maintenance-config";
import path from "node:path";
import os from "node:os";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {buildSync} from "esbuild";
import {connectionIdentity,memoryDestination} from "../desktop/src/main/session-connection";
import {SshTargets} from "../desktop/src/main/custom/ssh-targets";
import {sha} from "../desktop/src/main/custom/memory/paths";
import {readCheckpointed} from "../desktop/src/main/custom/memory/ledger";
import type {SavedSession,SshConnection,SessionMeta} from "../desktop/src/shared/types";
import type {ContextPlan} from "./import-native-context";

process.umask(0o077);
function check(v:unknown,msg:string):asserts v{if(!v)throw Error(msg)}
function read(file:string){
  const stat=fs.lstatSync(file);
  check(stat.isFile()&&stat.nlink===1&&stat.uid===process.getuid?.()&&fs.realpathSync.native(file)===file,"Unsafe file");
  return fs.readFileSync(file,"utf8");
}
function write(file:string,data:string){
  fs.writeFileSync(file,data,{mode:0o600,flag:"wx",flush:true});
  check(read(file)===data,"Local write failed");
}
const bundle=buildSync({entryPoints:["scripts/native-context-worker.ts"],platform:"node",target:"node22",bundle:true,minify:true,write:false,format:"cjs"}).outputFiles[0].text;
function run(request:unknown){
  const cmd="node -e '"+bundle.replaceAll("'","'\\''")+"'";
  const proc=spawnSync("ssh",["-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=15","heyclaude",cmd],
    {input:JSON.stringify(request),encoding:"utf8",timeout:150000,maxBuffer:1024*1024});
  if(proc.status!==0)console.error(proc.status,proc.error?.name,proc.stderr?.match(/Native archive validation failed[:0-9a-z-]*|Permission denied|Host key verification failed|command not found|SyntaxError|Cannot find module/g));
  check(proc.status===0,"SSH import operation failed");
  return JSON.parse(proc.stdout);
}
async function main(){
  const config=maintenanceConfig();
  const [op,sourceFolder,selection]=process.argv.slice(2);
  const folder=fs.realpathSync.native(sourceFolder);
  check(sourceFolder===folder||sourceFolder===config.repositoryLink&&folder===process.cwd(),"Unsupported link");
  check(["preview","apply","verify"].includes(op)&&folder&&path.isAbsolute(folder)&&fs.realpathSync.native(folder)===folder,"Use preview|apply|verify with a canonical project directory");
  const support=path.join(os.homedir(),"Library/Application Support"),old=path.join(support,"heyClaude"),app=path.join(support,"heyClaude X");
  const profile=(root:string):SshConnection=>{
    const settings=JSON.parse(read(path.join(root,"settings.json")));
    const rows=settings.connections.filter((c:SshConnection)=>c.kind==="ssh"&&c.host==="heyclaude"&&c.isolation==="preinstalled");
    check(rows.length===1&&/^[\w-]{1,80}$/.test(rows[0].id),"Ambiguous connection");
    return rows[0];
  };
  const original=profile(old),target=profile(app);
  check(target.preinstalledRoot==="/srv/slot/data/heyclaude-x"&&target.authMode==="claude-login"&&
    ["/srv/slot/data/cruntime","/srv/slot/data/heyclaude"].includes(original.preinstalledRoot??""),"Unexpected server location");
  const targets=new SshTargets(()=>[target],()=>{throw Error("Target changed")});
  await targets.refresh();
  const bound=targets.bind(target);
  const a=path.join(old,"servers",original.id,"sessions"),b=path.join(app,"servers",target.id,"sessions");
  check(fs.realpathSync.native(b)===b,"Target not canonical");
  const catalog=JSON.parse(readCheckpointed(path.join(app,"project-memory"),"catalog",8*1024*1024));
  const projects=catalog.projects.filter((p:{root:string;enabled:boolean})=>p.root===folder&&p.enabled);
  const standalone=folder===config.standaloneFolder&&!projects.length;
  check(standalone||projects.length===1,"Select one registered project");
  const project=projects[0]??{id:undefined},identity=sha(memoryDestination(bound));
  const anchors=Object.values(JSON.parse(read(path.join(b,"index.json"))).sessions) as {meta:SessionMeta;serverIdentity:string}[];
  check(anchors.some(x=>x.meta.projectId&&x.meta.connectionId===target.id&&x.meta.memoryIdentity===identity&&
    x.meta.sshTarget===bound.sshTarget&&x.serverIdentity===connectionIdentity(bound)),"An X project conversation on the verified target is required");
  const rows=Object.entries(JSON.parse(read(path.join(a,"index.json"))).sessions) as [string,{meta:SessionMeta;serverIdentity:string}][];
  const candidates=rows.filter(([,r])=>r.meta.workspace===sourceFolder).map(([id,r])=>{
    check(/^[a-f0-9-]{36}$/.test(id)&&id===r.meta.id&&r.serverIdentity===connectionIdentity(original),"Unmatched source");
    const file=path.join(a,id+".json");
    const {meta,items,todos,changes,tasks,connectionId}:SavedSession=JSON.parse(read(file));
    check(meta.id===id&&meta.workspace===sourceFolder&&meta.connectionId===original.id&&(!connectionId||connectionId===original.id)&&
      !meta.startedBy&&!meta.taskId&&!meta.worktree&&!meta.memoryOff&&Array.isArray(items)&&items.length,"Ineligible source");
    const payload={items,todos,changes,tasks};
    const digest=sha(JSON.stringify(payload));
    return {id,meta,payload,digest,file};
  });
  check(candidates.length,"No matching records");
  const registry=path.join(path.dirname(b),"context-imports",project.id??"unassigned-code");
  const entry=(id:string)=>path.join(registry,id+".json");
  if(op==="verify"){
    const entries=[];let messages=0;
    for(const c of candidates){
      if(!fs.existsSync(entry(c.id)))continue;
      const m=JSON.parse(read(entry(c.id)));
      const data=JSON.parse(read(path.join(b,m.destination+".json")));
      check(data.meta.projectId===project.id&&data.meta.workspace===folder&&data.meta.id===m.destination&&
        JSON.stringify(data.items.slice(0,c.payload.items.length))===JSON.stringify(c.payload.items),"Local record mismatch");
      entries.push(m);
      messages+=c.payload.items.length;
    }
    const v:{original:boolean;same:boolean;preserved:boolean;sourcePreserved:boolean;extraDialogue:number;extraRows:number;files:number;bytes:number}[]=run({op:"verify",entries});
    console.log({localHistoryVerified:entries.length,messages,identicalNative:v.filter(x=>x.same).length,
      originalBytesPreserved:v.filter(x=>x.preserved).length,unchangedOriginals:v.filter(x=>x.original).length});
    for(const row of v)if(!row.original||!row.preserved)console.log("drift",row);
    check(v.length===candidates.length&&v.every(x=>x.preserved&&x.sourcePreserved&&!x.extraDialogue),"Not all histories verified");
    return;
  }
  const plans:ContextPlan[]=run({op:"preview",ids:candidates.map(c=>c.id)});
  const changed:{destination:string;plan:ContextPlan}[]=[];
  const rowsToMove=candidates.map((c,i)=>{
    const plan=plans[i];check(plan.id===c.id,"Unexpected archive");
    const imported=fs.existsSync(entry(c.id));
    if(imported){
      const m=JSON.parse(read(entry(c.id)));
      if(m.plan.digest!==plan.digest)changed.push({destination:m.destination,plan:m.plan});
      check(m.digest===c.digest&&m.plan.id===c.id&&fs.existsSync(path.join(b,m.destination+".json")),"Prior import changed");
    }
    return {...c,plan,imported,selection:sha(JSON.stringify([c.id,c.digest,plan.digest,project.id,identity])).slice(0,16)};
  });
  if(changed.length){
    const result:{preserved:boolean;sourcePreserved:boolean;extraDialogue:number}[]=run({op:"verify",entries:changed});
    check(result.length===changed.length&&result.every(x=>x.preserved&&x.sourcePreserved&&!x.extraDialogue),"Changed prior conversation");
  }
  const pending=rowsToMove.filter(r=>!r.imported);
  const batch=sha(JSON.stringify(pending.map(r=>r.selection))).slice(0,24);
  console.log({total:candidates.length,pending:pending.length,files:plans.reduce((n,p)=>n+p.files,0),bytes:plans.reduce((n,p)=>n+p.bytes,0),batch});
  if(op==="preview"){
    for(const r of pending)console.log(r.selection,r.payload.items.length,r.plan.files,r.plan.bytes);
    return;
  }
  const chosen=pending.filter(r=>r.selection===selection||batch===selection);
  check(chosen.length,"Selection is empty or changed");
  fs.mkdirSync(registry,{recursive:true,mode:0o700});
  check(fs.realpathSync.native(registry)===registry,"Invalid registry");
  chosen.sort((x,y)=>Number(!!x.meta.forkedFrom)-Number(!!y.meta.forkedFrom));
  for(let i=0;i<chosen.length;i+=10){
    const group=chosen.slice(i,i+10);
    const workspace={root:folder,platform:process.platform,shell:process.env.SHELL||"/bin/zsh",home:os.homedir()};
    for(const r of group){
    await targets.refresh();targets.verify(bound);
    const current=JSON.parse(read(r.file));
    check(sha(JSON.stringify({items:current.items,todos:current.todos,changes:current.changes,tasks:current.tasks}))===r.digest&&
      current.meta.workspace===sourceFolder&&current.meta.id===r.id,"Changed since preview");
    if(r.meta.forkedFrom){
      const parent=r.meta.forkedFrom.id;
      check(/^[a-f0-9-]{36}$/.test(parent)&&(fs.existsSync(entry(parent))||group.some(item=>item.id===parent&&!item.meta.forkedFrom)),"Missing fork parent");
    }
    }
    const results=run({op:"create",plans:group.map(r=>r.plan),workspace});
    for(const [j,r] of group.entries()){
    const fresh=results[j];
    check(fresh,"Server import stopped before completion");
    check(/^[a-f0-9-]{36}$/.test(fresh.sessionId)&&fresh.sessionId!==r.id&&typeof fresh.secret==="string"&&fresh.secret.length===43,"New session unavailable");
    const id=fresh.sessionId;
    const meta:SessionMeta={id,title:r.meta.title,workspace:folder,model:r.meta.model,modelChoice:r.meta.modelChoice,
      createdAt:r.meta.createdAt,updatedAt:r.meta.updatedAt,restoredAt:Date.now(),connectionId:target.id,connectionName:target.name,
      sshTarget:bound.sshTarget,surface:"code",conversationKey:randomUUID(),projectId:project.id,memoryIdentity:identity,
      ...(r.meta.archivedAt?{archivedAt:r.meta.archivedAt}:{}),
      ...(r.meta.forkedFrom?{forkedFrom:{id:JSON.parse(read(entry(r.meta.forkedFrom.id))).destination,title:r.meta.forkedFrom.title},memoryOff:true}:{}),
      ...(standalone?{memoryOff:true}:{}),
      titleByUser:true,modeChoice:{mode:"ask",afterPlan:"ask"}};
    const saved:SavedSession={meta,...r.payload,connectionId:target.id,resume:{sessionId:id,secret:fresh.secret,serverUrl:connectionIdentity(bound)}};
    const record=JSON.stringify(saved);
    const staged=path.join(registry,id+".pending");
    write(staged,record);
    const out=path.join(b,id+".json");
    fs.linkSync(staged,out);fs.unlinkSync(staged);
    check(read(out)===record,"Publication failed");
    write(entry(r.id),JSON.stringify({destination:id,digest:r.digest,plan:r.plan,at:Date.now()}));
    console.log("Published",r.selection,r.payload.items.length);
    }
  }
}
main().catch(e=>{console.error("Import stopped",e instanceof Error&&/^[a-zA-Z ]+$/.test(e.message)?e.message:"check preconditions");process.exitCode=1});
