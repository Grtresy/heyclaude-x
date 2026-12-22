import {useEffect,useRef,useState} from "react";
import type {CandidateReason,HistoryView,ReviewView} from "../../../shared/knowledge";
import {useProjectRead} from "./useProjectRead";

const api=window.heyclaude;
const labels:Record<CandidateReason,string>={
  correction:"可能有更正",explicit:"要求记住",constraint:"可能的约束",reason:"原因",fact:"事实线索",decision:"可能的决定",
};
const status:Record<ReviewView["state"],string>={
  empty:"只从设为参考的完整对话里挑。",running:"正在本机挑原话…",waiting:"等电脑接电、空闲且对话结束后开始。",
  ready:"",stopped:"这次已停止。",expired:"参考的对话有变化，请重新挑一次。",limit:"这次要看的内容太多，只保留了一部分。少设几段参考的对话后再试。",
  error:"没有完成，请稍后重试。",
};
const errorText=(e:unknown)=>String((e as Error)?.message??e).replace(/^Error invoking remote method '[^']+': (Error: )?/,"");

export function Review({project,data,tick}:{project:string;data:HistoryView;tick:number}) {
  const [value,set]=useState<ReviewView>();
  const [error,fail]=useState(""),[notice,note]=useState("");
  const [busy,working]=useState(false);
  const [form,edit]=useState<{id:string;statement:string;topic:string}>();
  const [reload,refresh]=useState(0);
  const sequence=useRef(0);
  const [page,go]=useState(0);
  const owner=data.owner;
  useProjectRead([project,owner,reload,page],tick,0,async active=>{
    const n=++sequence.current;
    try{
      const next=await api.projectReview(owner,project,undefined,page);
      if(active()&&sequence.current===n)set(next);
    }catch(e){if(active()&&sequence.current===n){fail(errorText(e));set(undefined);}}
  });
  const preview=value?.items.find(i=>i.id===form?.id);
  useEffect(()=>{if(!preview)edit(undefined);},[preview?.id]);
  const running=value?.state==="running"||value?.state==="waiting";
  async function act<V extends ReviewView>(action:()=>Promise<V>,success?:(v:V)=>string) {
    if(busy)return;
    ++sequence.current;
    working(true);fail("");note("");
    try{
      const next=await action();
      go(next.page);set(next);note(success?.(next)??"");
    }catch(e){fail(errorText(e));}
    finally{working(false);refresh(n=>n+1);}
  }
  if(error&&!value)return <p role="alert">{error}</p>;
  if(!value)return null;
  if(!value.available)return <p>要从参考的对话里挑出你说过的原话，请在「设置 → 记忆」打开「从参考的对话里挑原话（实验）」。</p>;
  const command=(op:"run"|"stop"|"clear")=>api.projectReview(owner,project,op);
  const stop=()=>void command("stop").then(set).catch(e=>fail(errorText(e)));
  return <section className="review-panel" data-testid="review-panel" aria-label="从参考的对话里挑出的原话">
    <header>
      <h3>从参考的对话里挑出的原话 {value.total>0&&<span>{value.total}</span>}</h3>
      <div className="library-buttons">
        {running?<button type="button" className="secondary" data-testid="review-stop" onClick={stop}>停止</button>:<>
          {value.state!=="empty"&&<button className="link" type="button" disabled={busy}
            onClick={()=>{if(confirm("清空这次挑出的原话？已留作提议的不受影响。"))void act(()=>command("clear"));}}>清空这次…</button>}
          <button type="button" data-testid="review-run" className="secondary"
            disabled={busy||!!preview||!data.entries.some(e=>e.included)} onClick={()=>void act(()=>command("run"))}>开始挑选</button>
        </>}
      </div>
    </header>
    <p role="status" data-testid="review-state">
      {value.state==="ready"?"看了 "+value.processed+" 条你的发言。"+(value.total?"挑出的原话只在本机，留作提议前请核对后来有没有改口。":"没有挑出新的原话。"):status[value.state]}
      {!!value.skipped&&"有 "+value.skipped+" 段对话没完成或有变化，没有处理；在「参考的对话」里点「更新」后再试。"}
      {value.total>12&&"按发言时间从近到远排列。"}
    </p>
    {error&&<p role="alert">{error}</p>}
    {notice&&<p role="status" className="review-notice">{notice}</p>}
    {value.pages>1&&<nav className="library-buttons" aria-label="候选分页">
      <button className="link" type="button" disabled={busy||!!preview||value.page<=0} onClick={()=>go(value.page-1)}>上一页</button>
      <span>{value.page+1} / {value.pages}</span>
      <button className="link" type="button" disabled={busy||!!preview||value.page+1>=value.pages} onClick={()=>go(value.page+1)}>下一页</button>
    </nav>}
    {value.items.map(item=>{
      const origin=data.entries.find(e=>e.key===item.key);
      if(!origin?.included)return null;
      return <article key={item.id} data-testid="review-row">
        <p className="review-meta"><b>{labels[item.reason]}</b>　来自「{origin.title}」 · {new Date(item.at).toLocaleString("zh-CN")}</p>
        <blockquote>{item.text}</blockquote>
        {item.check&&<p>有相近说法或修改痕迹，请核对生效范围。</p>}
        {form?.id===item.id?<div className="decision-form">
          <label>主题 <input data-testid="review-topic" value={form.topic} maxLength={64}
            onChange={e=>edit({...form,topic:e.target.value})}/></label>
          <label>存进项目的文字
            <textarea value={form.statement} rows={3} data-testid="review-text"
              onChange={e=>edit({...form,statement:e.target.value})}/>
          </label>
          <p>只保存这段文字和主题，获准使用整个项目的服务器可以引用这条提议；原对话仍只属于当前服务器。</p>
          <div className="library-buttons">
            <button className="secondary" type="button" disabled={busy} onClick={()=>edit(undefined)}>取消</button>
            <button type="button" className="primary" data-testid="review-save"
              disabled={busy||!form.statement.trim()||[...form.statement].length>500}
              onClick={()=>void act(()=>api.reviewCandidate(owner,project,{op:"save",id:item.id,statement:form.statement,topic:form.topic.trim()||undefined},value.page),
                next=>next.outcome==="saved"?"已存为提议。可在「决定」中查看和确认。":"未保存。")}>留作提议…</button>
          </div>
        </div>:<div className="library-buttons">
          <button type="button" className="link" data-testid="review-edit" disabled={busy||!!preview}
            onClick={()=>{note("");edit({id:item.id,statement:item.text,topic:""});}}>核对并改写</button>
          <button type="button" className="link" data-testid="review-ignore" disabled={busy||!!preview}
            onClick={()=>void act(()=>api.reviewCandidate(owner,project,{op:"ignore",id:item.id},value.page),()=>"已忽略这条原话，仍可以用「记一条」手动记下。")}>不再提示</button>
        </div>}
      </article>;
    })}
  </section>;
}
