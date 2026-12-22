import {useState} from "react";
import type {Project} from "../../../shared/projects";
import {briefLabels,type MemorySettings,type OverviewPreview} from "../../../shared/knowledge";
import {useProjectRead} from "./useProjectRead";
import {Icon} from "../Icon";

const api=window.heyclaude;
type Props={
  project:Project;owner?:string;connection?:string;tick:number;busy:boolean;editing:boolean;
  /** 打开「记一条」；有未保存的决定草稿时改为回到草稿。 */
  add:()=>void;manage:(record?:string)=>void;
  /** 概览开关在「记忆设置」里。 */
  settings:()=>void;
};
type Row=OverviewPreview["rows"][number];
function origin(row:Row) {
  if(row.conflict&&row.section==="stage")return (row.kind==="file"?"原文记录":"已确认")+" · 阶段说法不一";
  if(row.conflict)return "有冲突";
  if(row.kind==="file")return "原文记录";
  if(row.kind==="external")return "外部资料指引";
  return row.status==="confirmed"?"已确认":"提议";
}

export function ProjectOverview({project:p,owner,connection,tick,busy,editing,add,manage,settings:openSettings}:Props) {
  const [settings,setSettings]=useState<MemorySettings>();
  const [snapshot,show]=useState<OverviewPreview>();
  const [failure,fail]=useState("");
  const shared=p.access!=="local";
  const active=p.enabled&&!p.unavailable;
  useProjectRead([p.id,owner,active,p.access,p.accessFolder],tick,90,async current=>{
    try {
      const s=await api.memorySettings(p.id);
      if(!current())return;
      setSettings(s);
      if(shared&&!owner)throw new Error("连接已改变");
      const value=s.enabled&&s.projectOverview&&active?await api.projectOverview(p.id,shared?owner:undefined):undefined;
      if(current()){fail("");show(value);}
    } catch {
      if(current()){show(undefined);fail("暂时无法核对概览，请稍后重试。");}
    }
  });
  const enabled=settings?.enabled&&settings.projectOverview;
  const state=!settings?"正在读取概览设置…":!settings.enabled?"全局记忆已关闭，新对话不会参考概览":
    !settings.projectOverview?"新对话不会自动参考概览":shared?"新对话会自动参考这份概览":"已开启概览，但还没允许发给「"+(connection||"当前服务器")+"」";
  return <section className="project-brief" aria-label="项目概览" data-testid="brief-panel">
    <header className="brief-head">
      <span className={"brief-state"+(enabled&&shared?" on":"")} role="status">{state}</span>
      {settings&&<button className="link" data-testid="brief-settings" onClick={openSettings}>在记忆设置中更改</button>}
      <button className="secondary" disabled={!active||busy||!settings?.enabled} data-testid="brief-add"
        onClick={editing?()=>manage():add}>{editing?"继续编辑":<><Icon name="plus" size={14}/>补充进展</>}</button>
    </header>
    {failure?<p className="brief-alert" role="alert">{failure}</p>:
      !active?<p>项目原目录不可用。</p>:enabled&&(!snapshot?<p role="status">正在核对记录…</p>:<>
        {snapshot.partial&&<p className="brief-alert">仅列出部分记录。未收录的事项仍需核实。</p>}
        {snapshot.rows.length===0?<div className="brief-guide" data-testid="brief-empty">
          <h3>还没有项目进展</h3>
          <p>点「补充进展」，用一句话告诉项目目标、做到哪了或下一步。</p>
        </div>:<dl>
          {snapshot.rows.map((row,i)=><div key={i} className="brief-row" data-testid="brief-row">
            <dt>{briefLabels[row.section]}</dt>
            <dd><p>{row.statement}</p>
              <div className="brief-origin">
                <span className={row.conflict?"brief-alert":row.status}>{origin(row)}{row.asOf&&" · "+row.asOf}</span>
                {row.name&&<span>{row.name}{row.locator&&" · "+row.locator}</span>}
                {row.record&&<button className="link" disabled={editing} data-testid="brief-record" onClick={()=>manage(row.record)}>查看记录</button>}
              </div>
            </dd>
          </div>)}
        </dl>}
      </>)}
    {settings?.enabled&&!settings.projectOverview&&<div className="brief-guide">
      <p>概览汇总项目目标、进展、下一步和已确认的决定。开启后，新对话发送第一条消息时会带上一份简短概览。</p>
    </div>}
  </section>;
}
