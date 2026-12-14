import { useEffect, useState, type ReactNode } from "react";
import type { ChatDraft, RetainedWorkspace, Surface } from "../../../shared/types";

const api = window.heyclaude;

export function SurfaceSwitch({ surface, onChange }: { surface: Surface; onChange: (surface: Surface) => void }) {
  return <nav className="surface-bar" aria-label="工作模式">
    <div className="surface-switch">
      {(["chat", "code"] as const).map(mode => <button key={mode} data-testid={"surface-" + mode}
        aria-pressed={surface === mode} onClick={() => onChange(mode)}>{mode === "chat" ? "Chat" : "Code"}</button>)}
    </div>
  </nav>;
}

export function StartScope({ surface, owner, projectId, existingId, onError, children }: {
  surface: Surface; owner?: string; projectId?: string; existingId?: string; onError: (error: unknown) => void;
  children: (chat?: ChatDraft) => ReactNode;
}) {
  const [draft, setDraft] = useState<ChatDraft>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (surface !== "chat" || !owner) return;
    let current = true;
    setFailed(false);
    void api.prepareChat(owner, projectId, existingId).then(next => { if (current) setDraft(next); })
      .catch(error => { if (current) { setFailed(true); onError(error); } });
    return () => { current = false; };
  }, [owner, surface, projectId, existingId, attempt, onError]);
  if (surface === "code" || !owner) return children();
  if (!draft || draft.connectionId !== owner) return <div className="welcome-center" role="status">
    {failed ? <button className="secondary" onClick={() => retry(n => n + 1)}>重试加载草稿</button> : "正在打开草稿…"}
  </div>;
  return children(draft);
}

export function RetainedFiles({ owner, onError }: { owner: string; onError: (error: unknown) => void }) {
  const [rows, setRows] = useState<RetainedWorkspace[]>();
  async function reload() { setRows(await api.retainedWorkspaces(owner)); }
  async function manage(id: string, action: "show" | "trash") {
    if (await api.manageWorkspace(owner, id, action)) await reload();
  }
  return <>
    <button onClick={() => { void reload().catch(onError); }}>管理留存文件…</button>
    {rows && <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) setRows(undefined); }}>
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
    </div>}
  </>;
}
