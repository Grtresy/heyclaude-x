import { useCallback, useEffect, useRef, useState } from "react";
import { ProjectOverview } from "./ProjectOverview";
import { useLongTermMemory } from "./LongTermMemory";
import { useProjectRead } from "./useProjectRead";
import type { DecisionDraft } from "./Knowledge";
import { ProjectMemory, memoryReady, pendingCount, type Segment } from "./ProjectMemory";
import { MemoryAssist } from "./MemoryAssist";
import { levelLabel } from "./MemorySettings";
import { Icon } from "../Icon";
import type { Project, Citation } from "../../../shared/projects";
import type { MemorySettings } from "../../../shared/knowledge";
import type { Connection, SessionMeta } from "../../../shared/types";
import { relativeAge } from "../Sidebar";

const api=window.heyclaude;
const friendly=(e:unknown)=>String((e as Error)?.message??e).replace(/^Error invoking remote method '[^']+': (Error: )?/,"");
/** 授权档位的显示名（取值不变）。 */
export const accessLabel=levelLabel;
type StartProject=(project:Project)=>void;
/** 打开项目页时的落点。sources、citation 来自已停用的资料索引，打开后落在概览并说明原因。 */
export type LibraryPage={project?:string;citation?:Citation;tab?:"sources"|"overview"|"settings"|"decisions"|"history"|"longterm"|"sessions";draft?:DecisionDraft;decision?:string;memoryId?:string;memoryVersion?:number;memorySource?:true;
  /** 打开「记忆」并弹出「记一条」，输入框预填这段文字（例如从回答下方的「记下来」打开）。 */
  assist?:string};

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
const collapsedProjectCount = 4;
const projectExpansionKey = "sidebar.projects.expanded";

export function ProjectLinks({library,open,start}:{library:Library;start?:StartProject;open:(id?:string)=>void}) {
  const [expanded,setExpanded] = useState(()=>{
    try { return localStorage.getItem(projectExpansionKey)==="true"; }
    catch { return false; }
  });
  const count = library.records.length;
  const visible = expanded ? library.records : library.records.slice(0,collapsedProjectCount);
  function toggleProjects() {
    setExpanded(!expanded);
    try { localStorage.setItem(projectExpansionKey,String(!expanded)); }
    catch { /* Still allow toggling when storage is unavailable. */ }
  }
  return <>
    <button data-testid="projects" onClick={()=>open()}><Icon name="folder" size={19}/>项目<kbd>{count || "+"}</kbd></button>
    {count > 0 && <div id="sidebar-projects" className="project-pins" data-expanded={expanded}>{visible.map(p=>
      <div className="project-pin" key={p.id}><button title={p.root} onClick={()=>open(p.id)}><i className={p.enabled&&!p.unavailable?"":"paused"}/><span>{p.name}</span></button>
      <button disabled={!start||p.unavailable} aria-label={"在 "+p.name+" 新建对话"} title={"在 "+p.root+" 新建对话"} onClick={()=>start?.(p)}><Icon name="plus" size={14}/></button></div>)}</div>}
    {count > collapsedProjectCount && <button className="project-list-toggle" aria-controls="sidebar-projects"
      aria-expanded={expanded} onClick={toggleProjects}>
      <Icon name="down" size={14}/>{expanded ? "收起" : `展开全部 ${count} 个项目`}
    </button>}
  </>;
}

/**
 * 项目页：铺满主区域（侧栏仍在），自带标题栏。它是非模态的 <dialog>：下面的对话保持挂载；
 * 页面打开时主区域不可操作（App 给 <main> 加 inert）。Esc 返回对话。
 */
export function ProjectLibrary({library,owner,start,sessions=[]}:{library:Library;owner?:Connection;start:StartProject;sessions?:SessionMeta[]}) {
  const ref=useRef<HTMLDialogElement>(null);
  const {page,records,open,error:registrationError}=library;
  const [selection,setSelection]=useState(page?.project);
  // A prefilled answer is an initial value only. Keep each project's edits until dismissed or saved.
  const [drafts,setDrafts]=useState<Record<string,DecisionDraft|undefined>>(()=>
    page?.project&&page.draft?{[page.project]:page.draft}:{});
  const [newFolder,setNewFolder]=useState<{root:string;ticket:string}>();
  const [name,setName]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [switching,setSwitching]=useState(false);
  const project=records.find(p=>p.id===selection)??(!selection?records[0]:undefined);
  useEffect(()=>{
    const element=ref.current!;
    element.show();
    element.querySelector<HTMLElement>(".library-pane")?.focus({preventScroll:true});
    return ()=>element.close();
  },[]);
  // Esc goes back to the conversation unless something on top of the page (a dialog, menu or the switcher) takes it.
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.key!=="Escape"||e.isComposing||e.keyCode===229||e.defaultPrevented)return;
      if(document.querySelector("dialog:modal,.overlay,:popover-open"))return;
      if(switching){e.preventDefault();setSwitching(false);return;}
      e.preventDefault();open(undefined);
    };
    document.addEventListener("keydown",key);
    return ()=>document.removeEventListener("keydown",key);
  },[switching,open]);
  async function act(action:()=>Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); await library.load(); }
    catch(e){ setError(friendly(e)); }
    finally {setBusy(false);}
  }
  function pick() {
    setSwitching(false);
    void act(async()=>{
      const result=await api.pickProject();
      if(result){
        setName(result.root.split(/[\\/]/).pop()??"");
        setNewFolder(result);
      }
    });
  }
  const choose=(id?:string)=>{setSelection(id);setNewFolder(undefined);setError("");setSwitching(false);};
  // The sidebar stays usable beside the page: opening another project from it shows that project here.
  useEffect(()=>{ if(page?.project && page.project!==selection) choose(page.project); },[page?.project]);
  return <dialog ref={ref} className="library library-page" aria-label="项目" data-testid="project-library">
    <header className="library-bar">
      <div className="library-switch">
        <button className="library-crumb" aria-haspopup="menu" aria-expanded={switching} data-testid="project-switcher" onClick={()=>setSwitching(!switching)}>
          <Icon name="folder" size={15}/>项目<Icon name="down" size={13}/></button>
        {switching && <div className="library-list library-menu" role="menu" aria-label="选择项目">
          {records.map(p=><button key={p.id} role="menuitemradio" aria-checked={!newFolder && p.id===project?.id} aria-current={!newFolder && p.id===project?.id} title={p.root}
            onClick={()=>choose(p.id)}><Icon name="folder" size={15}/><span>{p.name}</span>{!newFolder && p.id===project?.id && <Icon name="check" size={14}/>}</button>)}
          {!records.length && <p className="library-menu-empty">还没有项目</p>}
        </div>}
      </div>
      <button className="icon-button add-project" data-testid="add-project" title="新建项目…" aria-label="新建项目" disabled={busy || !!registrationError} onClick={pick}><Icon name="plus" size={16}/></button>
      {(newFolder || project) && <><span className="crumb-sep" aria-hidden="true">/</span>
        <span className="library-crumb-title">{newFolder ? "新建项目" : project!.name}</span></>}
      <button data-testid="close-projects" aria-label="返回对话" title="返回对话（Esc）" className="icon-button library-close" onClick={()=>open(undefined)}><Icon name="close"/></button>
    </header>
    <div className="library-scroll" onMouseDown={()=>switching&&setSwitching(false)}>
      <section className="library-pane" tabIndex={-1}>
        {(registrationError||error) && <div role="alert" className="library-error">{registrationError||error}</div>}
        {newFolder ? <form className="library-form" onSubmit={e=>{
          e.preventDefault();
          void act(async()=>choose(await api.createProject(newFolder.ticket,name)));
        }}>
          <h2>新建项目</h2>
          <label>项目名称<input value={name} maxLength={96} onChange={e=>setName(e.target.value)}/></label>
          <p className="library-path">{newFolder.root}</p>
          <p>项目对话会在这个目录中工作，助手可以按需读写文件。创建项目不会扫描文件或开启记忆。</p>
          <div className="library-buttons"><button type="button" className="secondary" onClick={()=>setNewFolder(undefined)}>取消</button>
            <button className="primary" data-testid="confirm-project" disabled={!name.trim()||busy}>创建项目</button></div>
        </form> : project ? <ProjectDetails key={project.id} p={project} library={library} start={start} owner={owner}
          draft={drafts[project.id]} edit={draft=>setDrafts(previous=>({...previous,[project.id]:draft}))}
          sessions={sessions.filter(s=>s.projectId===project.id&&owner&&s.connectionId===owner.id&&s.archivedAt===undefined&&!s.starting&&s.startError===undefined)}
          act={act} busy={busy} removed={()=>choose(project.id)} /> :
          selection ? <div className="library-empty" data-testid="missing-project"><Icon name="folder" size={38}/>
            <h2>原项目不可用</h2><p>请检查项目文件夹是否还在，或从左上角「项目」菜单选择其他项目。<br/>原对话和草稿不会转到其他项目。</p>
            <button className="secondary" onClick={()=>open(undefined)}>返回对话</button></div> :
          <div className="library-empty"><Icon name="folder" size={38}/><h2>选择项目文件夹</h2>
            <p>从文件夹开始项目，在同一处管理对话、决定和记忆。</p>
            <button disabled={busy||!!registrationError} className="primary" onClick={pick}>选择文件夹</button></div>}
      </section>
    </div>
  </dialog>;
}

type Tab="overview"|"memory"|"sessions";
const memoryTabs:(LibraryPage["tab"])[]=["longterm","decisions","history","settings"];

function ProjectDetails({p,library,start,act,busy,removed,owner,draft,edit,sessions}:{
  draft?:DecisionDraft;edit:(value?:DecisionDraft)=>void;sessions:SessionMeta[];
  p:Project;library:Library;start:StartProject;owner?:Connection;busy:boolean;
  act:(fn:()=>Promise<unknown>)=>Promise<void>;removed:()=>void;
}) {
  const initial=library.page?.project===p.id?library.page:undefined;
  const [tab,setTab]=useState<Tab>(draft||initial?.assist!==undefined||memoryTabs.includes(initial?.tab)?"memory":initial?.tab==="sessions"?"sessions":"overview");
  const [mode,setMode]=useState<"list"|"settings">(initial?.tab==="settings"?"settings":"list");
  const [segment,setSegment]=useState<Segment>(draft||initial?.tab==="decisions"?"decisions":initial?.tab==="history"?"history":initial?.memoryId?"records":"all");
  const [notice,setNotice]=useState(initial?.citation||initial?.tab==="sources"?"项目资料索引已停用，无法打开这段原文。":"");
  const [focus,setFocus]=useState(initial?.decision);
  const [menu,setMenu]=useState(false);
  const [assist,setAssist]=useState<string|undefined>(initial?.assist!==undefined?"":undefined);
  const [prefill]=useState(initial?.assist);
  const [settings,setSettings]=useState<MemorySettings>();
  const [settingsRevision,reloadSettings]=useState(0);
  const [candidates,setCandidates]=useState(0);
  const [now]=useState(Date.now);
  const tick=library.tick(p.id);
  const mem=useLongTermMemory(owner?.id,p.id,initial?.memoryId);
  useProjectRead([p.id,settingsRevision],tick,0,async active=>{
    try { const value=await api.memorySettings(p.id); if(active())setSettings(value); }
    catch { if(active())setSettings(undefined); }
  });
  useProjectRead([p.id,owner?.id],tick,0,async active=>{
    if(!owner){setCandidates(0);return;}
    try { const value=await api.projectReview(owner.id,p.id); if(active())setCandidates(value?.available?value.total:0); }
    catch { if(active())setCandidates(0); }
  });
  // Esc closes the menu first; the page handler sees the event as handled.
  useEffect(()=>{
    if(!menu)return;
    const key=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!e.isComposing){e.preventDefault();setMenu(false);}};
    document.addEventListener("keydown",key);
    return ()=>document.removeEventListener("keydown",key);
  },[menu]);
  const ready=memoryReady(mem.view,settings);
  const pending=ready?pendingCount(mem.view,candidates):0;
  const canRead=p.enabled&&!p.unavailable;
  const show=(next:Tab)=>{setNotice("");setTab(next);};
  const openMemory=(to:{mode?:"list"|"settings";segment?:Segment})=>{
    setNotice("");setTab("memory");setMode(to.mode??"list");if(to.segment)setSegment(to.segment);
  };
  const remove=()=>{
    setMenu(false);
    if(confirm("从本机移除项目「"+p.name+"」及其记忆和决定？原文件和对话保留。"))
      void act(async()=>{await api.configureProject(p.id,"remove");removed();});
  };
  const state=p.unavailable?["bad","原目录不可用"]:!owner?["","未连接服务器"]:!mem.view&&!mem.error?["busy","正在核对记忆"]:
    ready?["ok","记忆已开启"]:["","记忆未开启"];
  return <>
    <header className="library-header">
      <div className="project-icon" aria-hidden="true"><Icon name="folder" size={20}/></div>
      <div className="project-title">
        <h2 title={p.root}>{p.name}</h2>
        <div className="library-status" role="status">
          <span className="library-path">{p.root}</span>
          <span className={"project-state "+state[0]} data-testid="memory-state">{state[1]}</span>
        </div>
      </div>
      <div className="library-buttons project-actions">
        <button className="primary" disabled={busy||p.unavailable||!owner} onClick={()=>start(p)} data-testid="open-project"><Icon name="plus" size={15}/>在此项目新对话</button>
        <div className="project-more">
          <button className="secondary icon-only" aria-label="更多" title="更多" aria-haspopup="menu" aria-expanded={menu}
            data-testid="project-more" onClick={()=>setMenu(!menu)}><Icon name="more" size={16}/></button>
          {menu && <>
            <div className="project-menu-catch" onMouseDown={()=>setMenu(false)}/>
            <div className="library-menu project-menu" role="menu" aria-label="项目操作">
              <button role="menuitem" className="danger" data-testid="remove-project" disabled={busy} onClick={remove}>
                <Icon name="trash" size={15}/><span>移除项目…<small>删除本机保存的记忆和决定。原文件和对话保留。</small></span></button>
            </div>
          </>}
        </div>
      </div>
    </header>
    <nav className="library-tabs" aria-label="项目页面">
      <button data-testid="brief-tab" aria-current={tab==="overview"} onClick={()=>show("overview")}>概览</button>
      <button data-testid="longterm-tab" aria-current={tab==="memory"} onClick={()=>openMemory({mode:"list"})}>记忆{pending>0&&<em>{pending}</em>}</button>
      <button data-testid="sessions-tab" aria-current={tab==="sessions"} onClick={()=>show("sessions")}>对话{sessions.length>0 && <small>{sessions.length}</small>}</button>
    </nav>
    {tab!=="memory"&&notice&&<p className="ms-notice" role="status">{notice}</p>}
    {!canRead && <p className="ms-alert" role="alert">项目原目录不可用，暂时无法使用项目记忆。请检查文件夹是否被移动或删除。</p>}
    {tab==="overview" ? <ProjectOverview key={JSON.stringify([p.id,owner?.id,p.access])}
        project={p} owner={owner?.id} connection={owner?.name} tick={tick+settingsRevision} busy={busy} editing={!!draft}
        add={()=>setAssist("例如：12 个候选的几何优化已完成，下一步做过渡态计算。")}
        manage={record=>{openMemory({segment:"decisions"});if(record)setFocus(record);}}
        settings={()=>openMemory({mode:"settings"})}/>
    : tab==="sessions" ? <div className="project-sessions" data-testid="project-sessions">
      {!sessions.length ? <p>这个项目还没有对话。用右上角「在此项目新对话」开始。</p> :
        sessions.slice().sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0)).map(s=><button key={s.id} className="project-session" onClick={()=>{
          void api.openSession(s.id).then(()=>library.open(undefined)).catch(e=>setNotice(friendly(e)));
        }}>
          <Icon name="chat" size={15}/><span className="t">{s.title}</span>
          {s.needsInput ? <span className="sdot attn" title="等你处理"/> : s.running ? <span className="step-spinner" title="运行中"/> : null}
          <span className="when">{relativeAge(s.updatedAt,now)}</span>
        </button>)}
    </div>
    : <ProjectMemory p={p} owner={owner} mem={mem} settings={settings} reloadSettings={()=>reloadSettings(n=>n+1)}
        mode={mode} setMode={next=>{setNotice("");setMode(next);}} segment={segment} setSegment={next=>{setNotice("");setSegment(next);}}
        candidates={candidates} tick={tick} busy={busy} act={act} draft={draft} edit={edit} decision={focus}
        focus={initial} assist={()=>setAssist("")} notice={notice} note={setNotice}
        onSessionOpen={()=>library.open(current=>current===library.page?undefined:current)}/>}
    {assist!==undefined && <MemoryAssist owner={owner?.id} project={p.id} name={p.name} hint={assist||undefined} initial={prefill}
      close={()=>setAssist(undefined)} saved={message=>{setNotice(message);mem.reload();reloadSettings(n=>n+1);void library.load();}}/>}
  </>;
}
