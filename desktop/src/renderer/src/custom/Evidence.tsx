import {useEffect,useMemo,useRef,useState,type ReactNode} from "react";
import type {EvidenceReceipt,LocalEvidence} from "../../../shared/projects";
import {briefLabels} from "../../../shared/knowledge";
import type {HistoryLink} from "../../../shared/knowledge";
import type {LibraryPage} from "./Projects";
import type {TurnBlock} from "../presentation";
import {markOf,referencePlugin,ReferenceDisplay,type Summary} from "./reference-tags";
import {Icon} from "../Icon";

export function delivered(block:TurnBlock) {
  const last=block.entries.at(-1);
  if(!block.settled||last?.kind!=="item"||last.item.kind!=="turn"||last.item.subtype!=="success")return;
  const users=block.entries.flatMap(e=>e.kind==="item"&&e.item.kind==="user"&&!e.item.appended&&
    !(e.item.delivery==="cancelled"&&e.item.memoryReceipt?.phase==="cancelled")?[e.item]:[]);
  if(users.length!==1)return;
  const {memoryReceipt:r,id,delivery}=users[0];
  if(r?.id===id&&r.phase==="received"&&delivery==="delivered")return r;
}

type Properties={
  receipt:EvidenceReceipt;
  answer:string;
  owner:string;
  project?:string;
  open:(page:LibraryPage)=>void;
};
const kinds={user:"用户原话",assistant:"助手历史 · 待核实",decision:"项目决定",external:"外部指引",file:"项目原文"};
const states={confirmed:"已确认",superseded:"已被替代",proposal:"提议"};
const label=(r:LocalEvidence)=>[r.section&&r.section!=="history"&&((r.overview?"概览 · ":r.overview===false?"补查 · ":"")+briefLabels[r.section]),r.kind==="file"?r.name||"项目原文":kinds[r.kind],r.locator,r.status&&states[r.status],
  r.conflict&&"有冲突",r.asOf,r.limited&&"部分内容",r.previous&&"已核对旧摘录"].filter(Boolean).join(" · ");
const time=(n:number)=>new Date(n).toLocaleString("zh-CN",{year:"numeric",month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});

function PrivateQuote({owner,link,project,close}:{owner:string;link:HistoryLink;project?:string;close:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [value,set]=useState<{text:string;role:"user"|"assistant";at:number}>();
  const [failed,fail]=useState(false);
  useEffect(()=>{
    let active=true;
    const win=dialog.current!;
    win.showModal();
    let request=0;
    const load=()=>{
      const seq=++request;
      return window.heyclaude.memoryQuote(owner,link,project)
      .then(v=>{if(active&&seq===request){set(v);fail(false);}}).catch(()=>{if(active&&seq===request){set(undefined);fail(true);}});
    };
    void load();
    const unsubscribe=window.heyclaude.onEvent(e=>{if(e.type==="project_changed"&&(!e.projectId||e.projectId===project))void load();});
    return ()=>{active=false;unsubscribe?.();win.close();};
  },[link,owner,project]);
  return <dialog className="conversation-memory history-quote" ref={dialog} onCancel={close} aria-label="核对历史消息">
    <div><h3>{value?kinds[value.role]:"历史消息"}</h3><button className="icon-button" onClick={close} aria-label="返回会话"><Icon name="close"/></button></div>
    {failed?<p role="alert">这条历史消息已变化、已移出或无法核对。</p>:!value?<p>正在核对…</p>:<>
      <p>{time(value.at)} · 仅此连接可用。以下为完整消息，本轮可能只提供了摘录。</p>
      <pre>{value.text}</pre></>}
  </dialog>;
}

export function rowsFor(receipt:EvidenceReceipt,project?:string) {
  const valid=new Map<string,LocalEvidence>(),keys=new Map<string,string>();
  const alias=new Map<string,string>(),counts=new Map<string,number>();
  for(const r of receipt.refs) {
    if(r.catalogue||!r.history&&!(project&&(r.citation||r.record)))continue;
    const key=r.kind==="file"&&r.citation?JSON.stringify([r.citation.id,r.citation.version,r.citation.part,
      r.citation.through,r.digest,!!r.limited,!!r.previous]):r.ref;
    const id=keys.get(key)??r.ref;
    if(!keys.has(key)){valid.set(id,r);keys.set(key,id);}
    counts.set(id,(counts.get(id)??0)+1);
    alias.set(r.ref,id);
  }
  return {valid,alias,counts};
}
type Sources={valid:Map<string,LocalEvidence>;counts:Map<string,number>;show:(r:LocalEvidence)=>void};
const attention=(r:LocalEvidence)=>r.conflict?5:r.kind==="external"?4:r.status==="superseded"?3:
  r.status==="confirmed"?2:r.kind==="user"||r.kind==="assistant"||r.status==="proposal"?1:0;

function ReferenceNotes({rows,used,show,expand}:{rows:LocalEvidence[];used:string[];show:Sources["show"];expand:()=>void}){
  const relevant=rows.filter(r=>attention(r)>0).sort((a,b)=>attention(b)-attention(a));
  if(!relevant.length)return null;
  return <div className="evidence-check" data-testid="reference-notes" aria-label="发送时的依据">
    <small>发送时的依据</small>
    {relevant.slice(0,2).map(r=>{
      const warning=r.conflict||r.kind==="external"||r.status==="superseded";
      const state=r.conflict?(r.section==="stage"?"阶段说法不一":"决定有冲突"):r.kind==="external"?"外部快照":r.status?states[r.status]:kinds[r.kind];
      return <button key={r.ref} onClick={()=>show(r)} className={warning?"caution":""} title={label(r)}>
        <span>{state}{r.asOf?" · "+r.asOf:""}</span>
        <span>{r.conflict?"请核对各方记录":r.kind==="external"?"当前状态需另查":r.status==="superseded"?"仅作历史参考":
          used.includes(r.ref)?"查看当时依据":"回答未引用此条"}</span>
        <Icon name="right" size={14}/>
      </button>;
    })}
    {relevant.length>2&&<button className="more" onClick={expand}>查看全部 {relevant.length} 条记录</button>}
  </div>;
}

// Receipts describe the send, not the current file or the current decision.
export async function verifiedBasis(api:Pick<typeof window.heyclaude,"projectDecisions"|"projectRead">,
  project:string,row:LocalEvidence) {
  if(row.limited||row.conflict||row.catalogue||row.history||
      row.kind!=="file"&&(row.kind!=="decision"||row.status!=="confirmed"||!row.record))return;
  const citation=row.citation;
  if(!citation&&row.kind==="file"||citation?.through!==undefined&&citation.through!==citation.part)return;
  try {
    const {revision,records}=await api.projectDecisions(project);
    if(row.kind==="decision") {
      const record=records.find(d=>d.id===row.record);
      if(!record?.enabled||record.conflict||record.stale||record.kind!=="decision"||record.status!=="confirmed")return;
      const c=record.support?.citation;
      if(c?.id!==citation?.id||c?.version!==citation?.version||c?.part!==citation?.part)return;
    }
    if(citation) {
      const {source,passages}=await api.projectRead(project,citation,1);
      if(source.id!==citation.id||source.version!==citation.version||passages[0]?.part!==citation.part)return;
      if(records.some(d=>{
        const c=d.support?.citation;
        return c?.id===citation.id&&c.part===citation.part&&c.version===citation.version&&
          (!d.enabled||d.stale||d.conflict||d.status==="superseded");
      }))return;
    }
    return {checkedRevision:revision,citation};
  } catch {return;}
}

function Receipt({receipt,answer,project,open,used,missing,statement:cleaned,valid,counts,show}:Properties&Summary&Sources) {
  const [expanded,expand]=useState(false);
  const [checking,check]=useState(false);
  const request=useRef(0);
  useEffect(()=>{check(false);return ()=>{request.current++;};},[project,receipt.id,answer]);
  const rows=[...valid.values()];
  const order=[...used.map(key=>valid.get(key)!),...rows.filter(r=>!used.includes(r.ref))];
  const records=new Set(used.flatMap(id=>valid.get(id)?.record??[]));
  const active=records.size===1?[...records][0]:undefined;
  const one=used.length===1?valid.get(used[0]):undefined;
  const caution=missing||!one||one.limited||receipt.changed||
    !(one.kind==="file"||one.kind==="decision"&&one.status==="confirmed")||
    rows.some(r=>r.conflict||r.kind==="external"||r.status==="superseded");
  const details=receipt.overviewUnsupported||receipt.overview||receipt.coverage==="partial"||receipt.changed||receipt.calls>0||receipt.preferences;
  if(!rows.length&&!details&&!missing)return <span className="evidence-empty">未找到可用依据</span>;
  const draft=async()=>{
    if(!project||checking)return;
    const statement=(cleaned??answer).trim();
    const id=++request.current;
    check(true);
    const verified=!caution&&one?await verifiedBasis(window.heyclaude,project,one):undefined;
    if(request.current!==id)return;
    check(false);
    open({project,tab:"decisions",draft:{statement,...verified,status:verified?"confirmed":"proposal",
      basis:verified?(verified.citation?"已核对来源版本，将绑定原文。":"已核对此决定仍有效。")+"请核对回答的措辞后再保存。":
        "依据需要重新核实，先按提议填写。未绑定原文。若要绑定，请从项目资料打开原文并确认采用。"}});
  };
  return <div className="evidence" data-testid="evidence" aria-label="本轮资料">
    <ReferenceNotes rows={rows} used={used} show={show} expand={()=>expand(true)}/>
    <div className="evidence-tools">
      <button className="evidence-toggle" aria-expanded={expanded} data-testid="show-evidence" onClick={()=>expand(!expanded)}>
        <Icon name={rows.length?"folder":"info"} size={14}/>
        {rows.length?"依据 "+used.length+" · 已提供 "+rows.length+" 条":receipt.preferences?"已使用表达偏好":"本轮资料"}
        {!!receipt.overview?.count&&<span data-testid="brief-count">含概览 {receipt.overview.count} 条</span>}
        <Icon name={expanded?"down":"right"}  size={13}/>
      </button>
      {!!project&&!!rows.length&&<>
        <button data-testid="adopt-answer" disabled={checking} onClick={()=>void draft()}>{checking?"正在核对…":caution?"核对并记录":"确认采用"}</button>
        <button data-testid="correct-answer" onClick={()=>open({project,tab:"decisions",decision:active})}>纠正</button></>}
      {!!missing&&<span className="evidence-alert">找不到对应依据{missing>1?" × "+missing:""}</span>}
    </div>
    {receipt.overviewUnsupported&&<div className="evidence-note">此服务未启用项目概览，本轮只按问题查找资料。</div>}
    {!used.length&&!!rows.length&&!missing&&<div className="evidence-note">回答没有标明可回查的依据。</div>}
    {(receipt.changed||receipt.coverage==="partial")&&<div className="evidence-note">
      {receipt.changed&&"旧依据可能已变，请重新核对。"}{receipt.coverage==="partial"&&"只提供了部分内容。"}
    </div>}
    {expanded&&<div className="evidence-list">
      {receipt.overview&&<div>{receipt.overview.count?"项目概览 "+receipt.overview.count+" 条，共 "+receipt.overview.bytes+" 字节":"没有可引用的项目概览"}
        {receipt.overview.partial&&" · 部分覆盖"}</div>}
      <div>{[receipt.calls?"按需查阅 "+receipt.calls+" 次，共 "+receipt.bytes+" 字节":"",
        receipt.preferences?"已提供表达偏好":"",receipt.refs.some(r=>r.catalogue)?"目录条目不计作依据":""].filter(Boolean).join(" · ")}</div>
      {order.map(r=>{
        const n=used.indexOf(r.ref);
        return <button key={r.ref} className="evidence-row" onClick={()=>show(r)}>
          <span>{n<0?"未引用":n+1}</span><span>{label(r)}<small>{[r.citation?.version.slice(0,8),time(r.observedAt),counts.get(r.ref)!>1&&("获取 "+counts.get(r.ref)+" 次")].filter(Boolean).join(" · ")}</small></span>
          <Icon name="right" size={14}/>
        </button>;
      })}
      <small>编号表示回答引用了这条资料。请打开原文核对结论。</small>
    </div>}
  </div>;
}

export function AnswerEvidence({receipt,owner,project,answer,open,children}:Properties&{children:ReactNode}) {
  const [quote,setQuote]=useState<HistoryLink>();
  const display=useMemo<NonNullable<React.ContextType<typeof ReferenceDisplay>>>(()=>{
    const {valid,alias,counts}=rowsFor(receipt,project);
    const show=(r:LocalEvidence)=>{
      if(r.history)setQuote(r.history);
      else if(r.record)open({project,tab:"decisions",decision:r.record});
      else if(r.citation)open({project,citation:r.citation});
    };
    return {
      plugin:referencePlugin(alias,answer),
      components:{
        sup:({node,children})=>{
          const m=markOf(node)?.mark;
          if(!m)return <sup>{children}</sup>;
          const row=valid.get(m.ref);
          if(!row||!m.index)return <span data-testid="citation-unavailable" className="evidence-mark invalid" title="找不到对应依据">?</span>;
          return <button data-testid="citation" className="evidence-mark" title={label(row)} aria-label={"依据 "+m.index+" · "+label(row)}
            onClick={()=>row.citation&&!row.history?open({project,citation:row.citation}):show(row)}>{m.index}</button>;
        },
        footer:({node,children})=>{
          const summary=markOf(node)?.summary;
          return summary?<Receipt {...{receipt,owner,project,answer,open,valid,counts,show}} {...summary}/>:<footer>{children}</footer>;
        },
      },
    };
  },[receipt,owner,project,answer,open]);
  return <>
    <ReferenceDisplay.Provider value={display}>{children}</ReferenceDisplay.Provider>
    {quote&&<PrivateQuote owner={owner} link={quote} project={project} close={()=>setQuote(undefined)}/>}
  </>;
}
