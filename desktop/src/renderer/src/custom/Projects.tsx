import { useCallback, useEffect, useRef, useState } from "react";
import { ProjectOverview } from "./ProjectOverview";
import { useProjectRead } from "./useProjectRead";
import { projectModel } from "../../../shared/project-model";
import { MemoryPreferences,PrivateHistoryList,ProjectDecisions,type DecisionDraft } from "./Knowledge";
import { Icon } from "../Icon";
import { formats, type Project, type AccessLevel, type Format, type Citation, type SourcePage, type Source, type SearchResult, type Match, type Reading } from "../../../shared/projects";
import type { Connection, Surface } from "../../../shared/types";

const api=window.heyclaude;
const friendly=(e:unknown)=>String((e as Error)?.message??e).replace(/^Error invoking remote method '[^']+': (Error: )?/,"");
const when=(n:number)=>new Date(n).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
const labels={ready:"已索引",partial:"部分覆盖",pending:"处理中",failed:"失败",skipped:"已跳过"};
export const accessLabel={local:"仅本机",excerpts:"允许摘录",full:"允许按需阅读"};
type StartProject=(project:Project,surface:Surface)=>void;
export type LibraryPage={project?:string;citation?:Citation;tab?:"sources"|"overview"|"settings"|"decisions"|"history";draft?:DecisionDraft;decision?:string};

export function useProjects(scope:string) {
  const [memoryEnabled,setMemoryEnabled]=useState<boolean>();
  const [records,setRecords]=useState<Project[]>([]);
  const [error,setError]=useState("");
  const [ticks,setTicks]=useState<Record<string,number>>({});
  const tick=(id="")=>(ticks[""]??0)+(id?ticks[id]??0:0);
  const [page,open]=useState<LibraryPage>();
  const pending=useRef(0);
  const load=useCallback(async()=>{
    const n=++pending.current;
    if(!api.projects) return;
    void api.memorySettings?.().then(v=>{if(n===pending.current)setMemoryEnabled(v.enabled);}).catch(()=>{});
    try {
      const list=await api.projects();
      if(n===pending.current){setRecords(list);setError("");}
    } catch(e) { if(n===pending.current){setRecords([]);setError(friendly(e));} }
  },[]);
  useEffect(()=>{
    open(undefined);
    setRecords([]);
    void load();
    let timer:ReturnType<typeof setTimeout>|undefined;
    if(!api.projects) return;
    const ids=new Set<string>();
    const off=api.onEvent(event=>{
      if(event.type!=="project_changed")return;
      ids.add(event.projectId);
      if(timer)return;
      timer=setTimeout(()=>{
        timer=undefined;
        const batch=[...ids];
        ids.clear();
        setTicks(previous=>{
          const next={...previous};
          for(const id of batch)next[id]=(next[id]??0)+1;
          return next;
        });
        void load();
      },220);
    });
    return ()=>{++pending.current;clearTimeout(timer);off?.();};
  },[scope,load]);
  return {records,open,page,load,tick,error,memoryEnabled};
}

type Library=ReturnType<typeof useProjects>;
export function ProjectLinks({library,open}:{library:Library;open:(id?:string)=>void}) {
  return <>
    <button data-testid="projects" onClick={()=>open()}><Icon name="folder" size={19}/>项目<kbd>{library.records.length || "+"}</kbd></button>
    {!!library.records.length && <div className="project-pins">{library.records.slice(0,4).map(p=>
      <button key={p.id} title={p.root} onClick={()=>open(p.id)}><i className={p.enabled&&!p.unavailable?"":"paused"}/><span>{p.name}</span></button>)}</div>}
  </>;
}

export function ProjectLibrary({library,owner,start,canQuote,currentProject}:{currentProject?:string;library:Library;owner?:Connection;start:StartProject;canQuote:boolean}) {
  const ref=useRef<HTMLDialogElement>(null);
  const {page,records,open,error:registrationError}=library;
  const [model,setModel]=useState<{installed:boolean;present:boolean}>();
  const loadModel=()=>void api.projectModelInfo?.().then(setModel).catch(()=>setModel(undefined));
  useEffect(()=>{loadModel();},[library.tick()]);
  const [selection,setSelection]=useState(page?.project);
  // A prefilled answer is an initial value only. Keep each project's edits until dismissed or saved.
  const [drafts,setDrafts]=useState<Record<string,DecisionDraft|undefined>>(()=>
    page?.project&&page.draft?{[page.project]:page.draft}:{});
  const [newFolder,setNewFolder]=useState<{root:string;ticket:string}>();
  const [name,setName]=useState("");
  const [kinds,setKinds]=useState<Format[]>([...formats]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const project=records.find(p=>p.id===selection)??(!selection?records[0]:undefined);
  useEffect(()=>{
    const element=ref.current!;
    element.showModal();
    return ()=>element.close();
  },[]);
  async function act(action:()=>Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); await library.load(); }
    catch(e){ setError(friendly(e)); }
    finally {setBusy(false);loadModel();}
  }
  function pick() {
    void act(async()=>{
      const result=await api.pickProject();
      if(result){
        setName(result.root.split(/[\\/]/).pop()??"");
        setKinds([...formats]);
        setNewFolder(result);
      }
    });
  }
  const choose=(id?:string)=>{setSelection(id);setNewFolder(undefined);setError("");};
  return <dialog ref={ref} className="library" aria-label="项目资料" data-testid="project-library" onCancel={()=>open(undefined)}
    onMouseDown={e=>{ if(e.target===e.currentTarget) open(undefined); }}>
    <div className="library-body">
      <aside>
        <h2>项目</h2>
        <button className="secondary add-project" data-testid="add-project" disabled={busy || !!registrationError} onClick={pick}><Icon name="plus" size={15}/>新建项目</button>
        <div className="library-list">{records.map(p=><button key={p.id} aria-current={!newFolder && p.id===project?.id} title={p.root}
          onClick={()=>choose(p.id)}><Icon name="folder" size={16}/><span>{p.name}</span></button>)}</div>
        {model && <details className="library-model">
          <summary>本地语义模型 · {model.installed?"已导入":model.present?"待处理":"未安装"}</summary>
          <p>多语 E5 small · 约 129 MiB。原模型 MIT。权重由 Xenova 转换，只导入校验通过的本地副本。</p>
          <details><summary>核验文件</summary>
            {projectModel.files.map(f=><p key={f.name}>{f.name}<br/>SHA-256<br/>{f.hash}</p>)}
          </details>
          {model.present ? <button className="link" data-testid="delete-model" disabled={busy}
            onClick={()=>{if(confirm("移除本应用的模型副本？使用语义检索的项目将重建本机索引并撤销发送许可。"))void act(()=>api.deleteProjectModel());}}>移除模型…</button>
            : <button className="link" disabled={busy} data-testid="install-model" onClick={()=>void act(()=>api.installProjectModel())}>导入模型文件夹…</button>}
        </details>}
      </aside>
      <section className="library-pane">
        <button data-testid="close-projects" aria-label="关闭项目" className="icon-button library-close" onClick={()=>open(undefined)}><Icon name="close"/></button>
        {(registrationError||error) && <div role="alert" className="library-error">{registrationError||error}</div>}
        {newFolder ? <form className="library-form" onSubmit={e=>{
          e.preventDefault();
          void act(async()=>choose(await api.createProject(newFolder.ticket,name,kinds)));
        }}>
          <h2>添加到本机项目</h2>
          <label>项目名称<input value={name} maxLength={96} onChange={e=>setName(e.target.value)}/></label>
          <p className="library-path">{newFolder.root}</p>
          <fieldset><legend>可索引的正文</legend>{formats.map(kind=><label key={kind}>
            <input type="checkbox" checked={kinds.includes(kind)} onChange={e=>setKinds(e.target.checked?[...kinds,kind]:kinds.filter(k=>k!==kind))}/>{kind.toUpperCase()}
          </label>)}</fieldset>
          <p>包含子文件夹。默认跳过隐藏目录、凭据、链接、构建缓存、指令文件和不可核验的文档内容。选定范围内的其他私密文件请先移出。</p>
          <p>索引保存在此电脑。发送给服务器或允许模型按需查阅需另外授权。</p>
          <div className="library-buttons"><button type="button" className="secondary" onClick={()=>setNewFolder(undefined)}>取消</button>
            <button className="primary" data-testid="confirm-project" disabled={!kinds.length||!name.trim()||busy}>开始本机索引</button></div>
        </form> : project ? <ProjectDetails installed={!!model?.installed} key={project.id} p={project} library={library} start={start} owner={owner}
          draft={drafts[project.id]} edit={draft=>setDrafts(previous=>({...previous,[project.id]:draft}))}
          act={act} busy={busy} canQuote={canQuote&&(!currentProject||currentProject===project.id)} removed={()=>choose(project.id)} /> :
          selection ? <div className="library-empty" data-testid="missing-project"><Icon name="folder" size={38}/>
            <h2>原项目不可用</h2><p>请检查项目登记，或从左侧选择其他项目。<br/>原对话和草稿不会转到其他项目。</p>
            <button className="secondary" onClick={()=>open(undefined)}>返回对话</button></div> :
          <div className="library-empty"><Icon name="folder" size={38}/><h2>把一组资料放进项目</h2>
            <p>选择一个文件夹，之后就能在不同对话里搜索、核对原文。<br/>新 Chat 仍使用自己的文件夹。</p>
            <button disabled={busy||!!registrationError} className="primary" onClick={pick}>选择资料文件夹</button></div>}
      </section>
    </div>
  </dialog>;
}

function ProjectDetails({installed,p,library,start,act,busy,removed,owner,canQuote,draft,edit}:{
  draft?:DecisionDraft;edit:(value?:DecisionDraft)=>void;
  installed:boolean;p:Project;library:Library;start:StartProject;owner?:Connection;busy:boolean;canQuote:boolean;
  act:(fn:()=>Promise<unknown>)=>Promise<void>;removed:()=>void;
}) {
  const initial=library.page?.project===p.id?library.page:undefined;
  const live=useRef(false);
  useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  const [record,focusRecord]=useState(initial?.decision);
  const [tab,setTab]=useState(draft?"decisions":initial?.tab??"sources");
  const [subset,setSubset]=useState(!!p.accessFolder);
  useEffect(()=>setSubset(!!p.accessFolder),[p.id,p.accessFolder,owner?.id]);
  const [offset,setOffset]=useState(0);
  const [query,setQuery]=useState("");
  const [listing,setListing]=useState<SourcePage>();
  const [result,setResult]=useState<SearchResult>();
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  const [focus,setFocus]=useState<Citation|undefined>(initial?.citation);
  const [reading,setReading]=useState<Reading>();
  const [refresh,force]=useState(0);
  const canRead=p.enabled && !p.unavailable;
  const n=20;
  const trimmed=query.trim();
  const tick=library.tick(p.id);
  useEffect(()=>{setReading(undefined);},[focus,p.id,canRead]);
  useProjectRead([canRead,p.id,offset,trimmed,refresh],tick,trimmed?130:0,async active=>{
    if(!canRead) {setListing(undefined);setResult(undefined);setReading(undefined);return;}
    try {
      const [list,matches]=await Promise.all([api.projectSources(p.id,offset,n),
        trimmed ? api.projectSearch(p.id,trimmed,30) : undefined]);
      if(!active()) return;
      if(offset>0&&offset>=list.total) setOffset(Math.max(0,Math.ceil(list.total/n)-1)*n);
      setListing(list);setResult(matches);setError("");
    } catch(e){if(active()){setError(friendly(e));setResult(undefined);setListing(undefined);}}
  });
  useProjectRead([focus,p.id,canRead,refresh],tick,0,async active=>{
    if(!focus || !canRead)return;
    try {
      const value=await api.projectRead(p.id,focus,12);
      if(active()){setReading(value);setNotice("");}
    } catch {
      if(active()){setReading(undefined);setNotice("原文已变化或不可访问。请重新搜索，旧引用不会跳到新版本。");}
    }
  });
  const coverage=listing?.coverage;
  const progress=coverage?.semantic;
  const semantics=p.semantic&&canRead?(progress?.state==="failed"?"语义不可用 · 已回退词法":
    progress?.state==="limited"?"部分语义覆盖 · 达到上限":progress?.state==="ready"?"本地语义就绪":
    "正在准备语义 "+(progress?.done??0)+"/"+(progress?.total??0)):"";
  const retry=()=>void act(async()=>{await api.refreshProject(p.id);force(v=>v+1);});
  const configure=(patch:Parameters<typeof api.configureProject>[1])=>void act(async()=>{
    setResult(undefined);setListing(undefined);setReading(undefined);setFocus(undefined);
    await api.configureProject(p.id,patch);
    if(patch==="remove") removed(); else force(v=>v+1);
  });
  const choose=(s:Source,part=0,through?:number)=>{setNotice("");setFocus({id:s.id,version:s.version,part,through});};
  function quote(item:Reading,part:number) {
    void act(async()=>{
      const dialog=document.querySelector(".library[open]");
      const input=document.querySelector('[data-testid="composer-input"]');
      const limit=focus?.part===part&&focus.through===part+1?2:1;
      const {source,passages}=await api.projectRead(p.id,{id:item.source.id,version:item.source.version,part},limit);
      if(!live.current) return;
      if(passages.length!==limit || passages[0].locator!==passages.at(-1)?.locator)throw new Error("此处没有可引用的内容");
      const fragment="【手动引用 · "+source.name.split("/").pop()+" · "+passages[0].locator+"】\n"+passages.map(p=>p.text).join("");
      if(!dialog?.isConnected || !input?.isConnected || window.dispatchEvent(new CustomEvent("heyclaude:quote",{detail:fragment,cancelable:true})))
        throw new Error("当前输入框不可用，请先打开对话。");
      library.open(undefined);
    });
  }
  return <>
    <header className="library-header">
      <h2 title={p.root}>{p.name}</h2>
      <div className="library-buttons">
        <button className="secondary" disabled={busy||p.unavailable||!owner} onClick={()=>start(p,"code")} data-testid="open-project-code">用 Code 打开</button>
        <button className="primary" disabled={busy||!owner} onClick={()=>start(p,"chat")} data-testid="open-project-chat">新 Chat</button>
      </div>
    </header>
    <div className="library-status" role="status">
      <span>{p.unavailable?"原目录不可用":!p.enabled?"已暂停":coverage?.scanning?"正在索引":coverage?coverage.complete+" 份完整 · "+coverage.partial+" 份部分":"正在核对"}</span>
      {coverage && !!(coverage.skipped+coverage.failed+coverage.pending) && <span>{coverage.skipped+coverage.failed+coverage.pending} 份未覆盖</span>}
      {semantics && <span data-testid="semantic-progress">{semantics}</span>}
      <span>{accessLabel[p.access]}</span>
      {coverage?.lastScan && <span>核对于 {when(coverage.lastScan)}</span>}
    </div>
    <nav className="library-tabs" aria-label="项目页面">
      <button aria-current={tab==="sources"} onClick={()=>{setTab("sources");setFocus(undefined);}}>资料</button>
      <button data-testid="brief-tab" aria-current={tab==="overview"} onClick={()=>{setNotice("");setTab("overview");}}>概览</button>
      <button data-testid="decision-tab" aria-current={tab==="decisions"} onClick={()=>setTab("decisions")}>决定</button>
      <button data-testid="history-tab" aria-current={tab==="history"} onClick={()=>setTab("history")}>历史</button>
      <button aria-current={tab==="settings"} onClick={()=>setTab("settings")}>范围和权限</button>
      {canRead && <button className="link" disabled={busy} onClick={retry}>刷新索引</button>}
    </nav>
    {!owner && <p>添加服务器后可从项目新建会话。本机搜索无需登录。</p>}
    {draft?.supersedes&&tab==="sources"&&<div className="library-buttons">查看资料，选择一段作为更正依据。
      <button className="link" onClick={()=>setTab("decisions")}>返回更正</button>
    </div>}
    {(error||notice||coverage?.error) && <div role="alert" className="library-error">{error||notice||coverage?.error}</div>}
    {tab==="overview" ? <ProjectOverview key={JSON.stringify([p.id,owner?.id,p.access,p.accessFolder])}
      project={p} owner={owner?.id} connection={owner?.name} tick={tick} busy={busy} act={act} editing={!!draft}
      open={c=>{setNotice("");setTab("sources");setFocus(c);}}
      manage={id=>{focusRecord(id);setTab("decisions");}}
      add={()=>{edit({statement:"",section:"stage",status:"proposal"});setTab("decisions");}}/>
    : tab==="history" ? <PrivateHistoryList key={p.id+":"+owner?.id} project={p.id} canReview={canRead} tick={tick}/> : tab==="decisions" ? <ProjectDecisions p={p} draft={draft} edit={edit} act={act} busy={busy} tick={tick} focus={record}
      chooseBasis={()=>{setNotice("");setFocus(undefined);setTab("sources");}}
      view={c=>{setNotice("");setTab("sources");setFocus(c);}}/> : tab==="settings" ? <div className="project-settings">
      <h3>本地目录</h3><p className="library-path">{p.root}</p>
      <div className="library-buttons">{formats.map(k=><label key={k}><input type="checkbox" checked={p.formats.includes(k)} disabled={busy||!canRead||p.formats.length===1&&p.formats.includes(k)}
        onChange={e=>configure({formats:e.target.checked?[...p.formats,k]:p.formats.filter(kind=>kind!==k)})}/>{k.toUpperCase()}</label>)}</div>
      <p>项目 Chat 使用独立工作目录。Code 能修改项目原件。Shell 命令可能访问目录以外的文件，请检查审批。</p>
      <h3>语义检索</h3>
      <label><input type="checkbox" data-testid="enable-vector" checked={!!p.semantic} disabled={busy||!canRead||!installed&&!p.semantic}
        onChange={e=>configure({semantic:e.target.checked})}/> 为此项目启用本地语义检索</label>
      <p>{installed?"文件和问题在本机编码，可能增加内存和索引时间。":"从左下角「本地语义模型」导入 E5 后可启用。"}
        默认关闭。变更会重建此项目的索引并重置发送许可。语义匹配仍可能漏掉证据，请核对原文。</p>
      <label><input type="checkbox" data-testid="enable-ranking" checked={!!p.rerank} disabled={busy||!canRead}
        onChange={e=>{const enabled=e.target.checked;void act(async()=>{
          await api.setProjectRanking(p.id,enabled);force(v=>v+1);
        });}}/> 关联重排实验</label>
      <p>让提到同一章节或关键短语的资料优先出现，便于对照决定和变更。无需额外模型。相关材料也可能只是提议，请核对来源。</p>
      {owner && <><h3>当前连接 · {owner.name}</h3>
        <p>已生效范围　{p.access==="local"?"未允许发送":p.accessFolder?"仅 "+p.accessFolder:"全部已纳入的资料"}</p>
        <label><input type="checkbox" data-testid="folder-grant" checked={subset} disabled={!canRead||busy} onChange={e=>setSubset(e.target.checked)}/>
          下次授权时只选择一个子文件夹</label>
        <div className="access-level">{(["local","excerpts","full"] as AccessLevel[]).map(level=><button key={level} aria-pressed={level===p.access}
          disabled={busy || (!canRead && level!=="local")} data-testid={"access-"+level}
          onClick={()=>void act(()=>api.allowProject(p.id,owner.id,level,subset))}>{accessLabel[level]}</button>)}</div>
        <p>授权只对本次应用运行有效，最长 24 小时。摘录可含项目背景和进展，「概览」页可关闭。按需阅读还允许搜索、读原文及补查决定和已纳入的历史，可能增加费用。</p>
        <p>限定子文件夹会跳过独立声明和对话历史。手动引用会随消息发送。选择「仅本机」立即停止后续自动读取。已发送内容可能仍在远端会话中。修改范围会重置发送授权。</p></>}
      <h3>表达偏好</h3>
      <MemoryPreferences project={p.id}/>
      <h3>已排除的位置</h3>
      {!p.excluded.length && <p>尚无手动排除项。</p>}
      {p.excluded.map(name=><div key={name} className="source-row"><span>{name}</span>
        <button className="link" disabled={busy} onClick={()=>configure({include:name})}>重新纳入</button></div>)}
      <h3>管理本机索引</h3>
      <p>暂停会清理派生索引，移除项目还会删除项目决定和指引。原文件和对话保留。重建时重新提取获准资料。</p>
      <div className="library-buttons">
        <button className="secondary" disabled={busy||p.unavailable&&!p.enabled} onClick={()=>configure({enabled:!p.enabled})}>{p.enabled?"暂停索引":"重新启用"}</button>
        <button className="secondary" disabled={busy||!canRead} onClick={()=>{if(confirm("重新提取所有获准的项目文件？")) configure("rebuild");}}>重建索引</button>
        <button className="link danger" disabled={busy} onClick={()=>{if(confirm("从本机移除项目「"+p.name+"」及其索引、决定和指引？原件和会话历史保留。")) configure("remove");}}>移除项目…</button>
      </div>
    </div> : !canRead ? <p>暂时无法查阅。请检查原目录或在「范围和权限」中重新启用。</p>
     : focus ? <div className="reading-pane">
        <button className="link" onClick={()=>{setFocus(undefined);setNotice("");}}>← 返回资料</button>
        {reading && <><h3>{reading.source.name}</h3>
        <p>版本 {reading.source.version.slice(0,8)} · {when(reading.source.observedAt)} 核验 · {reading.source.reason||"已提取正文"}</p>
        {reading.passages.map(part=><article key={part.part} data-testid="source-passage">
          <div><span>{part.locator}{part.heading?" · "+part.heading:""}</span>
            <div className="library-buttons">
            <button className="link" data-testid="adopt-passage" disabled={busy} onClick={()=>{
              setNotice("");
              edit({...(draft?.supersedes?{...draft,asOf:undefined}:{statement:part.text,status:"confirmed" as const}),
                basis:reading.source.name+" · "+part.locator,
                citation:{id:reading.source.id,version:reading.source.version,part:part.part}});
              setTab("decisions");
            }}>{draft?.supersedes?"改用本段":"确认采用"}</button>
            {canQuote && <button className="link" onClick={()=>quote(reading,part.part)}>{focus.part===part.part&&focus.through===part.part+1?"引用本段和下一段":"引用到输入框"}</button>}</div></div>
          <pre>{part.text}</pre>
        </article>)}
        <div className="library-buttons">
          {focus.part>0 && <button className="secondary" onClick={()=>choose(reading.source,Math.max(0,focus.part-12))}>上一页</button>}
          {reading.next!==undefined && <button className="secondary" onClick={()=>choose(reading.source,reading.next)}>下一页</button>}
        </div></>}
      </div> : <>
      <div className="library-search"><Icon name="search" size={18}/><input placeholder="在本机搜索项目资料" aria-label="搜索项目资料" maxLength={512} value={query}
        onChange={e=>{setQuery(e.target.value);if(e.target.value.trim()!==trimmed)setResult(undefined);setOffset(0);}} /></div>
      <div className="library-results">
        {coverage && (coverage.ignored>0 || coverage.clipped) && <p>已自动跳过 {coverage.ignored} 个位置。{coverage.clipped && "部分目录无法核验或已达扫描上限。"}</p>}
        {trimmed && result && <p>{result.method} · {result.matches.length?"显示 "+result.matches.length+" 条匹配":"未找到可核验的匹配，请尝试换词或检查覆盖范围"}{result.truncated?" · 仅展示部分结果，请缩小范围":""}</p>}
        {(!trimmed && listing?.total===0 && !coverage?.scanning) && <p>没有可用的资料。请检查文件夹和允许的格式。</p>}
        {(trimmed ? result?.matches : listing?.sources)?.map((row:Match|Source)=>{
          const hit="source" in row?row:undefined;
          const s="source" in row?row.source:row;
          return <div className="source-row" key={s.id+":"+(hit?.part??0)}>
            <button className="source-entry" data-testid="source-entry" disabled={!s.count} onClick={()=>choose(s,hit?.part,hit?.through)}>
              <b>{s.kind.toUpperCase()}</b><span><strong>{s.name}</strong>
              <small>{hit?.locator??labels[s.state]}{s.reason?" · "+s.reason:""}{s.count?" · "+s.count+" 段":""}</small>
              {hit && <span className="source-preview">{hit.text}</span>}</span>
            </button>
            <button className="link exclude-source" disabled={busy} title={"排除 "+s.name} onClick={()=>{
              if(confirm("排除「"+s.name+"」并撤销此次项目发送授权？原件保留。")) configure({exclude:s.name});
            }}>排除</button>
          </div>;
        })}
        {!trimmed && listing && listing.total>n && <div className="library-buttons">
          <button className="link" disabled={!offset} onClick={()=>setOffset(v=>Math.max(0,v-n))}>上一页</button>
          <span>{offset+1}–{Math.min(listing.total,offset+n)} / {listing.total}</span>
          <button className="link" disabled={offset+n>=listing.total} onClick={()=>setOffset(v=>v+n)}>下一页</button>
        </div>}
      </div>
    </>}
  </>;
}
