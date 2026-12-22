import { useLayoutEffect, useState } from "react";
import type { MemoryLine, MemoryState } from "../../../shared/memory-v2";
import type { Citation } from "../../../shared/projects";
import type { MemoryPanel } from "./LongTermMemory";
import { MemoryOriginals } from "./MemoryOriginals";

const kinds = {
  overview:"概览", topic:"专题", experience:"经验", preference:"个人偏好候选",
  recent:"近期工作", event:"事件", declaration:"用户声明",
} satisfies Record<MemoryLine["kind"],string>;
const states = {
  requirement:"用户要求", proposal:"提议", observation:"观察", success:"成功", failure:"失败",
  unverified:"待核实", superseded:"已被替代",
} satisfies Record<MemoryState,string>;
const filters = { all:"全部", overview:"概览", topic:"专题", experience:"经验", timeline:"时间线", review:"待复核", versions:"历史版本" };
const when = (time:number) => new Date(time).toLocaleString("zh-CN", { dateStyle:"medium", timeStyle:"short" });
function basisDate(time:NonNullable<MemoryLine["basisTime"]>){
  const label={recorded:"依据记录",observed:"文件观察",mixed:"消息记录与文件观察"}[time.kind];
  const first=when(time.first),last=when(time.last);
  return label+" "+first+(first===last?"":" 至 "+last);
}
const isPage = (row:MemoryLine) => ["overview","topic","experience","preference"].includes(row.kind);
type Props = MemoryPanel & {
  owner:string; project:string; focus?:string; openFile:(citation:Citation)=>void;
  version?:number; memorySource?:true; onSessionOpen?:()=>void; jump:boolean; consumed:()=>void;
  query:string; search:(query:string)=>void;
  /** 只显示待复核的记录，不显示筛选和搜索（记忆页「待确认」里用）。 */
  preset?:"review";
  /** 「全部」里不重复显示待复核的记录（它们已列在「待确认」）。 */
  skipReview?:boolean;
};
type Selection = { id:string; title:string; version?:number };

function Declaration({change, id, cancel}: Pick<MemoryPanel,"change"> & {id?:string; cancel:()=>void}) {
  const [value, set] = useState("");
  const text = value.trim();
  return <div className="lt-editor">
    <label>{id ? "更正后的完整说法" : "项目决定，其他获准的服务器也能使用"}
      <textarea data-testid="lt-statement" value={value} rows={3} maxLength={360}
        onChange={e => set(e.target.value)}/></label>
    {id && <p>更正后，旧记录和依赖同一来源的其他记忆将停止自动使用。请写明仍要沿用的内容。原始会话和文件保留。</p>}
    <div className="library-buttons">
      <button className="primary" disabled={!text} data-testid="lt-save-statement"
        onClick={() => change(id ? {op:"correct", id, text} : {op:"remember", text})}>{id ? "提交更正" : "记住这条"}</button>
      <button className="link" onClick={cancel}>取消</button>
    </div>
  </div>;
}

// No default value from the model or its evidence. Only the user's new, standalone wording can be shared.
function PreferenceEditor({change, id}:Pick<MemoryPanel,"change"> & {id?:string}) {
  const [value, set] = useState("");
  const [confirmed, confirm] = useState(false);
  const text = value.trim();
  return <div className="lt-editor">
    <label>独立的长期表达偏好
      <textarea data-testid="lt-preference-text" value={value} rows={2} maxLength={160} placeholder="仅支持常见语言、详略和排版偏好，最多 160 字"
        onChange={e => { set(e.target.value); confirm(false); }}/></label>
    <p>请用一行文字，不含项目名称、文件路径、私人信息、临时要求或操作授权。只共享这一句，获准的项目可能在其他服务器上。</p>
    <label><input data-testid="lt-consent" type="checkbox" checked={confirmed} disabled={!text}
      onChange={e => confirm(e.target.checked)}/>我同意在其他获准项目中使用这段偏好</label>
    <div className="library-buttons">
      <button data-testid="lt-promote" className="primary" disabled={!text || !confirmed || /[\r\n]/u.test(text)}
        onClick={() => change({op:"promote", ...(id ? {id} : {}), text})}>确认加入个人偏好…</button>
    </div>
  </div>;
}

export function PersonalPreferences({view, change, permissions}: MemoryPanel & {permissions:()=>void}) {
  if (view.folder || !view.policy.share) return <p>{view.folder ?
    "只授权了子文件夹时，不使用从项目确认的个人偏好。" : "打开上面的「从项目确认的个人偏好」并确认更改后，才能查看和管理。"}</p>;
  return <>
    <h3>已确认的个人偏好 · {view.preferences.length} / 6</h3>
    <p>只在打开了「整理好的记忆」「表达偏好」和「从项目确认的个人偏好」的项目对话里使用；你当次提的要求优先。</p>
    {!view.policy.read && <p className="lt-caution">本项目没有读取整理好的记忆。</p>}
    {!view.preferencesEnabled && <p className="lt-caution">本项目没有开启表达偏好，仍可移除已确认的偏好。
      <button className="link" onClick={permissions}>查看开关</button></p>}
    {view.preferences.map(p => <article key={p.id} data-testid="lt-preference">
      <div className="lt-text">{p.text}</div>
      <div className="library-buttons"><small>{when(p.at)}</small>
        <button className="link danger" data-testid="lt-remove-preference"
          onClick={() => change({op:"removePreference", id:p.id})}>从个人偏好移除…</button></div>
    </article>)}
    {view.preferencesEnabled && (view.preferences.length < 6 ? <PreferenceEditor change={change}/> : <p>已达到 6 条上限，移除旧偏好后可继续添加。</p>)}
  </>;
}

export function MemoryRecords({view, change, owner, project, focus, version:requested, memorySource, openFile, onSessionOpen, jump, consumed, query, search, preset, skipReview}: Props) {
  const [filter, choose] = useState<keyof typeof filters>(preset ?? "all");
  const [input, setInput] = useState(query);
  const [edit, start] = useState<string>();
  const canWrite = view.policy.contribute && !view.folder;
  const canShare = view.preferencesEnabled && view.policy.share && !view.folder;
  const rows = view.rows.filter(r => !view.folder || !["declaration","preference"].includes(r.kind));
  const linked = rows.filter(r => r.id === focus && (requested === undefined || isPage(r) && r.version === requested));
  const old = memorySource || requested === undefined ? undefined : view.versions.find(v => v.id === focus && v.version === requested);
  // The original source can outlive its recent-work entry. Only an explicit source
  // pointer may use this route. The main process revalidates the exact original.
  const source = focus && requested === undefined && /^[a-f0-9]{64}$/.test(focus) ? {id:focus,title:"记忆来源"} : undefined;
  const target:Selection | undefined = memorySource ? source : linked.length === 1 ?
    {id:linked[0].id,title:linked[0].title,version:isPage(linked[0]) ? linked[0].version : undefined} : old;
  const [selection, inspect] = useState<Selection | undefined>(() => jump ? target : undefined);
  useLayoutEffect(() => { if (jump) consumed(); }, [jump, consumed]);
  const reviews = rows.filter(r => r.review);
  const events = new Map(rows.filter(r => !r.review && !r.replaced && r.state !== "superseded" &&
    (r.kind === "event" || r.kind === "declaration")).map(r => [r.id, r]));
  const latest = new Map<string,number>();
  for (const r of rows) latest.set(r.id, Math.max(latest.get(r.id) ?? 0, r.version));
  const visible = rows.filter(r => !(skipReview && r.review && filter !== "review")).filter(r => filter === "all" || filter === r.kind ||
    filter === "timeline" && !isPage(r) || filter === "review" && r.review);
  // A linked answer selects its own record; the rest remain accessible, including all disputed versions.
  visible.sort((a,b) => (filter === "all" ? Number(b.id === focus) - Number(a.id === focus) : 0) ||
    b.at - a.at || b.version - a.version);
  return <>
    {!preset && <div className="lt-filter">
      <label>查看
        <select data-testid="lt-filter" value={filter} onChange={e => {
          choose(e.target.value as keyof typeof filters); start(undefined);
        }}>
          {(Object.keys(filters) as (keyof typeof filters)[]).map(k =>
            <option key={k} value={k}>{filters[k]}{k === "review" ? " (" + reviews.length + ")" : ""}</option>)}
        </select>
      </label>
      <div className="lt-search">
        <input type="search" inputMode="search" autoComplete="off" maxLength={160} data-testid="lt-query"
          aria-label="搜索当前项目记忆" placeholder="关键词或编号" value={input}
          onChange={e => setInput(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {e.preventDefault(); search(input);}
          }}/>
        <button type="button" data-testid="lt-search" className="link" onClick={() => search(input)}>搜索</button>
        {query && <button type="button" data-testid="lt-clear-search" className="link" onClick={() => search("")}>清除</button>}
      </div>
      {!!reviews.length && filter !== "review" && !skipReview && <button className="link" data-testid="lt-review"
        onClick={() => { choose("review"); start(undefined); }}>{reviews.length} 条待复核</button>}
    </div>}
    {view.partial && <p className="lt-caution">只显示当前能核对的部分记录。</p>}
    {focus && filter === "all" && !target && <p>原引用无法唯一定位，请重新核对版本和依据。</p>}
    {old && filter === "all" && <p>来自历史第 {old.version} 版，下方显示当前记录。</p>}
    {filter === "versions" ? <>
      {!view.versions.length && <p>当前没有可回查的历史版本。</p>}
      {view.versions.map(old => {
        const current = rows.find(r => r.id === old.id && !r.review);
        const review = reviews.some(r => r.id === old.id);
        return <article data-testid="lt-version" key={old.id + ":" + old.version}>
          <h3>{old.title}</h3>
          <small>第 {old.version} 版 · 整理于 {when(old.at)}{old.basisTime&&" · "+basisDate(old.basisTime)}</small>
          {old.text && <div className="lt-text">{old.text}</div>}
          {current && <details><summary>对照当前第 {current.version} 版</summary><div className="lt-text">{current.text}</div></details>}
          {review && <p>请先处理此条记录的待复核版本。</p>}
          {current?.pendingRevision && <p className="lt-caution">恢复后，针对当前版本的待复核修订将失效。</p>}
          <div className="library-buttons">
            <button className="link" data-testid="lt-version-source" onClick={() => inspect(old)}>核对旧版依据</button>
            <button className="link" data-testid="lt-restore" disabled={review || !current || current.version === old.version}
              onClick={() => change({op:"restore",id:old.id,version:old.version})}>核对并恢复为新版本…</button>
          </div>
        </article>;
      })}
    </> : <>
      {!visible.length && !preset && <p>{query ? "当前范围没有找到可核对的匹配记录。" : filter === "all" ?
        "还没有自动整理的记忆。可在「记忆设置」开启自动整理，或从以前的对话导入。" : "此分类暂无记录。"}</p>}
      {visible.map(row => {
        const {id, version, kind, review, replaced} = row;
        const page = isPage(row), candidate = kind === "preference";
        // ID-based changes target the newest revision only. Do not edit an older active
        // version while a newer proposal for this same ID is awaiting review.
        const newest = latest.get(id) === version;
        const editing = edit === id && newest;
        const title = row.title || kinds[kind];
        const related = page && row.pendingRevision && !review ? row.revisionEvents?.map(key => events.get(key))
          .filter((event):event is MemoryLine => !!event) : undefined;
        const links = related?.map((event, i) => <div key={event.id}>
          <div className="lt-meta">
            <b>关联记录</b><span>{states[event.state]}</span>
            {event.basisTime && <span>{basisDate(event.basisTime)}</span>}
            <button className="link" data-testid="lt-revision-original" aria-label={"核对第 " + (i+1) + " 条关联记录的原文"}
              onClick={() => inspect({id:event.id, title:event.title})}>核对关联原文</button>
          </div>
          <div className="lt-text">{event.text}</div>
        </div>);
        return <article key={id + ":" + version} data-testid="lt-row" className={id === focus ? "lt-linked" : undefined}>
          <div className="lt-meta">
            <b>{kinds[kind]}</b><span>{replaced ? states.superseded : states[row.state]}</span>
            {row.conflict && <span className="lt-caution">有冲突</span>}
            {review && <span className="lt-caution">{row.staleRevision?"原版本已变，修订失效":"待复核"}</span>}
            {row.pendingRevision && <span className="lt-caution">有修订待复核</span>}
            {row.organization&&<span>{row.organization==="pending"?"待整理":"仅时间线"}</span>}
            {page && <><span>第 {version} 版</span><span>整理于 {when(row.at)}</span></>}
            {row.basisTime?<span>{basisDate(row.basisTime)}</span>:!page&&<span>{when(row.at)}</span>}
          </div>
          {row.title && row.title !== kinds[kind] && <h3>{row.title}</h3>}
          <div className="lt-text">{row.text}</div>
          <div className="library-buttons">
            <button data-testid="lt-original" className="link" onClick={() => inspect({id, title, version:page ? version : undefined})}>核对依据</button>
            {newest && !replaced && !candidate && review && !row.staleRevision && <button className="link" data-testid="lt-accept"
              onClick={() => change({op:"accept",id})}>复核通过…</button>}
            {newest && !replaced && !candidate && canWrite && <button className="link" data-testid="lt-correct"
              onClick={() => start(editing ? undefined : id)}>更正</button>}
            {newest && <button className="link danger" data-testid="lt-forget"
              onClick={() => change({op:"forget",id})}>忘记相关记忆…</button>}
          </div>
          {editing && !candidate && <Declaration change={change} id={id} cancel={() => start(undefined)}/>}
          {links && links.length > 1 ? <details><summary>查看待复核修订的 {links.length} 条关联记录</summary>{links}</details> : links}
          {newest && !replaced && candidate && (row.conflict ? <p>候选存在冲突，不能跨项目共享。</p> : canShare && view.preferences.length < 6 ?
            <details><summary>撰写独立的个人偏好</summary><PreferenceEditor change={change} id={id}/></details> :
            <p>候选不会自动共享。需要打开「从项目确认的个人偏好」和「表达偏好」，并且已确认的不到 6 条。</p>)}
        </article>;
      })}
    </>}
    {selection && <MemoryOriginals {...selection} owner={owner} project={project}
      openFile={openFile} onSessionOpen={onSessionOpen} close={() => inspect(undefined)}/>}
  </>;
}
