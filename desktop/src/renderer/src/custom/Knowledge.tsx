import { briefLabels } from "../../../shared/knowledge";
import { useContext, useEffect, useRef, useState } from "react";
import type {PersonalProfile, HistoryView,DecisionInput,DecisionView,Decisions,DecisionOperation,MemorySettings,MemoryOptions } from "../../../shared/knowledge";
import type { Citation,Project } from "../../../shared/projects";
import { SettingsSave, SettingsToggle } from "../SettingsToggle";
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
/** 设置 → 记忆. `onPersonal` opens 设置 → 个性化 (个人指令). */
export function MemoryPreferences({project,onPersonal}:{project?:string;onPersonal?:()=>void}) {
  const saver=useContext(SettingsSave);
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
    const run=api.saveMemorySettings(revision,{...opts,...patch},project,use??projectPreferences,projectOverview)
      .then(()=>api.memorySettings(project));
    try {
      // In the settings dialog the footer shows the save and its error; elsewhere the error stays here.
      set(await (saver?saver.track(run,"记忆设置"):run));
    } catch(e){if(!saver)fail(reason(e));reset(n=>n+1);}
    finally {pending(false);}
  }
  const personal=onPersonal?<button type="button" className="link inline" onClick={onPersonal}>「个性化」</button>:"「个性化」";
  return <div className="memory-options">
    {error && <p role="alert">{error}</p>}
    {s && (project ? <>
      <label><input type="checkbox" checked={s.projectPreferences} data-testid="inherit-preferences" disabled={busy}
        onChange={e=>void change({},e.target.checked)}/> 沿用「设置 → 记忆」中的表达偏好</label>
      {!s.enabled&&<p>全局记忆已关闭，本项目不会自动召回。</p>}
    </> : <>
      <p className="memory-intro" data-testid="memory-intro">「个人记忆」写关于你的事实和习惯；「表达偏好」管回答的语言、详略、排版；「个人指令」在{personal}里，是每次都会带上的固定要求；「从项目确认的个人偏好」在各项目的记忆设置里管理。</p>
      <SettingsToggle label="全局记忆" testId="use-memory" checked={s.enabled} disabled={busy}
        onChange={enabled=>void change({enabled})}
        hint="关掉后，所有对话和项目都不使用记忆。"/>
      <PersonalEditor open locked={!s.enabled}/>
      <h3>表达偏好</h3>
      <p>只发送选了的项。你在对话里当次提的要求优先，项目可以单独关掉。</p>
      <div className="memory-menu">{preferences.map(([key,label,choices])=><label key={key}>{label}
        <select data-testid={"prefer-"+key} disabled={busy} value={s.preferences[key]??""} onChange={e=>{
          const prefs={...s.preferences},value=e.target.value;
          if(value)Object.assign(prefs,{[key]:value});else delete prefs[key];
          void change({preferences:prefs});
        }}><option value="">不指定</option>{choices.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
      </label>)}</div>
      <h3>参考的对话</h3>
      <SettingsToggle label="参考的对话" testId="use-history" checked={s.history} disabled={busy||!s.enabled}
        onChange={history=>void change({history})}
        hint="关掉后，所有对话都不再参考旧对话；已选的会保留。"/>
      <PrivateHistoryList key={String(s.revision)}/>
      <p>项目里的对话在「项目 → 记忆 → 参考的对话」里单独选。每台服务器只列出自己的对话。</p>
      <SettingsToggle label="从参考的对话里挑原话（实验）" testId="use-extract" checked={s.extract} disabled={busy||!s.enabled||!s.history}
        onChange={extract=>void change({extract,...(!extract?{background:false}:{})})}
        hint="在本机运行、不调用模型，对所有项目生效；挑出的原话会出现在项目「记忆 → 待确认」里，由你逐条决定。"/>
      <SettingsToggle label="空闲时自动挑" testId="use-background" checked={s.background} disabled={busy||!s.enabled||!s.history||!s.extract}
        onChange={background=>void change({background})}
        hint="项目里新设了参考的对话后，在电脑接电且空闲时自动挑；挑出的原话在退出应用时清空。"/>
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
    <h3>{external?"添加外部资料指引":replaces?"更正并替代决定":draft.citation?"从原文保存决定":"添加项目决定"}</h3>
    <p>「{p.name}」获准的服务器可以使用这段文字。{draft.citation?"原文变化时会暂停引用。":"原对话不会一起共享。"}</p>
    {replaces&&<div className="replaces">
      <p>将替代　{replaces.statement}</p>
      {!draft.citation&&<p>更正会作为新的一条保存，不沿用旧原文。只授权了子文件夹的服务器收不到这条。</p>}
      {p.formats.length>0&&<button type="button" className="link" data-testid="choose-basis" disabled={!ready||busy}
        onClick={chooseBasis}>{draft.citation?"重新选择原文":"为更正选择新依据"}</button>}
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
    {items.length>3&&<div className="library-buttons">
      <input className="decision-search" value={query} onChange={e=>search(e.target.value)} placeholder="按内容查找决定" aria-label="按内容查找决定"/>
    </div>}
    {error&&<p role="alert">{error}</p>}
    <div className="decision-list" data-testid="decisions">
      {!items.length&&<p>{value?"还没有决定。点「记一条」告诉项目一件事。":"正在核对依据…"}</p>}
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
          <p>{d.asOf?d.asOf+(d.kind==="external"?" 核验":" 原文")+" · ":""}{new Date(d.recordedAt).toLocaleString("zh-CN")} 记下</p>
          {d.support?<button className="link" disabled={!!d.stale||busy} onClick={()=>view(d.support!.citation)}>
            <Icon name="folder" size={13}/> {d.support.name} · {d.support.locator}</button>:<p>{d.kind==="external"?"外部资料指引，实时状态未核验":"你记下的"}</p>}
          {remove?.id===d.id ? <div className="forget-confirm">
            <p>删除这条决定和由它整理出的记录。已经发出的内容无法收回。</p>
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
  // Limits are only mentioned near them: at most 12 referenced conversations per server.
  const chosen=data?.entries.filter(r=>r.included).length??0;
  return <div className="memory-history" data-testid="history-list">
    {message&&<p role="alert">{message}</p>}
    {data && <>
      <p data-testid="history-purpose">{!enabled?(project?"「参考的对话」已关闭，可在「设置 → 记忆」打开。":"「参考的对话」已关闭，打开上面的开关后才能设为参考。")
        :(project?"设为参考后，本项目的对话可以查找其中已完成的提问和最终回复；需要项目记忆的发送范围是「摘要＋按需查询」。"
          :"设为参考后，之后的对话可以查找其中已完成的提问和最终回复；对话有新消息时点「更新」。")}</p>
      {enabled&&chosen>=10&&<p role="status">已设 {chosen} 个参考的对话，最多 12 个。</p>}
      {enabled&&canReview&&project&&data.owner&&<Review key={project+":"+data.owner} project={project} data={data} tick={tick+generation}/>}
      {!data.entries.length&&<p>还没有可以设为参考的对话。</p>}
      {data.entries.map(r=><div className="memory-history-row" key={r.key}>
        <div><strong>{r.title}</strong><p>{new Date(r.updatedAt).toLocaleString("zh-CN")} · {r.included?"已设为参考 · "+r.included+" 条":"未设为参考"}</p></div>
        {!!r.included&&<button type="button" disabled={busy} className="link" onClick={()=>void apply(r.id,r.key,false)}>取消参考</button>}
        <button type="button" className="secondary" data-testid="include-history" disabled={busy||!enabled} onClick={()=>void apply(r.id,r.key,true)}>
          {r.included?"更新":"设为参考"}
        </button>
      </div>)}
    </>}
  </div>;
}

/**
 * 本会话的记忆：标题栏「记忆」按钮下方的浮层（不是居中弹窗）。
 * 关闭本次记忆是单向操作（本会话不能再开启），所以是按钮而不是开关。个人记忆编辑器留在这里，
 * 因为「从本次对话提炼候选」只在会话里可用；设置页里是同一个编辑器的全局版本。
 */
export function ConversationMemory({off,id,owner,live,fresh,fail,project,scope,active,global=true,manage,settings}:{
  off?:boolean;id:string;owner:string;live:boolean;fresh:()=>Promise<void>;fail:(e:unknown)=>void;
  /** 项目名、项目记忆状态的一句话（与标题栏、位置详情同一份）、是否真的生效、全局记忆是否打开；管理入口。 */
  project?:string;scope?:string;active?:boolean;global?:boolean;manage?:()=>void;settings?:()=>void;
}) {
  const ref=useRef<HTMLDivElement>(null);
  const [disabled,setDisabled]=useState(false);
  const hide=()=>ref.current?.hidePopover();
  async function perform(action:()=>Promise<void>) {
    setDisabled(true);
    try {await action();hide();}
    catch(e){fail(e);hide();}
    finally {setDisabled(false);}
  }
  return <>
    <button data-testid="conversation-memory" className="memory-trigger" title="本会话的记忆" popoverTarget="conversation-memory-pop">
      <Icon name="memory" size={15}/><span>{off?"记忆已关":"记忆"}</span>
    </button>
    <div popover="auto" id="conversation-memory-pop" className="memory-pop" ref={ref} aria-label="本会话的记忆" data-testid="conversation-memory-panel">
      <header><Icon name="memory" size={16}/><strong>本会话的记忆</strong>
        {(()=>{
          // 只在真正生效时显示绿色「正在使用」；否则说清哪里没生效，原因写在下一行。
          const [state,on]=off?["本次不用记忆",false]:!global?["全局记忆已关闭",false]:project&&!active?["项目记忆未生效",false]:["正在使用",true];
          return <span className={on?"memory-state":"memory-state off"}>{state}</span>;
        })()}</header>
      <div className="memory-pop-rows">
        <div className="memory-pop-row"><Icon name="folder" size={15}/><span>{project?<>项目记忆 · {project}</>:"未关联项目"}<small>{project?scope||"项目记忆未开启":"从项目开始对话，才会用到项目记忆"}</small></span></div>
        {!off&&live&&<PersonalEditor key={id} session={id}/>}
      </div>
      {!off&&live&&<div className="memory-pop-off">
        <p>关闭后，本次对话不再使用或记下记忆，而且不能再打开。聊天记录保留；已经发出的内容可能继续影响本次对话。</p>
        <button className="secondary" data-testid="disable-memory" disabled={disabled}
          onClick={()=>void perform(()=>api.disableConversationMemory(id,owner))}>关闭本次记忆</button>
      </div>}
      <div className="memory-pop-links">
        {manage&&<button onClick={()=>{hide();manage();}}><Icon name="folder" size={15}/>管理项目记忆</button>}
        {settings&&<button onClick={()=>{hide();settings();}}><Icon name="settings" size={15}/>个人记忆与表达偏好</button>}
        <button data-testid="new-private-chat" disabled={disabled} onClick={()=>void perform(fresh)}><Icon name="plus" size={15}/>新开无记忆对话</button>
      </div>
    </div>
  </>;
}

const lines=(text:string)=>text.split("\n").map(t=>t.trim()).filter(Boolean);
const same=(a:string,b:string)=>lines(a).join("\n")===lines(b).join("\n");
/** The server keeps at most 16 lines, 2 KiB in all; only mentioned when close. */
const MAX_LINES=16,MAX_SIZE=2048;

/**
 * 个人记忆 of the current server, in 设置 → 记忆 and in the conversation's memory popover. Every change is saved at once
 * (switches, 采用 / 丢弃 / 加入 / 移除); the text when the field loses focus or about 1 second after typing stops.
 * A failed save puts back the last saved switches and candidates and shows the error; typed text stays in the field.
 */
function PersonalEditor({session,open=false,locked=false}:{session?:string;open?:boolean;locked?:boolean}){
  const saver=useContext(SettingsSave);
  const [profile,set]=useState<PersonalProfile>();
  const [text,setText]=useState("");
  const [server,setServer]=useState("");
  const [loadError,setLoadError]=useState("");
  const [error,setError]=useState("");
  const [message,report]=useState("");
  const [saving,setSaving]=useState(0);
  const [saved,setSaved]=useState(false);
  const [busy,pending]=useState(false);
  const [options,suggest]=useState<string[]>([]);
  // confirmed: the profile the server last returned; stored: the text it holds; draft: what the field shows.
  const confirmed=useRef<PersonalProfile|undefined>(undefined);
  const stored=useRef(""),draft=useRef(""),focused=useRef(false);
  const queue=useRef<Promise<unknown>>(Promise.resolve());
  const inflight=useRef(0);
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  useEffect(()=>{
    let active=true;
    if(api.personalMemory)void api.personalMemory().then(p=>{
      if(!active)return;
      confirmed.current=p;set(p);
      const t=p.items.join("\n");stored.current=draft.current=t;setText(t);
    }).catch(e=>{if(active)setLoadError(reason(e));});
    void api.getSettings().then(s=>{if(active)setServer(s.connections?.find(c=>c.id===s.selectedConnectionId)?.name??"");}).catch(()=>{});
    return ()=>{active=false;};
  },[session]);

  /**
   * Saves one change on top of the last saved profile, one save after another. The lines always come from the field.
   * `textOnly` skips the request when the text has not changed.
   */
  function persist(fields:(p:PersonalProfile)=>Partial<PersonalProfile>,{textOnly=false,undo}:{textOnly?:boolean;undo?:()=>void}={}):Promise<boolean>{
    if(!textOnly)set(prev=>prev&&{...prev,...fields(prev)});
    let sent="";
    const run=queue.current.then(async()=>{
      const base=confirmed.current;
      if(!base||textOnly&&same(draft.current,stored.current))return undefined;
      sent=draft.current;
      const result=await api.personalMemory({...base,...fields(base),items:lines(sent)});
      confirmed.current=result;stored.current=sent;
      return result;
    });
    queue.current=run.catch(()=>{});
    inflight.current++;setSaving(n=>n+1);setError("");setSaved(false);
    return (saver?saver.track(run,"个人记忆"):run).then(result=>{
      if(!result)return true;
      // Keep the field as typed while it has focus or changed meanwhile; otherwise show the saved lines.
      if(!focused.current&&draft.current===sent){const t=result.items.join("\n");stored.current=draft.current=t;setText(t);}
      if(inflight.current===1)set(result);
      setSaved(true);
      return true;
    },e=>{
      if(confirmed.current)set(confirmed.current);
      undo?.();
      if(!saver)setError("没有保存："+reason(e));
      return false;
    }).finally(()=>{inflight.current--;setSaving(n=>n-1);});
  }
  function saveText(){
    clearTimeout(timer.current);
    if(inflight.current===0&&same(draft.current,stored.current))return Promise.resolve(true);
    return persist(()=>({}),{textOnly:true});
  }
  /** Adds or removes a line in the field, saves it with `fields`, and takes the line back out if saving fails. */
  function edit(next:string,fields:(p:PersonalProfile)=>Partial<PersonalProfile>=()=>({})){
    clearTimeout(timer.current);
    const before=draft.current;
    draft.current=next;setText(next);
    return persist(fields,{undo:()=>{if(draft.current===next){draft.current=before;setText(before);}}});
  }
  const latest=useRef(saveText);
  latest.current=saveText;
  // The settings dialog saves the field before it closes; leaving this editor saves it too.
  useEffect(()=>saver?.flush(async()=>{const ok=await latest.current();await queue.current;return ok;}),[saver]);
  useEffect(()=>()=>{clearTimeout(timer.current);if(!same(draft.current,stored.current))void latest.current();},[]);

  if(!profile)return loadError?<p role="alert">{loadError}</p>:null;
  const p=profile;
  async function extract(){
    if(!session)return;
    pending(true);report("");
    try{
      const candidates=await api.suggestPersonal(session,p.scope);
      suggest(candidates);report(candidates.length?"点「加入」把需要的条目加进个人记忆。":"没有找到适合长期记住的内容。");
    }catch(e){report(reason(e));}
    finally{pending(false);}
  }
  const append=(t:string)=>(draft.current.trimEnd()?draft.current.trimEnd()+"\n":"")+t;
  const count=lines(text).length,size=new Blob([lines(text).join("\n")]).size;
  const limit=count>MAX_LINES?`最多 ${MAX_LINES} 条，现在有 ${count} 条，请删掉一些。`:size>MAX_SIZE?"内容超出上限，请精简。"
    :count>=MAX_LINES-2?`还能再写 ${MAX_LINES-count} 条。`:size>MAX_SIZE*.85?"快到上限了，请尽量精简。":"";
  const off=locked||busy;
  return <details className="personal-editor" open={open} data-testid="personal-memory">
    <summary><Icon name="right" size={13}/>个人记忆<span className="personal-state">{p.enabled?"已开启":"已关闭"}{p.pending?.length?" · "+p.pending.length+" 条待确认":""}</span></summary>
    <p data-testid="personal-server">当前服务器{server?"「"+server+"」":""}的个人记忆：关于你的事实和习惯，每行一条，删掉一行就会忘掉。</p>
    {locked&&<p role="status">全局记忆已关闭，个人记忆不会生效；打开全局记忆后才能修改。</p>}
    <SettingsToggle label="使用个人记忆" testId="personal-enabled" checked={p.enabled} disabled={off}
      onChange={enabled=>void persist(()=>({enabled}))} hint="开启后，这台服务器上的对话都会带上这些内容，项目里的约定优先。"/>
    <SettingsToggle label="用 Opus 自动整理" testId="personal-auto" checked={!!p.autoSince&&p.enabled} disabled={off||!p.enabled}
      onChange={on=>void persist(()=>({autoSince:on?Date.now():undefined}))} hint="开启后，Opus 每天最多整理 3 次；明确的偏好会自动加入，其余的需要你确认。"/>
    <textarea aria-label="个人记忆内容" rows={5} placeholder={"每行一条，例如：我用 macOS 和 zsh。"} disabled={locked} value={text}
      onFocus={()=>{focused.current=true;}}
      onBlur={()=>{focused.current=false;void saveText();}}
      onChange={e=>{
        draft.current=e.target.value;setText(e.target.value);
        clearTimeout(timer.current);timer.current=setTimeout(()=>void saveText(),1000);
      }}/>
    {limit&&<p className="personal-limit" role="status">{limit}</p>}
    {!!p.pending?.length&&<div className="personal-pending" data-testid="personal-pending">
      <h4>待确认</h4>
      {p.pending.map(t=><div className="personal-line" key={t}><span>{t}</span>
        <button type="button" className="link" disabled={off} onClick={()=>void edit(append(t),q=>({pending:q.pending?.filter(x=>x!==t)}))}>采用</button>
        <button type="button" className="link" disabled={off} onClick={()=>void persist(q=>({pending:q.pending?.filter(x=>x!==t)}))}>丢弃</button>
      </div>)}
    </div>}
    {session&&<div className="personal-extract">
      <p>会把本次对话里你最近的几条发言发给 Opus，消耗额度；找到的条目点「加入」后才会使用。</p>
      <button type="button" className="secondary" disabled={off} onClick={()=>void extract()}>用 Opus 提炼候选</button>
    </div>}
    {options.map(t=><div className="personal-line" key={t}><span>{t}</span>
      <button type="button" className="link" disabled={off||lines(text).includes(t)} onClick={()=>void edit(append(t))}>
        {lines(text).includes(t)?"已加入":"加入"}</button></div>)}
    {!!p.origins?.length&&<details className="personal-more"><summary><Icon name="right" size={13}/>从旧对话整理出的条目</summary>{p.origins.map(o=><div className="personal-line" key={o.text}>
      <span>{o.text} · {o.ids.length} 条原话</span>
      <button type="button" className="link" disabled={off} onClick={()=>{
        if(!confirm("从个人记忆中移除「"+o.text+"」？"))return;
        void edit(lines(draft.current).filter(t=>t!==o.text).join("\n"),q=>({pending:q.pending?.filter(t=>t!==o.text),origins:q.origins?.filter(x=>x.text!==o.text)}));
      }}>移除</button>
    </div>)}</details>}
    {p.autoSince&&p.learning&&<details className="personal-more" data-testid="personal-usage"><summary><Icon name="right" size={13}/>用量</summary>
      <p>等待整理 {p.learning.waiting} 条发言 · 近 24 小时自动整理 {p.learning.calls} / 3 次 · 在对话里让它记住 {p.learning.active??0} / 30 次
        {p.learning.last?" · 上次整理于 "+new Date(p.learning.last).toLocaleString("zh-CN"):""}
        {p.learning.retry>Date.now()?" · 正在整理或等待重试":""}</p>
    </details>}
    {message&&<p role="status">{message}</p>}
    {!saver&&(error?<p role="alert">{error}</p>:saving?<p role="status" className="personal-saved">正在保存…</p>:saved&&<p role="status" className="personal-saved">已保存</p>)}
  </details>;
}
