import { disabledPolicy, type EnableMemory, type HistoryPreview, type MemoryAction, type MemoryLookup, type MemoryPolicy, type MemoryView } from "../../../../shared/memory-v2";
import type { MemorySettings } from "../../../../shared/knowledge";
import type { SessionMeta } from "../../../../shared/types";
import type { Authorization } from "../catalog";
import { type Access, partition, spaceKey, validPolicy } from "./contracts";
import { HistoryImports } from "./imports";
import { PersonalPreferences, preferenceText } from "./preferences";
import type { MemoryRuntime } from "./runtime";
import { obsolete } from "./sqlite";
import { pageRows } from "./view";
import { safeMemoryText } from "./conversations";

import type { Knowledge } from "../knowledge";
import { sha } from "../paths";
export type DeskHost={
  knowledge?:()=>Knowledge;
  verify:(owner:string)=>Promise<void>;
  destination:(owner:string)=>string;
  settings:(project:string)=>MemorySettings;
  sessions:(owner:string)=>SessionMeta[];
  confirm:(title:string,detail:string,button:string)=>Promise<boolean>;
  invalidate:(project?:string)=>void;
};
const unavailable=()=>new Error("请先为当前项目和连接核准长期记忆，或刷新后重试。");
const validId=(id:unknown):id is string=>typeof id==="string"&&/^[a-f0-9-]{32,64}$/.test(id);
const state=(value:boolean)=>value?"开":"关";
function detail(policy:MemoryPolicy,auth:Pick<Authorization,"conversationOnly"|"persistent"|"folder">) {
  return [
    "新对话 读取 "+state(policy.read)+" · 新资料贡献 "+state(policy.contribute)+" · 个人偏好共享 "+state(policy.share),
    "后台模型处理 "+state(policy.background)+(policy.paused?"（暂停）":""),
    policy.contribute?(auth.conversationOnly?"只登记新对话和受限执行回执。旧对话须另行选取，不扫描项目文件。":auth.persistent?"只登记新对话和受限回执。项目文件按需读取，旧对话另行选取。":auth.folder?"本机登记范围内文件变化。":"本机登记当前项目的文件、今后完成的桌面对话和受限执行回执。旧对话须另行选取。"):"",
    policy.background?"独立单轮模型 "+policy.model+"，每日最多 "+policy.dailyCalls+" 次（UTC 日），每次最多 4096 输出 tokens。会发送获准材料，可能计费。":"",
    policy.read?"项目概览打开时，新对话 会主动带入近期工作、概览和主题。":"",
    policy.share?"仅在个人偏好启用且允许读取的项目使用经你确认的独立全局偏好，可能涉及不同服务器。":"",
    auth.persistent?"长期授权重启后恢复，不恢复跨项目偏好共享。选择仅本机可撤销。":
    "按当前资料授权的较短期限生效，最迟 24 小时或退出应用时失效。撤回无法收回已送达的资料。",
  ].filter(Boolean).join("\n");
}
type Context={owner:string;project:string;label:string;destination:string;settings:MemorySettings;auth?:Authorization;a?:Access};
const allowed:Record<MemoryAction["op"],string[]>={settings:["value"],adoptDeclaration:["id"],dismissDeclaration:["id"],pause:[],resume:[],run:[],stop:[],remember:["text"],correct:["id","text"],forget:["id"],
  accept:["id"],undoBatch:["id"],removePreference:["id"],restore:["id","version"],promote:["id","text"],import:["ticket","sessions"]};

/** Only an interactive desktop IPC can reach this boundary. A model response cannot authorize a mutation. */
export class MemoryDesk {
  async remember(owner:string,project:string,text:string){
    await this.host.verify(owner);
    if(!this.host.knowledge||!this.host.settings(project).enabled||!safeMemoryText(text,500))throw obsolete();
    const book=this.host.knowledge();
    book.applyLocal(project,book.revision,[{op:"add",data:{statement:text,status:"confirmed"}}]);
  }
  get hasDecisions(){return !!this.host.knowledge;}
  readonly imports:HistoryImports;
  readonly preferences:PersonalPreferences;
  constructor(readonly runtime:MemoryRuntime,private host:DeskHost){
    this.imports=new HistoryImports(runtime.sources,host.sessions);
    this.preferences=new PersonalPreferences(runtime.sources);
  }
  private async context(owner:string,project:string):Promise<Context>{
    if(!owner||!project||typeof owner!=="string"||typeof project!=="string")throw unavailable();
    await this.host.verify(owner);
    const catalog=this.runtime.sources.readers.files.catalog;
    const label=catalog.get(project,true).name,settings=this.host.settings(project);
    const auth=catalog.access(project,owner),destination=this.host.destination(owner);
    const a=auth&&settings.enabled?this.runtime.access(auth):undefined;
    return {owner,project,label,settings,auth,destination,a};
  }
  private async verify(context:Context) {
    const {owner,project,auth,destination,settings}=context;
    await this.host.verify(owner);
    if(!auth||!this.runtime.current(auth)||destination!==this.host.destination(owner)||
      this.host.settings(project).revision!==settings.revision)throw obsolete();
  }
  private async confirm(context:Context,title:string,body:string,button:string) {
    const {auth,label,destination}=context;
    if(!auth)throw unavailable();
    const scope=auth.folder?"仅子目录 "+auth.folder.rel:"整个项目";
    if(!await this.host.confirm(title,["项目「"+label+"」 · "+scope,destination,"",body].join("\n"),button))
      throw new Error("已取消，本次没有修改记忆。");
    await this.verify(context);
  }
  async enable(owner:string,project:string,input:EnableMemory,current:()=>boolean){
    if(!input||typeof input.persistent!=="boolean"||!["full","excerpts"].includes(input.level)||
      !validPolicy(input.policy)||input.persistent&&(input.level!=="full"||input.policy.share)||
      input.policy.background&&(!input.policy.contribute||input.level!=="full"))throw Error("invalid");
    const {level,persistent,policy}=structuredClone(input);
    if(!this.host.settings(project).enabled)throw Error("memory_off");
    const catalog=this.runtime.sources.readers.files.catalog;
    const p=catalog.get(project),before=catalog.access(project,owner),destination=this.host.destination(owner);
    const revision=this.host.settings(project).revision;
    const check=()=>{
      if(!current()||this.host.destination(owner)!==destination||catalog.get(project).epoch!==p.epoch||
        catalog.access(project,owner)?.id!==before?.id||this.host.settings(project).revision!==revision||
        !this.host.settings(project).enabled)throw Error("stale");
    };
    await this.host.verify(owner);
    check();
    const expected=before?this.runtime.queue.settings(spaceKey(partition(before))).revision:0;
    const body=[destination,"项目「"+p.name+"」的相关记忆摘录和共享决定会发送给服务器和模型提供方。文件工具仍按会话权限运行。",
      level==="full"?"允许按需查阅记忆、概览和决定。":"不允许按需查阅。",
      detail(policy,{persistent,conversationOnly:true}),
      !policy.background?"模型 "+(policy.model||"未设置")+"，每日上限 "+policy.dailyCalls+" 次。使用模型可能产生费用。":"",
      persistent?"已发送内容无法收回。":""].filter(Boolean).join("\n");
    if(!await this.host.confirm("允许此连接使用项目记忆？",body,"允许"))throw Error("cancelled");
    await this.host.verify(owner);
    check();
    catalog.enable(project,owner,level,persistent,auth=>{
      const saved=this.runtime.queue.settings(spaceKey(partition(auth)));
      if(before&&!before.folder&&saved.revision!==expected)throw Error("stale");
      const a=this.runtime.bind(auth,policy,saved.revision,true);
      return sha(JSON.stringify(a.policy));
    });
    this.host.invalidate(project);
    return this.view(owner,project);
  }
  async view(owner:string,project:string,filter:MemoryLookup={}):Promise<MemoryView>{
    if(!filter||typeof filter!=="object"||Object.keys(filter).some(k=>k!=="query"&&k!=="focus")||
      filter.focus!==undefined&&!validId(filter.focus)||filter.query!==undefined&&!safeMemoryText(filter.query,360))throw unavailable();
    const ctx=await this.context(owner,project),{auth,a,settings,destination}=ctx;
    const result:MemoryView={
      revision:0,policy:{...disabledPolicy},active:!!a,authorized:!!auth,destination,rows:[],preferences:[],versions:[],batches:[],
      master:settings.enabled,preferencesEnabled:settings.projectPreferences,overviewEnabled:!!settings.projectOverview,
      status:{calls:0,retries:0,input:0,output:0,corrections:0,pending:0,running:0,failed:0},
    };
    if(!auth||!settings.enabled)return result;
    const k=spaceKey(partition(auth)),{queue}=this.runtime;
    Object.assign(result,queue.settings(k),{folder:auth.folder?.rel,level:auth.level,persistent:auth.persistent,expires:auth.expires});
    if(!a)return result;
    Object.assign(result,await pageRows(this.runtime.controls,a,result.revision,filter,()=>this.verify(ctx)));
    queue.require(a,"manage",result.revision);
    if(this.host.knowledge&&!auth.folder)result.pendingDeclarations=this.pending(a).map(({id,text,at})=>({id,text,at}));
    if(a.policy.share&&!auth.folder)result.preferences=this.preferences.list(a);
    if(!auth.folder)result.batches=this.imports.batches(a);
    result.status=queue.status(k);
    result.status.reason??=this.runtime.reason(a);
    return result;
  }
  // Read the original declaration, never a summary derived from it. Review
  // receipts live in the same commit as the decision, so forgetting stays final.
  private pending(a:Access){
    const book=this.host.knowledge!(),{db,graph}=this.runtime,k=a.key;
    const ids=db.all<{id:string}>(`SELECT e.id FROM events e JOIN evidence b ON e.k=b.k AND e.id=b.event
      JOIN sources s ON s.k=b.k AND s.id=b.source WHERE e.k=? AND e.retired=0 AND e.review=0
      AND e.replacement IS NULL AND e.state='requirement' AND json_extract(s.data,'$.role')='declaration'
      ORDER BY e.at DESC`,k).map(r=>r.id);
    const denied=graph.exclusions(partition(a.auth));
    return graph.events(k,ids).flatMap(e=>{
      if(e.archived||e.replaced||e.sources.length!==1)return [];
      const [ref]=graph.sources(k,e.sources);
      const tag=sha(JSON.stringify(["declaration",k,e.id]));
      if(!ref||ref.origin.kind!=="declaration"||ref.origin.statement!==e.text||ref.digest!==sha(e.text)||
        denied.has(ref)||denied.corrected(ref)||book.suppressed(a.auth.projectId,tag))return [];
      return [{id:e.id,text:e.text,at:e.at,tag}];
    });
  }
  async originals(owner:string,project:string,id:string,version?:number) {
    if(!validId(id)||version!==undefined&&(!Number.isSafeInteger(version)||version<1))throw obsolete();
    const ctx=await this.context(owner,project);
    if(!ctx.a)throw unavailable();
    const result=await this.runtime.controls.originals(ctx.a,id,version,()=>this.verify(ctx));
    return result.map(row=>({...row,expires:ctx.a!.auth.expires}));
  }
  async preview(owner:string,project:string):Promise<HistoryPreview>{
    const ctx=await this.context(owner,project);
    if(!ctx.a)throw unavailable();
    const result=await this.imports.preview(ctx.a);
    await this.verify(ctx);this.runtime.queue.require(ctx.a,"contribute");
    return result;
  }
  private async edit(ctx:Context,expected:number,action:MemoryAction){
    const {a,auth,owner,project}=ctx,{queue,controls}=this.runtime;
    if(!auth||!ctx.settings.enabled||!Number.isSafeInteger(expected)||expected<0||!action||
      typeof action.op!=="string"||!Object.hasOwn(allowed,action.op)||
      Object.keys(action).some(k=>k!=="op"&&!allowed[action.op].includes(k)))throw unavailable();
    if(queue.settings(spaceKey(partition(auth))).revision!==expected)throw obsolete();
    if(allowed[action.op].includes("id")&&!(action.op==="promote"&&action.id===undefined)&&
      (!("id" in action)||!validId(action.id)))throw obsolete();
    if(action.op==="adoptDeclaration"||action.op==="dismissDeclaration"){
      if(!a||auth.folder||!this.host.knowledge)throw obsolete();
      queue.require(a,"manage",expected);
      const row=this.pending(a).find(r=>r.id===action.id),book=this.host.knowledge();
      if(!row)throw obsolete();
      const adopt=action.op==="adoptDeclaration",revision=book.revision;
      if(adopt)await this.confirm(ctx,"采纳为项目决定？",row.text+"\n此后其他获准连接也能使用这条决定。","采纳");
      queue.require(a,"manage",expected);
      book.applyLocal(project,revision,adopt?[{op:"add",data:{statement:row.text,status:"confirmed"}}]:[],row.tag);
      return;
    }
    if(action.op==="settings"){
      const value=action.value;
      if(!validPolicy(value)||value.background&&(!value.contribute||auth.level!=="full")||(auth.folder||auth.persistent)&&value.share)
        throw new Error("请核对授权范围、后台处理、完整模型名和每日额度。");
      await this.confirm(ctx,"确认本项目的长期记忆设置？",detail(value,auth),"确认设置");
      this.runtime.bind(auth,value,expected);
      return;
    }
    if(!a)throw unavailable();
    queue.require(a,"manage",expected);
    const confirm=async(title:string,body:string,button:string)=>{
      await this.confirm(ctx,title,body,button);
      queue.require(a,"manage",expected);
    };
    const target=async(id:string)=>{
      const {rows}=await pageRows(controls,a,expected,{focus:id});
      const found=rows.find(row=>row.id===id);
      if(!found)throw obsolete();
      return found.title+"\n"+found.text;
    };
    switch(action.op){
      case "pause":case "resume":case "stop":{
        if(!a.policy.background)throw new Error("后台模型处理已关闭，请先在设置中启用。");
        if(action.op==="resume")await confirm("恢复本项目后台处理？",detail({...a.policy,paused:false},auth),"恢复");
        this.runtime.bind(auth,{...a.policy,paused:action.op==="pause",background:action.op!=="stop"},expected);
        return;
      }
      case "run":
        this.runtime.request(a,expected);
        return;
      case "remember":case "correct":{
        if(!safeMemoryText(action.text,360)||auth.folder||!a.policy.contribute)
          throw new Error("需要完整项目范围与贡献许可。请使用 360 字以内、不含凭据的独立表述。");
        const replace=action.op==="correct"?action.id:undefined;
        const old=replace?await target(replace):"";
        await confirm(replace?"更正当前项目记忆？":"记住当前项目的要求？",
          [old?"旧记录和依赖同一来源的其他记忆将停止自动使用。请把仍要沿用的内容写进更正。原始会话和文件保留。\n"+old:"",action.text,
            "保存为本机用户声明。只在本项目、当前连接与授权目的端使用。"].filter(Boolean).join("\n\n"),replace?"确认更正":"记住");
        this.runtime.interrupt(project,owner);
        controls.declare(a,expected,action.text,replace);
        break;
      }
      case "forget":
        await confirm("忘记此项及依赖它的记忆？",await target(action.id)+
          "\n\n将移除相关原话或段落派生的记录、旧版本、关联的偏好和待处理作业。保留原始会话和文件，无法撤回已经发送的内容。","忘记");
        this.runtime.interrupt(project,owner);
        controls.forget(a,expected,action.id);break;
      case "accept":
        await confirm("将此项用于本项目？",await target(action.id)+"\n\n这不会授予执行或对外共享权限。","确认采用");
        await controls.accept(a,expected,action.id);break;
      case "restore":{
        if(!Number.isSafeInteger(action.version)||action.version<=0)throw obsolete();
        const view=await pageRows(controls,a,expected,{focus:action.id});
        const row=view.versions.find(v=>v.id===action.id&&v.version===action.version);
        if(!row)throw obsolete();
        const warning=view.rows.some(v=>v.id===action.id&&v.pendingRevision)?"相关待复核修订将失效。":"";
        await confirm("恢复这个版本？",row.title+"\n"+row.text+"\n\n将保留当前版以便追查。"+warning,"恢复");
        await controls.restore(a,expected,action.id,action.version);break;
      }
      case "promote":{
        if(auth.folder||!a.policy.share||!ctx.settings.projectPreferences)throw unavailable();
        const body=preferenceText(action.text,ctx.label);
        await confirm("作为全局个人偏好使用？",body+
          "\n\n仅共享上方表述。所有允许使用个人偏好的项目和连接均可能收到它，包括其他服务器。不要包含项目细节或私密材料。","确认全局使用");
        await this.preferences.promote(a,expected,body,action.id);break;
      }
      case "removePreference":{
        const item=this.preferences.list(a).find(p=>p.id===action.id);
        if(!item)throw obsolete();
        await confirm("从全部项目移除这条个人偏好？",item.text,"移除");
        this.preferences.remove(a,expected,action.id);break;
      }
      case "import":
        await this.imports.commit(a,expected,action.ticket,action.sessions,async summary=>{
          await confirm("登记所选历史会话？",summary,"登记所选会话");return true;
        });
        break;
      case "undoBatch":
        await confirm("撤回这一批历史派生的记忆？","删除本批的增量与关联的派生内容，保留原始会话和独立的新资料。","撤回批次");
        this.runtime.interrupt(project,owner);
        this.imports.undo(a,expected,action.id);break;
    }
  }
  async commit(owner:string,project:string,expected:number,action:MemoryAction){
    const ctx=await this.context(owner,project);
    if(action?.op==="remember"&&this.host.knowledge){
      if(!ctx.settings.enabled||!safeMemoryText(action.text,500)||Object.keys(action).some(k=>k!=="op"&&k!=="text")||
        ctx.auth?.folder||(ctx.auth?this.runtime.queue.settings(spaceKey(partition(ctx.auth))).revision:0)!==expected)throw obsolete();
      const book=this.host.knowledge();
      book.applyLocal(project,ctx.settings.revision,[{op:"add",data:{statement:action.text,status:"confirmed"}}]);
      return;
    }
    await this.edit(ctx,expected,action);
    if(action.op!=="run"){
      const global=["promote","removePreference","forget","correct","undoBatch"].includes(action.op);
      this.host.invalidate(global?undefined:project);
    }
    this.runtime.wake();
  }
  async change(owner:string,project:string,expected:number,action:MemoryAction){
    await this.commit(owner,project,expected,action);
    return this.view(owner,project);
  }
}
