import {useState} from "react";
import type {Project,Citation} from "../../../shared/projects";
import {briefLabels,type MemorySettings,type OverviewPreview} from "../../../shared/knowledge";
import {useProjectRead} from "./useProjectRead";
import {Icon} from "../Icon";

const api=window.heyclaude;
type Props={
  project:Project;owner?:string;connection?:string;tick:number;busy:boolean;editing:boolean;
  open:(citation:Citation)=>void;manage:(record?:string)=>void;add:()=>void;
  act:(fn:()=>Promise<unknown>)=>Promise<void>;
};
type Row=OverviewPreview["rows"][number];
function origin(row:Row) {
  if(row.conflict&&row.section==="stage")return (row.kind==="file"?"原文记录":"已确认")+" · 阶段说法不一";
  if(row.conflict)return "有冲突";
  if(row.kind==="file")return "原文记录";
  if(row.kind==="external")return "外部指引";
  return row.status==="confirmed"?"已确认":"提议";
}

export function ProjectOverview({project:p,owner,connection,tick,busy,editing,open,manage,add,act}:Props) {
  const [settings,setSettings]=useState<MemorySettings>();
  const [snapshot,show]=useState<OverviewPreview>();
  const [failure,fail]=useState("");
  const [revision,refresh]=useState(0);
  const shared=p.access!=="local";
  const active=p.enabled&&!p.unavailable;
  useProjectRead([p.id,owner,active,p.access,p.accessFolder,revision],tick,90,async current=>{
    try {
      const s=await api.memorySettings(p.id);
      if(!current())return;
      setSettings(s);
      if(shared&&!owner)throw new Error("连接已改变");
      const value=s.enabled&&s.projectOverview&&active?await api.projectOverview(p.id,shared?owner:undefined):undefined;
      if(current()){fail("");show(value);}
    } catch {
      if(current()){show(undefined);fail("暂时无法核对范围或原文。请刷新索引后重试。");}
    }
  });
  const toggle=(on:boolean)=>{
    if(!settings)return;
    const {revision,projectPreferences,projectOverview,...opts}=settings;
    setSettings({...settings,projectOverview:on});
    show(undefined);
    void act(async()=>{
      try {await api.saveMemorySettings(revision,opts,p.id,projectPreferences,on);}
      finally {refresh(n=>n+1);}
    });
  };
  const enabled=settings?.enabled&&settings.projectOverview;
  const scope=shared?"按「"+connection+"」的权限预览"+(p.accessFolder?" · "+p.accessFolder:""):"仅在本机预览，尚未授权发送";
  return <section className="project-brief" aria-label="项目概览" data-testid="brief-panel">
    <header>
      {settings?<label><input type="checkbox" data-testid="brief-enabled" checked={!!settings.projectOverview}
        disabled={busy} onChange={e=>toggle(e.target.checked)}/> 新 Chat 自动参考项目概览</label>:<span role="status">正在读取概览设置…</span>}
      <button className="secondary" disabled={!active||busy||!settings?.enabled} data-testid="brief-add"
        onClick={editing?()=>manage():add}>{editing?"继续编辑":"＋ 补充进展"}</button>
    </header>
    {settings&&<p>{scope}。{enabled?"发送第一条消息时，支持此功能的服务会收到一份简短概览。文件中的说法仍需核对。":
      settings?.enabled?"关闭后保留按问题检索，停止自动概览和概览补查。":"全局记忆已关闭，请前往「设置 → 记忆」开启。"}</p>}
    {failure?<p className="brief-alert" role="alert">{failure}</p>:
      !active?<p>项目已暂停或原目录不可用。</p>:enabled&&(!snapshot?<p role="status">正在核对记录与资料…</p>:<>
        {snapshot.partial&&<p className="brief-alert">仅列出部分资料。未收录的事项仍需核实。</p>}
        {snapshot.rows.length===0?<div className="brief-guide" data-testid="brief-empty">
          <h3>还没有可引用的进展</h3>
          <p>在项目文件里用「项目目标」「已完成」「下一步」作小标题，或在这里补充一条记录。没有依据的内容会留空。</p>
        </div>:<dl>
          {snapshot.rows.map((row,i)=><div key={i} className="brief-row" data-testid="brief-row">
            <dt>{briefLabels[row.section]}</dt>
            <dd><p>{row.statement}</p>
              <div className="brief-origin">
                <span className={row.conflict?"brief-alert":row.status}>{origin(row)}{row.asOf&&" · "+row.asOf}</span>
                {row.citation&&<button className="link" title="查看原文" data-testid="brief-source" onClick={()=>open(row.citation!)}>
                  <Icon name="folder" size={13}/> {row.name} · {row.locator}</button>}
                {row.record&&<button className="link" disabled={editing} data-testid="brief-record" onClick={()=>manage(row.record)}>查看记录</button>}
              </div>
            </dd>
          </div>)}
        </dl>}
      </>)}
  </section>;
}
