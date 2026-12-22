import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AssistProposal, AssistView } from "../../../shared/memory-v2";
import { briefLabels } from "../../../shared/knowledge";
import { Icon } from "../Icon";

const api=window.heyclaude;
const problems:Record<string,string>={
  memory_off:"全局记忆已关闭，暂时不能整理。",
  not_authorized:"还没允许把项目记忆发给当前服务器，暂时不能整理。",
  offline:"当前服务器离线，暂时不能整理。",
  limit:"今天的整理次数已用完。",
  invalid:"这次整理结果没有通过校验，换个说法再试一次。",
  stale:"保存前记录已经变了，请再发一次，让它重新整理。",
  owner:"还没有可用的服务器，暂时不能整理。",
  long:"每条最多 500 字，请缩短后再保存。",
  failed:"没有完成，请稍后再试。",
};
const codeOf=(e:unknown)=>{
  const code=(e as {code?:unknown})?.code;
  return typeof code==="string"&&code in problems?code:"failed";
};
const label=(p:AssistProposal)=>p.op==="supersede"?"更正决定":p.op==="forget"?"删除决定":
  p.kind==="external"?"外部资料指引":p.section?briefLabels[p.section]:"决定";
const day=(t:number)=>new Date(t).toLocaleDateString("zh-CN",{month:"long",day:"numeric"});
const model=(id:string)=>id==="claude-opus-5-5"?"Opus 5.5":id;
type Turn={role:"user"|"assistant";text:string};

/**
 * 「记一条」：用户说一句话，服务端 Opus 整理成几条决定的提议，用户勾选后才保存。
 * 整理不可用时（未授权、离线、超额）仍可按原话保存为一条决定。模态对话框，Esc 关闭。
 */
export function MemoryAssist({owner,project,name,hint,initial,close,saved}:{
  owner?:string;project:string;name:string;hint?:string;close:()=>void;saved:(message:string)=>void;
  /** 预填在输入框里的文字，由用户确认后再发送。 */
  initial?:string;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const input=useRef<HTMLTextAreaElement>(null);
  const session=useRef<string|undefined>(undefined);
  const [text,setText]=useState(initial??"");
  const [turns,setTurns]=useState<Turn[]>([]);
  const [view,setView]=useState<AssistView>();
  const [picked,setPicked]=useState<Record<string,boolean>>({});
  const [edits,setEdits]=useState<Record<string,string>>({});
  const [editing,setEditing]=useState<string>();
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState("");
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    input.current?.focus();
    return ()=>{
      if(session.current)void api.memoryAssistClose(session.current).catch(()=>{});
      dialog.close();
    };
  },[]);
  const lastSaid=[...turns].reverse().find(t=>t.role==="user")?.text??"";
  const plainText=(text.trim()||lastSaid).trim();
  const proposals=view?.proposals??[];
  const chosen=proposals.filter(p=>picked[p.id]);
  const tooLong=chosen.some(p=>[...(edits[p.id]??p.statement).trim()].length>500);

  async function send(value:string) {
    const said=value.trim();
    if(!said||busy)return;
    if(!owner)return setProblem("owner");
    setBusy(true);setProblem("");setEditing(undefined);
    setTurns(v=>[...v,{role:"user",text:said}]);
    setText("");
    try {
      const next=await api.memoryAssist({owner,project,text:said,session:session.current});
      if(!next||typeof next!=="object"||!Array.isArray(next.proposals)||typeof next.session!=="string")
        throw Object.assign(new Error("invalid"),{code:"invalid"});
      session.current=next.session;
      setView(next);
      setTurns(v=>[...v,{role:"assistant",text:next.reply}]);
      setPicked(old=>Object.fromEntries(next.proposals.map(p=>[p.id,old[p.id]??true])));
      setEdits(old=>Object.fromEntries(next.proposals.filter(p=>old[p.id]!==undefined).map(p=>[p.id,old[p.id]])));
    } catch(e) { setProblem(codeOf(e)); }
    finally { setBusy(false); input.current?.focus(); }
  }
  async function apply() {
    if(!view||!owner||busy||!chosen.length)return;
    if(tooLong)return setProblem("long");
    setBusy(true);setProblem("");
    try {
      const picks=chosen.map(p=>{
        const edited=edits[p.id]?.trim();
        return edited!==undefined&&edited&&edited!==p.statement?{id:p.id,statement:edited}:{id:p.id};
      });
      const result=await api.memoryAssistApply({owner,project,session:view.session,picks});
      saved("已保存 "+result.saved+" 条到「"+name+"」。");
      close();
    } catch(e) { setProblem(codeOf(e)); }
    finally { setBusy(false); }
  }
  async function keepPlain() {
    if(!plainText||busy)return;
    if([...plainText].length>500)return setProblem("long");
    setBusy(true);setProblem("");
    try {
      const {revision}=await api.projectDecisions(project);
      await api.updateDecision({project,revision,request:crypto.randomUUID(),action:{op:"add",data:{statement:plainText,status:"confirmed"}}});
      saved("已按原话保存为决定，可在「决定」里修改或停用。");
      close();
    } catch { setProblem("failed"); }
    finally { setBusy(false); }
  }
  const onKey=(e:KeyboardEvent<HTMLTextAreaElement>)=>{
    if(e.key!=="Enter"||e.shiftKey||e.nativeEvent.isComposing||e.keyCode===229)return;
    e.preventDefault();
    void send(text);
  };
  const fallback=problem&&problem!=="long"&&problem!=="stale";
  return <dialog ref={ref} className="assist-dialog" aria-label="记一条" data-testid="memory-assist"
    onCancel={e=>{e.preventDefault();if(!busy)close();}}>
    <header><Icon name="memory" size={16}/><strong>记一条</strong><span>{name}</span>
      <button className="icon-button" aria-label="关闭" title="关闭（Esc）" disabled={busy} onClick={close}><Icon name="close" size={16}/></button></header>
    <div className="assist-thread" aria-live="polite">
      <p className="assist-say">想让我记住什么？直接说就行，也可以粘贴一段会议纪要。</p>
      {turns.map((t,i)=>t.role==="user"?<div key={i} className="assist-me">{t.text}</div>:
        t.text?<p key={i} className="assist-say">{t.text}</p>:null)}
      {busy&&!view?.proposals.length&&<p className="assist-say" role="status"><span className="step-spinner"/> 正在整理…</p>}
      {proposals.map(p=>{
        const value=edits[p.id]??p.statement;
        return <div key={p.id} className="assist-prop" data-testid="assist-proposal">
          <label className="assist-pick"><input type="checkbox" aria-label={"保存「"+value+"」"} checked={!!picked[p.id]} disabled={busy}
            onChange={e=>setPicked({...picked,[p.id]:e.target.checked})}/></label>
          <div>
            <div className="assist-meta"><b className={p.op==="add"?"":"change"}>{label(p)}</b>
              <span>{p.status==="confirmed"?"已确认":"提议"}{p.asOf&&" · "+p.asOf}{p.topic&&" · "+p.topic}</span></div>
            {editing===p.id?<textarea value={value} rows={3} aria-label="修改这条" autoFocus
              onChange={e=>setEdits({...edits,[p.id]:e.target.value})}/>:<p>{value}</p>}
            {p.target&&<p className="assist-old">{p.op==="forget"?"将删除":"将替代"} {day(p.target.recordedAt)}记下的决定：<s>{p.target.statement}</s></p>}
            {p.op!=="forget"&&<button className="link" disabled={busy} onClick={()=>setEditing(editing===p.id?undefined:p.id)}>{editing===p.id?"改好了":"改一下"}</button>}
          </div>
        </div>;
      })}
      {view?.question&&!busy&&<div className="assist-ask"><span>{view.question.text}</span>
        {view.question.options.map(o=><button key={o} className="assist-chip" onClick={()=>void send(o)}>{o}</button>)}</div>}
      {problem&&<p className="assist-problem" role="alert">{problems[problem]}{fallback&&plainText&&"可以先按原话保存。"}</p>}
    </div>
    <div className="assist-input">
      <textarea ref={input} value={text} rows={2} maxLength={2000} disabled={busy}
        placeholder={turns.length?"继续补充，或回答上面的问题…":hint??"例如：温度扫描统一用 5 K 步长，范围 300–420 K。"}
        aria-label="要记住的内容" onChange={e=>setText(e.target.value)} onKeyDown={onKey}/>
      <button className="assist-send" aria-label="发送" title="发送（Enter）" disabled={busy||!text.trim()} onClick={()=>void send(text)}><Icon name="up" size={16}/></button>
    </div>
    <footer>
      <span>{view?`${model(view.usage.model)} 整理 · 只发送${view.usage.sent} · 今日 ${view.usage.calls} / ${view.usage.limit} 次`:
        "由 Opus 5.5 整理 · 只发送这段话和几条相关决定，不发送文件和对话"}</span>
      {proposals.length ? <>
        <button className="link" data-testid="assist-plain" disabled={busy||!plainText} onClick={()=>void keepPlain()}>按原话保存</button>
        <button className="primary" data-testid="assist-save" disabled={busy||!chosen.length} onClick={()=>void apply()}>
          {chosen.length?"保存 "+chosen.length+" 条":"保存"}</button>
      </> : <button className={fallback?"primary":"secondary"} data-testid="assist-plain" disabled={busy||!plainText}
        onClick={()=>void keepPlain()}>按原话保存</button>}
    </footer>
  </dialog>;
}
