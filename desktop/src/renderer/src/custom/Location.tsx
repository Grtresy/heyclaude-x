import {useRef,useState} from "react";
import {createPortal} from "react-dom";
import type {Project} from "../../../shared/projects";
import type {SessionAux,SessionView} from "../../../shared/types";
import {Icon} from "../Icon";
import {fileManager} from "../host-ui";

const api=window.heyclaude;

/** D4: the project-instruction problems worth a line above the composer, by `aux.instructionReason`. */
export const INSTRUCTION_REASON={
  disabled:"项目指令已停用",incomplete:"项目指令没读全",unauthorized:"项目指令未授权",unknownShell:"项目指令可能管不到部分命令",
} as const satisfies Record<NonNullable<SessionAux["instructionReason"]>,string>;
/** Older servers send only the status text (desktop/src/main/custom/instructions.ts). */
const LEGACY_REASON:Record<string,keyof typeof INSTRUCTION_REASON>={
  已停用:"disabled",内容不完整:"incomplete",项目未授权:"unauthorized",命令覆盖范围未知:"unknownShell",
};
/** Opens the project-instruction dialog (App.tsx InstructionPanel) from elsewhere, e.g. this location dialog. */
export const OPEN_INSTRUCTIONS="heyclaude:instructions";

/** The project-instruction problem the user should look at, or undefined when there is none. */
export function instructionAttention(aux?:SessionAux):string|undefined {
  if(!aux)return;
  const state=aux.instructionState;
  if(state&&state!=="attention")return;
  const reason=aux.instructionReason??(aux.instructionStatus?LEGACY_REASON[aux.instructionStatus]:undefined);
  if(reason)return INSTRUCTION_REASON[reason];
  return state==="attention"?"项目指令需要处理":undefined;
}

/** One phrase for the location and instruction dialogs: what the project instructions do now. */
export function instructionSummary(aux?:SessionAux):string {
  const attention=instructionAttention(aux);
  if(attention)return attention;
  switch(aux?.instructionState){
    case "ok":return "已生效";
    case "none":return "没有项目指令";
    case "pending":return "发消息后生效";
    case "unsupported":return "这台服务器不支持";
  }
  return aux?.instructionStatus??"还没读取";
}

export function Location({view,owner,name,projects,memory,again,move,fail}:{
  view:SessionView; owner:string; name:string; projects:Project[]; memory:string;
  again:()=>void; move:(folder?:string,project?:Project)=>Promise<void>; fail:(e:unknown)=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [moving,setMoving]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const meta=view.meta!;
  const dir=view.aux?.worktree?.path??meta.worktree?.path??meta.workspace;
  const project=projects.find(p=>p.id===meta.projectId);
  const chat=meta.surface==="chat";
  // The instruction dialog is mounted with a live conversation's composer (App.tsx).
  const instructions=view.live&&!!meta.localId&&view.aux?.instructionStatus!==undefined;
  async function run(action:()=>Promise<unknown>){
    if(busy)return;
    setBusy(true);
    setError("");
    try{await action();}
    catch(e){setError(String((e as Error).message));fail(e);}
    finally{setBusy(false);}
  }
  return <>
    <button aria-label="位置详情" onClick={()=>{
      setMoving(false);setError("");dialog.current?.showModal();
    }}><Icon name="down" size={15}/></button>
    {createPortal(<dialog className="location-dialog" ref={dialog}>
      <header><span className="location-title">
          {moving&&<button className="location-back" data-testid="location-back" onClick={()=>{setMoving(false);setError("");}}>
            <Icon name="right" size={14}/>返回</button>}
          <strong>{moving?"换个位置继续":"位置"}</strong></span>
        <button onClick={()=>dialog.current?.close()}>关闭</button></header>
      {!moving?<><p>{project?.name??(meta.projectId?"原项目不可用":chat?"未选文件夹":"文件夹")}</p>
        <div className="location-path">{dir}</div>
        <div className="location-actions">
          <button onClick={()=>void run(()=>api.revealSessionFolder(owner,meta.id))}>在{fileManager}中显示</button>
          <button onClick={()=>void run(async()=>{await api.copySession(meta.id,owner,"directory");dialog.current?.close();})}>复制路径</button>
        </div>
        {/* E5: the approval mode is shown once, in the composer, from the same data the composer uses. */}
        <dl>
          <dt>服务器</dt><dd>{name}</dd>
          <dt>项目记忆</dt><dd>{memory||"未关联项目"}</dd>
          <dt>项目指令</dt><dd>{instructionSummary(view.aux)}
            {instructions&&<button className="link location-inline" data-testid="location-instructions" onClick={()=>{
              dialog.current?.close();window.dispatchEvent(new CustomEvent(OPEN_INSTRUCTIONS));
            }}>查看</button>}</dd>
        </dl>
        <p>{chat?"文件只放在这个对话自己的目录里，命令仍可能访问别处。":"Claude 可以读写这个文件夹，命令还可能访问别处；读到的内容会发给模型。"}</p>
        {(!meta.projectId||project&&!project.unavailable&&project.enabled)&&
          <button onClick={()=>{dialog.current?.close();again();}}>{chat?"新对话（不选文件夹）":meta.projectId?"在此项目新建对话":"在此文件夹新建对话"}</button>}
        <button onClick={()=>setMoving(true)}>换个位置继续…</button>
      </>:<>
        <p>新对话会带上这段对话的引用（可移除），文件、终端、审批和待发消息都留在原处。</p>
        <fieldset disabled={busy}>
          <button onClick={()=>void run(()=>move())}>新对话（不选文件夹）</button>
          <button onClick={()=>void run(async()=>{const folder=await api.pickWorkspace();if(folder)await move(folder);})}>选择文件夹…</button>
          {projects.filter(p=>p.enabled&&!p.unavailable).map(p=>
            <button key={p.id} onClick={()=>void run(()=>move(p.root,p))}>{p.name}<small>{p.root}</small></button>)}
        </fieldset>
      </>}
      {error&&<p role="alert">{error}</p>}
    </dialog>,document.body)}
  </>;
}
