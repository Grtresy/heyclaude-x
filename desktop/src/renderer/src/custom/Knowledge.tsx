import { briefLabels } from "../../../shared/knowledge";
import { useEffect, useRef, useState } from "react";
import type { HistoryView,DecisionInput,DecisionView,Decisions,DecisionOperation,MemorySettings,MemoryOptions } from "../../../shared/knowledge";
import type { Citation,Project } from "../../../shared/projects";
import { SettingsToggle } from "../SettingsToggle";
import { useProjectRead } from "./useProjectRead";
import { Review } from "./Review";
import { Icon } from "../Icon";

const api=window.heyclaude;
const reason=(e:unknown)=>String((e as Error)?.message??e).replace(/^Error invoking remote method '[^']+': (Error: )?/,"");
const labels={proposal:"提议",confirmed:"已确认",superseded:"已被替代"};
const preferences=[
  ["language","回复语言",[["zh-CN","中文"],["en","英语"],["auto","跟随提问"]]],
  ["detail","回答详略",[["brief","简洁"],["normal","适中"],["detailed","详细"]]],
  ["format","排版",[["plain","连续段落"],["sections","分节"],["bullets","要点列表"]]],
] as const;
export function MemoryPreferences({project}:{project?:string}) {
  const [s,set]=useState<MemorySettings>();
  const [error,fail]=useState("");
  const [busy,pending]=useState(false);
  const [reload,reset]=useState(0);
  useEffect(()=>{
    let active=true;
    void api.memorySettings(project).then(value=>{if(active)set(value);}).catch(e=>{if(active)fail(reason(e));});
    return ()=>{active=false;};
  },[project,reload]);
  async function change(patch:Partial<MemoryOptions>,use?:boolean) {
    if(!s || busy)return;
    pending(true);fail("");
    const {revision,projectPreferences,projectOverview,...opts}=s;
    try {
      await api.saveMemorySettings(revision,{...opts,...patch},project,use??projectPreferences,projectOverview);
      set(await api.memorySettings(project));
    } catch(e){fail(reason(e));reset(n=>n+1);}
    finally {pending(false);}
  }
  return <div className="memory-options">
    {error && <p role="alert">{error}</p>}
    {s && (project ? <>
      <label><input type="checkbox" checked={s.projectPreferences} data-testid="inherit-preferences" disabled={busy}
        onChange={e=>void change({},e.target.checked)}/> 沿用「设置 → 记忆」中的表达偏好</label>
      {!s.enabled&&<p>全局记忆已关闭，本项目不会自动召回。</p>}
    </> : <>
      <SettingsToggle label="使用记忆" testId="use-memory" checked={s.enabled} disabled={busy}
        onChange={enabled=>void change({enabled})}
        hint="关闭后停止新的自动召回、记忆写入和整理。聊天记录与单独授权的文件索引仍保留。已发送内容可能继续影响远端对话。"/>
      <h3>表达偏好</h3>
      <p>只有下面选定的选项会随支持记忆的会话发送。项目可以单独关闭，当次要求优先。</p>
      <div className="memory-menu">{preferences.map(([key,label,choices])=><label key={key}>{label}
        <select data-testid={"prefer-"+key} disabled={busy} value={s.preferences[key]??""} onChange={e=>{
          const prefs={...s.preferences},value=e.target.value;
          if(value)Object.assign(prefs,{[key]:value});else delete prefs[key];
          void change({preferences:prefs});
        }}><option value="">不指定</option>{choices.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
      </label>)}</div>
      <SettingsToggle label="引用对话历史" testId="use-history" checked={s.history} disabled={busy||!s.enabled}
        onChange={history=>void change({history})}
        hint="只引用手动纳入的对话。关闭后停止调用，已选择的范围会保留。"/>
      <h3>项目整理实验</h3>
      <SettingsToggle label="提炼候选原话" testId="use-extract" checked={s.extract} disabled={busy||!s.enabled||!s.history}
        onChange={extract=>void change({extract,...(!extract?{background:false}:{})})}
        hint="只处理手动纳入的项目历史。在「项目 → 历史」发起本机整理。可能选中已撤回的说法，需逐条复核。不会自动保存或确认。"/>
      <SettingsToggle label="空闲时自动整理" testId="use-background" checked={s.background} disabled={busy||!s.enabled||!s.history||!s.extract}
        onChange={background=>void change({background})}
        hint="只在新纳入后、电脑接电且空闲时运行。每批最多 3 秒，不调用远程模型。候选在退出时清空。"/>
      <h3>普通 Chat 历史</h3>
      <PrivateHistoryList key={String(s.revision)}/>
      <p>项目对话在「项目 → 历史」中单独管理。新连接只能查看自己的记录。</p>
    </>)}
  </div>;
}

export type DecisionDraft=DecisionInput&{aliasText?:string;basis?:string;checkedRevision?:number};
export function ProjectDecisions({p,draft,edit,view,act,busy,tick,focus,chooseBasis}:{
  chooseBasis:()=>void;
  p:Project;draft?:DecisionDraft;edit:(draft?:DecisionDraft)=>void;view:(c:Citation)=>void;
  act:(action:()=>Promise<unknown>)=>Promise<void>;busy:boolean;tick:number;focus?:string;
}) {
  const [value,set]=useState<Decisions>();
  const [error,fail]=useState("");
  const [reload,refresh]=useState(0);
  const [remove,deleting]=useState<DecisionView>();
  const [exclude,alsoExclude]=useState(false);
  const [query,search]=useState("");
  useProjectRead([p.id,reload],tick,0,async current=>{
    try {
      const v=await api.projectDecisions(p.id);
      if(current()){set(v);fail("");}
    } catch(e){if(current())fail(reason(e));}
  });
  const ready=p.enabled&&!p.unavailable;
  const items=value?.records??[];
  const order=focus?[...items].sort((a,b)=>Number(b.id===focus)-Number(a.id===focus)):items;
  const mutate=(action:DecisionOperation,checkedRevision?:number)=>{
    if(!value||busy)return;
    void act(async()=>{
      try {
        await api.updateDecision({project:p.id,revision:checkedRevision??value.revision,request:crypto.randomUUID(),action});
        deleting(undefined);alsoExclude(false);edit(undefined);search("");
      } finally {refresh(n=>n+1);}
    });
  };
  const replaces=items.find(r=>r.id===draft?.supersedes);
  const external=draft?.kind==="external";
  const aliasText=draft?.aliasText??draft?.aliases?.join("、")??"";
  const aliases=aliasText.split(/[,，、]/).map(v=>v.trim()).filter(Boolean);
  const invalidAliases=aliases.length>5||aliases.some(a=>[...a].length<2||[...a].length>24);
  const expired=draft?.checkedRevision!==undefined&&value&&draft.checkedRevision!==value.revision;
  if(draft)return <form className="decision-form" onSubmit={e=>{
    e.preventDefault();
    const {basis,checkedRevision,aliasText,...data}=draft;
    if(invalidAliases)return;
    mutate({op:"add",data:{...data,aliases:aliases.length?aliases:undefined}},checkedRevision);
  }}>
    <h3>{external?"登记外部资料指引":replaces?"更正并替代决定":draft.citation?"从原文保存决定":"添加项目声明"}</h3>
    <p>「{p.name}」的获准连接可以使用以下文字。{draft.citation?"原文变化时会暂停引用。":"原对话和私有链接不会随声明共享。"}</p>
    {replaces&&<div className="replaces">
      <p>将替代　{replaces.statement}</p>
      {!draft.citation&&<p>更正会作为独立声明保存，不沿用旧原文。只获准访问子目录的连接无法收到这条声明。</p>}
      <button type="button" className="link" data-testid="choose-basis" disabled={!ready||busy}
        onClick={chooseBasis}>{draft.citation?"重新选择原文":"为更正选择新依据"}</button>
      {draft.citation&&<button type="button" className="link" disabled={busy}
        onClick={()=>edit({...draft,citation:undefined,basis:undefined,asOf:undefined})}>解除绑定</button>}
    </div>}
    {expired?<p role="alert">记录已变化。请取消后重新核对依据，或保留文字作为未绑定的提议。
      <button type="button" className="link" disabled={busy} onClick={()=>edit({statement:draft.statement,
        section:draft.section,aliasText,topic:draft.topic,asOf:draft.asOf,status:"proposal",basis:"未绑定原文，请重新核实。"})}>改为提议</button>
    </p>:draft.basis&&<p className="replaces">{draft.basis}</p>}
    {!external&&<label>概览用途 <select data-testid="decision-section" value={draft.section??"decision"}
      onChange={e=>edit({...draft,section:e.target.value as DecisionInput["section"]})}>
      {Object.entries(briefLabels).map(([k,name])=><option key={k} value={k}>{name}</option>)}
    </select></label>}
    {draft.section==="open"&&<p>确认后仍列为待定，只表示你确认此事还没有定论。</p>}
    <label>主题 <input data-testid="decision-topic" value={draft.topic??""} placeholder="例如　第三站住宿" maxLength={64} onChange={e=>edit({...draft,topic:e.target.value})}/></label>
    {!external&&<label>别名（可选）
      <input data-testid="decision-aliases" placeholder="例如　主编、小榆" value={aliasText} maxLength={155}
        onChange={e=>edit({...draft,aliasText:e.target.value})}/>
      <small>{invalidAliases?"请检查长度和数量。":""}用顿号分隔，最多 5 个，每个 2–24 字。命中时会带上该别名，请勿填写编号。</small>
    </label>}
    <label>{external?"资料位置与核验范围":"保存到项目的内容"}
      <textarea autoFocus value={draft.statement} rows={4} data-testid="decision-text" required onChange={e=>edit({...draft,statement:e.target.value})}/>
      <small>{[...draft.statement].length} / 500</small>
    </label>
    <div className="library-buttons">
      <label>{external?"核验日期":"原文日期（可选）"} <input type="date" required={external} value={draft.asOf??""} onChange={e=>edit({...draft,asOf:e.target.value})}/></label>
      {!external&&!draft.supersedes&&<label>状态 <select data-testid="decision-state" value={draft.status}
        onChange={e=>edit({...draft,status:e.target.value==="confirmed"?"confirmed":"proposal"})}><option value="proposal">提议</option><option value="confirmed">已确认</option></select></label>}
    </div>
    {external&&<p>只用于提醒核验。应用不会访问外部台账，也无法确认实时进展。</p>}
    {error&&<p role="alert">{error}</p>}
    <div className="library-buttons"><button className="secondary" type="button" disabled={busy} onClick={()=>edit(undefined)}>取消</button>
      <button className="primary" data-testid="save-decision" disabled={busy||invalidAliases||!!expired||!ready||!value||!draft.statement.trim()||[...draft.statement].length>500}>
        {draft.supersedes?"确认替代":external?"保存指引":draft.status==="confirmed"?"确认并保存到项目":"保存提议"}
      </button></div>
  </form>;
  return <>
    <div className="library-buttons">
      <button className="secondary" data-testid="new-decision" disabled={!ready||busy} onClick={()=>edit({statement:"",status:"proposal"})}>＋ 项目声明</button>
      <button className="link" disabled={!ready||busy} onClick={()=>edit({kind:"external",statement:"",status:"proposal"})}>添加外部指引</button>
      {!!items.length&&<input className="decision-search" value={query} onChange={e=>search(e.target.value)} placeholder="按内容查找" aria-label="按内容查找决定"/>}
    </div>
    {error&&<p role="alert">{error}</p>}
    <div className="decision-list" data-testid="decisions">
      {!items.length&&<p>{value?"暂无决定。查阅资料时可以从原文确认采用，也可以在这里保存提议。":"正在核对依据…"}</p>}
      {focus&&value&&!items.some(r=>r.id===focus)&&<p role="alert">这条引用已不可用。</p>}
      {order.filter(d=>((d.topic??"")+d.statement+(d.aliases??[]).join(" ")).toLowerCase().includes(query.trim().toLowerCase())).map(d=>{
        const old=items.find(r=>r.id===d.supersedes);
        const available=ready&&!busy;
        return <article key={d.id} data-testid="decision" className={focus===d.id?"marked":""}>
          <header><b className={d.status}>{d.kind==="external"?"外部指引":labels[d.status]}</b>{d.section&&<b>{briefLabels[d.section]}</b>}
            {d.topic&&<strong>{d.topic}</strong>}
            {!d.enabled&&<span>已停用</span>}{d.stale&&<span>依据已变化 · 待核验</span>}{d.conflict&&<span>同主题多条确认 · 请核对</span>}</header>
          <div>{d.statement}</div>
          {d.aliases?.length&&<p>别名　{d.aliases.join("、")}</p>}
          {d.historyIncomplete&&<p>更早的决定记录不完整。</p>}
          {old&&<details><summary>查看被替代的决定</summary><p>{old.statement}</p></details>}
          <p>{d.asOf?d.asOf+(d.kind==="external"?" 核验":" 原文")+" · ":""}{new Date(d.recordedAt).toLocaleString("zh-CN")} 登记</p>
          {d.support?<button className="link" disabled={!!d.stale||busy} onClick={()=>view(d.support!.citation)}>
            <Icon name="folder" size={13}/> {d.support.name} · {d.support.locator}</button>:<p>{d.kind==="external"?"手动登记，实时状态未核验":"用户独立声明"}</p>}
          {remove?.id===d.id ? <div className="forget-confirm">
            <p>删除保存的内容和派生记录。已发送内容无法收回。单独授权的原文件仍可能被找到。</p>
            {d.support&&<label><input type="checkbox" checked={exclude} onChange={e=>alsoExclude(e.target.checked)}/> 同时排除「{d.support.name}」并重置项目发送许可</label>}
            <div className="library-buttons"><button className="secondary" disabled={busy} onClick={()=>deleting(undefined)}>取消</button>
              <button className="link danger" data-testid="delete-decision" disabled={busy} onClick={()=>mutate({op:"forget",id:d.id,excludeSource:exclude})}>确认删除</button></div>
          </div> : <div className="library-buttons">
            {d.kind==="decision"&&d.enabled&&d.status==="proposal"&&<button className="link" disabled={!available||!!d.stale}
              onClick={()=>mutate({op:"confirm",id:d.id})}>确认采用</button>}
            {d.enabled&&d.status==="confirmed"&&<button className="link" disabled={!available}
              onClick={()=>edit({status:"confirmed",section:d.section,aliases:d.aliases,topic:d.topic,statement:d.statement,supersedes:d.id})}>更正并替代</button>}
            <button className="link" disabled={busy||!d.enabled&&(!ready||!!d.stale)} onClick={()=>mutate({op:"toggle",id:d.id,enabled:!d.enabled})}>{d.enabled?"停用":"启用"}</button>
            <button className="link danger" disabled={busy} onClick={()=>{deleting(d);alsoExclude(false);}}>删除…</button>
          </div>}
        </article>;
      })}
    </div>
  </>;
}

export function PrivateHistoryList({project,tick=0,canReview=false}:{project?:string;tick?:number;canReview?:boolean}) {
  const [data,set]=useState<HistoryView>();
  const [message,fail]=useState("");
  const [busy,pending]=useState(false);
  const [generation,refresh]=useState(0);
  useEffect(()=>{
    let good=true;
    void api.memoryHistory(project).then(r=>{if(good)set(r);}).catch(e=>{if(good)fail(reason(e));});
    return ()=>{good=false;};
  },[project,generation,tick]);
  async function apply(id:string,key:string,include:boolean) {
    if(!data||busy)return;
    pending(true);fail("");
    try {
      await api.includeHistory(data.owner,id,key,include,project);
      refresh(n=>n+1);
    } catch(e){fail(reason(e));}
    finally {pending(false);}
  }
  const enabled=data?.enabled&&data.history;
  return <div className="memory-history" data-testid="history-list">
    {message&&<p role="alert">{message}</p>}
    {data && <>
      <p>{enabled?"仅同一连接，纳入时只选择已完成的提问和最终回复。新消息需重新纳入。":"引用已关闭，可在「设置 → 记忆」允许引用对话历史。"}
        {project&&"自动引用还需授权当前连接使用整个项目。"}</p>
      <p>每个连接限 12 个对话，每个最多最近 200 条。超过 2 MiB 的会话、分叉或无记忆会话不参与。</p>
      {enabled&&canReview&&project&&data.owner&&<Review key={project+":"+data.owner} project={project} data={data} tick={tick+generation}/>}
      {!data.entries.length&&<p>暂无可纳入的对话。</p>}
      {data.entries.map(r=><div className="memory-history-row" key={r.key}>
        <div><strong>{r.title}</strong><p>{new Date(r.updatedAt).toLocaleString("zh-CN")} · {r.included?"已纳入 "+r.included+" 条":"未纳入"}</p></div>
        {!!r.included&&<button type="button" disabled={busy} className="link" onClick={()=>void apply(r.id,r.key,false)}>移出</button>}
        <button type="button" className="secondary" data-testid="include-history" disabled={busy||!enabled} onClick={()=>void apply(r.id,r.key,true)}>
          {r.included?"重新纳入":"纳入历史"}
        </button>
      </div>)}
    </>}
  </div>;
}

export function ConversationMemory({off,id,owner,live,fresh,fail}:{
  off?:boolean;id:string;owner:string;live:boolean;fresh:()=>Promise<void>;fail:(e:unknown)=>void;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const [disabled,setDisabled]=useState(false);
  async function perform(action:()=>Promise<void>) {
    setDisabled(true);
    try {await action();ref.current?.close();}
    catch(e){fail(e);ref.current?.close();}
    finally {setDisabled(false);}
  }
  return <>
    <button data-testid="conversation-memory" className="memory-trigger" title="本次记忆设置" onClick={()=>ref.current?.showModal()}>
      <Icon name="archive" size={15}/><span>{off?"记忆已关":"记忆"}</span>
    </button>
    <dialog className="conversation-memory" aria-label="当前会话的记忆" ref={ref}>
      <div><h3>{off?"此会话已关闭记忆":"当前会话的记忆"}</h3>
        <button className="icon-button" aria-label="返回会话" onClick={()=>ref.current?.close()}><Icon name="close"/></button></div>
      <p>关闭后，此会话不再查找或贡献跨对话记忆。聊天历史和独立授权的文件索引仍保留。已经发到远端的内容可能继续影响当前会话。</p>
      <p>也可新开一个无项目、无记忆的独立 Chat，仍有文件和命令工具。</p>
      <div className="library-buttons">
        {!off&&live&&<button className="secondary" data-testid="disable-memory" disabled={disabled}
          onClick={()=>void perform(()=>api.disableConversationMemory(id,owner))}>关闭本次记忆</button>}
        <button className="primary" data-testid="new-private-chat" disabled={disabled} onClick={()=>void perform(fresh)}>新开无记忆 Chat</button>
      </div>
    </dialog>
  </>;
}
