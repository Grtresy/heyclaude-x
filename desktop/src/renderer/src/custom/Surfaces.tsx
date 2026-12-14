import { createPortal } from "react-dom";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon } from "../Icon";
import type { useNavigation } from "./navigation";
import type { ChatDraft, RetainedWorkspace, Surface } from "../../../shared/types";

const api = window.heyclaude;

export function SurfaceSwitch({ project, surface, onChange, nav, waiting, onWaiting }: { project?: ReactNode; surface: Surface; nav: ReturnType<typeof useNavigation>; waiting: number; onWaiting: () => void; onChange: (surface: Surface) => void }) {
  return <nav className="surface-bar" aria-label="工作模式">
    <button className="icon-button nav-toggle" ref={nav.button} onClick={nav.toggle} aria-expanded={nav.visible}
      aria-label={nav.visible ? "收起侧栏" : "打开侧栏"} data-testid="toggle-sidebar"><Icon name="panel" /></button>
    <div className="surface-switch">
      {(["chat", "code"] as const).map(mode => <button key={mode} data-testid={"surface-" + mode}
        aria-pressed={surface === mode} onClick={() => onChange(mode)}><Icon name={mode} size={16} />{mode === "chat" ? "Chat" : "Code"}</button>)}
    </div>
    {project}
    {waiting > 0 && <button className="pending-link" onClick={onWaiting}>{waiting} 待确认</button>}
  </nav>;
}

export type LoadDraft = (id?:string, fresh?:boolean) => Promise<void>;
export function StartScope({ remembered, onSelectDraft, surface, owner, projectId, existingId, onError, children, newDraft }: {
  surface: Surface; owner?: string; projectId?: string; existingId?: string; onError: (error: unknown) => void;
  remembered?:string; onSelectDraft?:(id:string)=>void;
  newDraft: RefObject<(() => void) | null>; children: (load: LoadDraft, chat?: ChatDraft) => ReactNode;
}) {
  const [draft, setDraft] = useState<ChatDraft>();
  const latest = useRef(0);
  async function load(id?:string,fresh=false) {
    if (!owner || surface !== "chat") return;
    const serial = ++latest.current;
    const next = await api.prepareChat(owner,projectId,id,fresh);
    if (serial === latest.current) { setDraft(next); onSelectDraft?.(next.draftId); }
  }
  useEffect(() => {
    if (surface !== "chat" || !draft) return;
    newDraft.current = () => {
      setDraft(undefined);
      void load(undefined,true).catch(e=>{ setDraft(draft); onError(e); });
    };
    return () => { newDraft.current = null; };
  }, [draft,owner,surface,newDraft]);
  const initial=useRef(remembered);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (surface !== "chat" || !owner) return;
    let current = true;
    setFailed(false);
    void api.prepareChat(owner, projectId, existingId??initial.current).catch(error=>{
      if(!current || existingId || !initial.current) throw error;
      initial.current=undefined;
      return api.prepareChat(owner,projectId);
    }).then(next => {
      if (current) {setDraft(next);onSelectDraft?.(next.draftId);}
    })
      .catch(error => { if (current) { setFailed(true); onError(error); } });
    return () => { current = false; latest.current++; };
  }, [owner, surface, projectId, existingId, attempt, onError]);
  if (surface === "code" || !owner) return children(load);
  if (!draft || draft.connectionId !== owner) return <div className="welcome-center" role="status">
    {failed ? <button className="secondary" onClick={() => retry(n => n + 1)}>重试加载草稿</button> : "正在打开草稿…"}
  </div>;
  return children(load,draft);
}

export function RetainedFiles({ owner, onError }: { owner: string; onError: (error: unknown) => void }) {
  const [rows, setRows] = useState<RetainedWorkspace[]>();
  async function reload() { setRows(await api.retainedWorkspaces(owner)); }
  async function manage(id: string, action: "show" | "trash") {
    if (await api.manageWorkspace(owner, id, action)) await reload();
  }
  return <>
    <button onClick={() => { void reload().catch(onError); }}>管理留存文件…</button>
    {rows && createPortal(<div className="overlay" data-retained="true" onMouseDown={e => { if (e.target === e.currentTarget) setRows(undefined); }}>
      <section className="retained-files" role="dialog" aria-modal="true" aria-label="对话留存文件"
        onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setRows(undefined); } }}>
        <button autoFocus className="link" style={{float:"right"}} onClick={() => setRows(undefined)}>完成</button>
        <h2>对话留存文件</h2>
        <p>删除对话会保留独立目录。这里只列出未使用或需要检查的目录。</p>
        {!rows.length && <p>目前没有待清理的目录。</p>}
        {rows.map(r => <article key={r.id}>
          <span>{r.updatedAt ? new Date(r.updatedAt).toLocaleString() : "未登记"} · {r.id.slice(0,8)}</span>
          {r.state === "unused" ? <>
            <button className="link" onClick={() => void manage(r.id,"show").catch(onError)}>查看文件</button>
            <button className="link" onClick={() => void manage(r.id,"trash").catch(onError)}>移到废纸篓</button>
          </> : <span>目录无法核验，已禁止清理</span>}
        </article>)}
      </section>
    </div>, document.body)}
  </>;
}

export function WelcomeTitle({ surface }: { surface: Surface }) {
  return <div className="welcome-title">
    {surface === "chat" ? <svg aria-hidden="true" viewBox="0 0 48 48" width="44" height="44">
      <g fill="currentColor">{Array.from({length:10}, (_, i) =>
        <path key={i} transform={"rotate(" + i * 36 + " 24 24)"} d="M23 22Q13 9 22 3Q27 3 24 15Z" />)}</g>
    </svg> : <Icon name="code" size={38} />}
    <h1>{surface === "chat" ? "今天想做些什么？" : "从哪个项目开始？"}</h1>
  </div>;
}

export function DraftFiles({chat,load,onError,removed}:{removed:(name:string)=>void;chat:ChatDraft;load:LoadDraft;onError:(e:unknown)=>void}) {
  const refresh = () => load(chat.draftId).catch(onError);
  if (chat.unavailable) return <div className="draft-files" role="alert">文件夹不可用或有不支持的链接。请恢复原文件夹或新建对话。<button className="link" onClick={refresh}>刷新</button></div>;
  if (!chat.files?.length) return null;
  return <div className="draft-files" aria-label="草稿内文件">
    {chat.files.map(file => <div key={file.name} className="draft-file" title={file.name}>
      <span>{file.name}</span>
      <small>{file.bytes == null ? "文件夹" : file.bytes < 1024 ? file.bytes+" B" : Math.ceil(file.bytes/1024)+" KB"}</small>
      <button className="icon-button" aria-label={"移除副本 "+file.name} onClick={() => {
        void api.detachChat(chat,file.name).then(()=>removed(file.name)).catch(onError).finally(refresh);
      }}><Icon name="close" size={14}/></button>
    </div>)}
  </div>;
}
