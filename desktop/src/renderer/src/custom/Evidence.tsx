import {useEffect,useMemo,useRef,useState,type ReactNode} from "react";
import type {EvidenceReceipt,LocalEvidence} from "../../../shared/projects";
import {briefLabels} from "../../../shared/knowledge";
import type {HistoryLink} from "../../../shared/knowledge";
import type {LibraryPage} from "./Projects";
import type {TurnBlock} from "../presentation";
import {markOf,referencePlugin,ReferenceDisplay,type Summary} from "./reference-tags";
import {Icon} from "../Icon";
import {MemoryOriginals} from "./MemoryOriginals";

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
const kinds={user:"你说过的话",assistant:"Claude 之前的回答 · 待核实",decision:"项目决定",external:"外部信息",file:"项目原文",memory:"记忆"};
type MemoryRef=NonNullable<LocalEvidence["memoryV2"]>;
const memoryPage=(project:string,m?:MemoryRef):LibraryPage=>({project,tab:"longterm",memoryId:m?.id,
  memoryVersion:m?.version,...(m?.kind==="source"?{memorySource:true}:{})});
const memoryKinds={
  overview:"项目概览",topic:"项目专题",experience:"项目经验",event:"历史事件",recent:"近期工作",declaration:"用户声明",source:"记忆来源",
} satisfies Record<MemoryRef["kind"],string>;
function validMemory(row:LocalEvidence) {
  const m=row.memoryV2;
  if(row.kind!=="memory"||!m||!Object.hasOwn(memoryKinds,m.kind)||typeof m.id!=="string"||!/^[-\w]{1,128}$/.test(m.id)||
    row.citation||row.history||row.record||row.status)return false;
  // Mutable documents must point to the version seen by this answer, never a moving head.
  return m.version!==undefined?Number.isSafeInteger(m.version)&&m.version>0:!["overview","topic","experience"].includes(m.kind);
}
const states={confirmed:"已确认",superseded:"已被替代",proposal:"提议"};
/** B1: a source whose only way back was the retired project index. Its number stays in the answer; it opens nothing. */
const gone=(r:LocalEvidence)=>!!r.citation&&!r.history&&!r.record&&!r.memoryV2;
const label=(r:LocalEvidence)=>r.memoryV2?
  [memoryKinds[r.memoryV2.kind],r.conflict&&"有冲突",r.limited&&"部分内容"].filter(Boolean).join(" · "):
  [r.section&&r.section!=="history"&&((r.overview?"概览 · ":"")+briefLabels[r.section]),r.kind==="file"?r.name||"项目原文":kinds[r.kind],r.locator,r.status&&states[r.status],
  r.conflict&&"有冲突",r.asOf,r.limited&&"部分内容"].filter(Boolean).join(" · ");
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
      <p>{time(value.at)} · 下面是完整的消息，这一轮可能只用到了其中一部分。</p>
      <pre>{value.text}</pre></>}
  </dialog>;
}

export function rowsFor(receipt:EvidenceReceipt,project?:string) {
  const valid=new Map<string,LocalEvidence>(),keys=new Map<string,string>();
  const alias=new Map<string,string>(),counts=new Map<string,number>();
  const occurrences=new Map<string,number>();
  for(const r of receipt.refs)occurrences.set(r.ref,(occurrences.get(r.ref)??0)+1);
  for(const r of receipt.refs) {
    if(r.catalogue||occurrences.get(r.ref)!==1)continue;
    if(r.kind==="memory"||r.memoryV2){
      if(!project||!validMemory(r))continue;
    }else if(!r.history&&!(project&&(r.citation||r.record)))continue;
    const key=r.memoryV2?JSON.stringify(["memory",r.memoryV2.kind,r.memoryV2.id,r.memoryV2.version,r.digest,!!r.limited,!!r.conflict]):
      r.kind==="file"&&r.citation?JSON.stringify([r.citation.id,r.citation.version,r.citation.part,
      r.citation.through,r.digest,!!r.limited,!!r.previous]):r.ref;
    const id=keys.get(key)??r.ref;
    if(!keys.has(key)){valid.set(id,r);keys.set(key,id);}
    counts.set(id,(counts.get(id)??0)+1);
    alias.set(r.ref,id);
  }
  return {valid,alias,counts};
}
type Sources={valid:Map<string,LocalEvidence>;counts:Map<string,number>;show:(r:LocalEvidence)=>void};
/** Only what the reader should be careful about is raised above the summary; the rest is in 详情. */
const attention=(r:LocalEvidence)=>r.conflict?3:r.kind==="external"?2:r.status==="superseded"?1:0;

function ReferenceNotes({rows,show,expand}:{rows:LocalEvidence[];show:Sources["show"];expand:()=>void}){
  const relevant=rows.filter(r=>attention(r)>0).sort((a,b)=>attention(b)-attention(a));
  if(!relevant.length)return null;
  return <div className="evidence-check" data-testid="reference-notes" aria-label="需要留意">
    <small>需要留意</small>
    {relevant.slice(0,2).map(r=>{
      const state=r.conflict?(r.kind==="memory"?"记忆有冲突":r.section==="stage"?"阶段说法不一":"决定有冲突"):r.kind==="external"?"外部信息":"已被替代";
      const body=<><span>{state}{r.asOf?" · "+r.asOf:""}</span>
        <span>{gone(r)?"原文已不可查看":r.conflict?"请核对":r.kind==="external"?"现在的情况可能不同":"只作历史参考"}</span></>;
      return gone(r)?<div key={r.ref} className="evidence-check-row caution" title={label(r)}>{body}</div>
        :<button key={r.ref} onClick={()=>show(r)} className="caution" title={label(r)}>{body}<Icon name="right" size={14}/></button>;
    })}
    {relevant.length>2&&<button className="more" onClick={expand}>查看全部 {relevant.length} 条</button>}
  </div>;
}

function Receipt({receipt,answer,project,open,used,missing,statement:cleaned,valid,show}:Properties&Summary&Sources) {
  const [expanded,expand]=useState(false);
  const rows=[...valid.values()];
  const order=[...used.map(key=>valid.get(key)!),...rows.filter(r=>!used.includes(r.ref))];
  const records=new Set(used.flatMap(id=>valid.get(id)?.record??[]));
  const active=records.size===1?[...records][0]:undefined;
  const memory=project?receipt.memoryV2:undefined;
  const targets=(used.length?order.slice(0,used.length):rows).flatMap(r=>r.memoryV2??[]);
  const selected=targets[0];
  const exact=selected&&targets.every(t=>t.id===selected.id&&t.version===selected.version)?selected:undefined;
  // B1: the numbers behind the summary, for 详情 (no bytes, lookups or other bookkeeping).
  const brought=[receipt.overview?.count&&"项目概览 "+receipt.overview.count+" 条"+(receipt.overview.partial?"（部分）":""),
    memory?.count&&"整理好的记忆 "+memory.count+" 条",receipt.personalCount&&"个人记忆 "+receipt.personalCount+" 条",
    receipt.preferences&&"表达偏好"].filter(Boolean);
  const details=brought.length||receipt.overviewUnsupported||receipt.overview||memory||receipt.coverage==="partial"||receipt.changed;
  if(!rows.length&&!details&&!missing)return <span className="evidence-empty">这一轮没有参考记忆</span>;
  // B1: one plain sentence; the counts by kind are in 详情.
  const summary=rows.length?"参考了 "+rows.length+" 条记忆 · "+(used.length?"回答引用了 "+used.length+" 条":"回答没有引用")
    :memory?.count?"参考了 "+memory.count+" 条记忆":receipt.personalCount?"参考了 "+receipt.personalCount+" 条个人记忆"
    :receipt.overview?.count?"参考了项目概览":receipt.preferences?"按你的表达偏好回答":"本轮资料";
  // B2: 记下来 opens 记一条 on the project page with this answer filled in (the reference marks taken out).
  const remember=()=>{if(project)open({project,assist:(cleaned??answer).trim()});};
  return <div className="evidence" data-testid="evidence" aria-label="本轮资料">
    <ReferenceNotes rows={rows} show={show} expand={()=>expand(true)}/>
    <div className="evidence-tools">
      <button className="evidence-toggle" aria-expanded={expanded} data-testid="show-evidence" onClick={()=>expand(!expanded)}>
        <Icon name="memory" size={14}/>{summary}<Icon name={expanded?"down":"right"} size={13}/>
      </button>
      {!!project&&<>
        <button data-testid="adopt-answer" title="把这个回答记进项目记忆，可先修改" onClick={remember}>记下来</button>
        {!!rows.length&&(targets.length?<button data-testid="correct-answer" onClick={()=>open(memoryPage(project,exact))}>{exact?"纠正记忆":"管理记忆"}</button>:
          <button data-testid="correct-answer" onClick={()=>open({project,tab:"decisions",decision:active})}>纠正</button>)}</>}
      {!!missing&&<span className="evidence-alert">{missing>1?"有 "+missing+" 处引用":"有一处引用"}找不到对应的记忆</span>}
    </div>
    {memory?.partial&&<div className="evidence-note">有些记忆没有完整带上，回答可能不全。</div>}
    {(receipt.changed||receipt.coverage==="partial")&&<div className="evidence-note">
      {receipt.changed&&"参考的记忆后来可能变了。"}{receipt.coverage==="partial"&&"只带上了部分记忆。"}
    </div>}
    {expanded&&<div className="evidence-list" data-testid="evidence-details">
      <strong className="evidence-heading">详情</strong>
      {brought.length>0&&<div>这一轮带上了：{brought.join("、")}</div>}
      {receipt.overviewUnsupported&&<div>这台服务器不支持项目概览，这一轮只按问题查找。</div>}
      {order.map(r=>{
        const n=used.indexOf(r.ref);
        const body=<><span>{n<0?"未引用":n+1}</span><span>{label(r)}<small>{gone(r)?"原文已不可查看":time(r.observedAt)}</small></span></>;
        return gone(r)?<div key={r.ref} className="evidence-row gone" data-testid="evidence-gone">{body}</div>
          :<button key={r.ref} className="evidence-row" onClick={()=>show(r)}>{body}<Icon name="right" size={14}/></button>;
      })}
      {!!order.length&&<small>编号对应回答里的引用标记。</small>}
    </div>}
  </div>;
}

export function AnswerEvidence({receipt,owner,project,answer,open,children}:Properties&{children:ReactNode}) {
  const [quote,setQuote]=useState<HistoryLink>();
  const [selection,select]=useState<{scope:string;row:LocalEvidence}>();
  const scope=JSON.stringify([owner,project,receipt.id]);
  // IPC refreshes clone the receipt. Preserve an open source only for the exact same valid reference.
  const current=selection?.scope===scope ? rowsFor(receipt,project).valid.get(selection.row.ref) : undefined;
  const memory=current && JSON.stringify(current)===JSON.stringify(selection?.row) ? current.memoryV2 : undefined;
  useEffect(()=>{if(selection&&!memory)select(undefined);},[selection,memory]);
  const display=useMemo<NonNullable<React.ContextType<typeof ReferenceDisplay>>>(()=>{
    const {valid,alias,counts}=rowsFor(receipt,project);
    const show=(r:LocalEvidence)=>{
      if(r.memoryV2)select({scope,row:r});
      else if(r.history)setQuote(r.history);
      else if(r.record)open({project,tab:"decisions",decision:r.record});
      // B1: a citation pointed into the retired project index; there is nothing left to open.
    };
    return {
      plugin:referencePlugin(alias,answer),
      components:{
        sup:({node,children})=>{
          const m=markOf(node)?.mark;
          if(!m)return <sup>{children}</sup>;
          const row=valid.get(m.ref);
          if(!row||!m.index)return <span data-testid="citation-unavailable" className="evidence-mark invalid" title="找不到对应的记忆">?</span>;
          if(gone(row))return <span data-testid="citation-gone" className="evidence-mark gone" title={label(row)+" · 原文已不可查看"}
            aria-label={"引用 "+m.index+" · "+label(row)+" · 原文已不可查看"}>{m.index}</span>;
          return <button data-testid="citation" className="evidence-mark" title={label(row)} aria-label={"引用 "+m.index+" · "+label(row)}
            onClick={()=>show(row)}>{m.index}</button>;
        },
        footer:({node,children})=>{
          const summary=markOf(node)?.summary;
          return summary?<Receipt {...{receipt,owner,project,answer,open,valid,counts,show}} {...summary}/>:<footer>{children}</footer>;
        },
      },
    };
  },[receipt,owner,project,answer,open,scope]);
  return <>
    <ReferenceDisplay.Provider value={display}>{children}</ReferenceDisplay.Provider>
    {quote&&<PrivateQuote owner={owner} link={quote} project={project} close={()=>setQuote(undefined)}/>}
    {memory&&project&&<MemoryOriginals owner={owner} project={project} id={memory.id} version={memory.version}
      title={memoryKinds[memory.kind]} close={()=>select(undefined)} openFile={citation=>open({project,citation})}
      correct={()=>open(memoryPage(project,memory))}/>}
  </>;
}
