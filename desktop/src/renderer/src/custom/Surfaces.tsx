import { createPortal } from "react-dom";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../Icon";
import { BrandMark } from "../BrandMark";
import type { useNavigation } from "./navigation";
import type { ChatDraft, RetainedWorkspace, Surface } from "../../../shared/types";

const api = window.heyclaude;

/** 「12月19日 18:24」：列表里的日期，不带秒；不是今年的加上年份。 */
export function shortTime(at: number): string {
  const d = new Date(at);
  if (!at || !Number.isFinite(d.getTime())) return "时间未知";
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = d.getFullYear() === new Date().getFullYear() ? "" : d.getFullYear() + "年";
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function WorkspaceBar({ project, nav, waiting, onWaiting }: { project?: ReactNode; nav: ReturnType<typeof useNavigation>; waiting: number; onWaiting: () => void; }) {
  return <nav className="surface-bar" aria-label="工作位置">
    <button className="icon-button nav-toggle" ref={nav.button} onClick={nav.toggle} aria-expanded={nav.visible}
      aria-label={nav.visible ? "收起侧栏" : "打开侧栏"} data-testid="toggle-sidebar"><Icon name="panel" /></button>
    {project}
    {waiting > 0 && <button className="pending-link" onClick={onWaiting}>{waiting} 个等你处理</button>}
  </nav>;
}

export type LoadDraft = (id?:string, fresh?:boolean) => Promise<void>;
export function StartScope({ remembered, onSelectDraft, surface, owner, projectId, existingId, onError, children }: {
  surface: Surface; owner?: string; projectId?: string; existingId?: string; onError: (error: unknown) => void;
  remembered?:string; onSelectDraft?:(id:string)=>void;
  children: (load: LoadDraft, chat?: ChatDraft) => ReactNode;
}) {
  const [draft, setDraft] = useState<ChatDraft>();
  const latest = useRef(0);
  async function load(id?:string,fresh=false) {
    if (!owner || surface !== "chat") return;
    const serial = ++latest.current;
    const next = await api.prepareChat(owner,projectId,id,fresh);
    if (serial === latest.current) { setDraft(next); onSelectDraft?.(next.draftId); }
  }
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
    <button className="menu-indent" onClick={() => { void reload().catch(onError); }}>管理留存文件…</button>
    {rows && createPortal(<div className="overlay" data-retained="true" onMouseDown={e => { if (e.target === e.currentTarget) setRows(undefined); }}>
      <section className="retained-files" role="dialog" aria-modal="true" aria-label="对话留存文件"
        onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setRows(undefined); } }}>
        <button autoFocus className="link" style={{float:"right"}} onClick={() => setRows(undefined)}>完成</button>
        <h2>对话留存文件</h2>
        <p>没选文件夹的对话删除后，它自己的文件夹会留下来。这里只列出没在用或需要检查的。</p>
        {!rows.length && <p>现在没有要清理的文件夹。</p>}
        {rows.map(r => <article key={r.id}>
          <span>{shortTime(r.updatedAt)}</span>
          {r.state === "unused" ? <>
            <button className="link" onClick={() => void manage(r.id,"show").catch(onError)}>查看文件</button>
            <button className="link" onClick={() => void manage(r.id,"trash").catch(onError)}>移到废纸篓</button>
          </> : <span>无法确认这个文件夹的状态，暂不能清理</span>}
        </article>)}
      </section>
    </div>, document.body)}
  </>;
}

export function WelcomeTitle() {
  return <div className="welcome-title">
    <BrandMark size={40} />
    <h1>今天想做些什么？</h1>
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
