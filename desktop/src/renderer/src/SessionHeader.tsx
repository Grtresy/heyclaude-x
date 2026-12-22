import { useRef, useState, type ReactNode } from "react";
import type { SessionView } from "../../shared/types";
import { Icon } from "./Icon";
import { ForkActions } from "./ForkMenu";
import type { PaneTab } from "./SidePane";
import { setVisible, useTerminalVisible } from "./terminal-visibility";

const api = window.heyclaude;

export function SessionHeader({ view, pane, setPane, changes, serverName, status, pending, onFind, onError, notice, location, memory }: {
  view: SessionView; pane: PaneTab | null; setPane: (tab: PaneTab | null) => void; changes: number;
  /** Drawn in the window's single title bar: where the conversation works, before its title; the memory switch with the tools. */
  location?: ReactNode; memory?: ReactNode;
  serverName?: string; status: string; pending: boolean; onFind: () => void; onError: (error: unknown) => void; notice: (text: string) => void;
}) {
  const meta = view.meta!;
  const workspace = view.aux?.worktree?.path ?? meta.workspace;
  const menu = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const [rename, setRename] = useState(false);
  const [title, setTitle] = useState("");
  const last = view.items.findLast(item => item.kind === "user" && item.delivery === "delivered");
  const forkable = (view.live ? view.status === "ready" : view.resumeAvailable) && last;
  // Background tasks live in the run panel's own tab; only a saved record (no live panel tabs) keeps a button for them.
  // C6: its name is the tab's (后台), so the button and the panel it opens read the same.
  const tabs = ([["overview", "panelRight", "运行概览"], ["background", "tasks", "后台"], ["changes", "changes", "改动"], ["files", "folder", "文件"]] as const)
    .filter(([tab]) => view.archive ? tab === "background" : tab !== "background");
  const terminalShown = useTerminalVisible(meta.id);
  return <header className="conv-header">
    {location}{location && <span className="crumb-sep" aria-hidden="true">/</span>}
    <div className="header-title">
      <button className="title-trigger" popoverTarget="session-menu" title={workspace}>
        <span className="session-heading">{meta.title}</span><Icon name="down" size={13} />
      </button>
      <div popover="auto" className="header-menu" id="session-menu" ref={menu} onToggle={e => { if (e.newState === "closed") setRename(false); }}>
        <div className="menu-path">{workspace}</div>
        {!view.archive && <>
          {rename ? <form onSubmit={e => {
            e.preventDefault();
            if (title.trim()) void api.renameSession(meta.id, title.trim()).then(() => menu.current?.hidePopover()).catch(onError);
          }}><label>会话名称<input value={title} maxLength={120} onChange={e => setTitle(e.target.value)} /></label><button disabled={!title.trim()}>保存</button></form> :
            <button onClick={() => { setTitle(meta.title); setRename(true); }}>重命名</button>}
          <button onClick={() => { menu.current?.hidePopover(); void api.exportSession(meta.id).then(file => { if (file) notice(`已导出到 ${file}`); }).catch(onError); }}>导出 Markdown…</button>
          {forkable ? <ForkActions sessionId={meta.id} origin={meta.connectionId} messageId={last.id} editable={false} onError={onError} onNotice={notice} /> : <button disabled>分叉</button>}
          {/* E5: 在访达中显示 lives once, in the location dialog (位置 ▾), next to the path and 复制路径. */}
        </>}
      </div>
    </div>
    <div className="conn" role="status" title={[serverName, status].filter(Boolean).join(" · ")}>
      <span className={`dot ${pending && view.status !== "reconnecting" ? "connecting" : view.status}`} />
      {serverName && <span className="conn-server">{serverName}</span>}<span>{status}</span>
    </div>
    {view.aux?.worktree && <span className="badge worktree-badge" title={view.aux.worktree.path}>工作树 · {view.aux.worktree.name}</span>}
    {view.aux?.preview && view.live && <span className="badge preview-badge" data-testid="preview-badge" title={view.aux.preview.url}>
      <span className="preview-host">预览 · {view.aux.preview.host || "页面"}</span>
      <button className="link" onClick={() => void api.previewShow(meta.id).catch(onError)}>显示</button>
      <button className="link" onClick={() => void api.previewClose(meta.id).catch(onError)}>关闭</button>
    </span>}
    <div className="header-tools">
    {memory}
    {tabs.map(([tab, icon, label]) => <button className="icon-button" key={tab} data-testid={tab + "-toggle"} title={label} aria-label={label}
      aria-expanded={pane === tab} onClick={() => setPane(tab === pane ? null : tab)}><Icon name={icon} />{tab === "changes" && changes > 0 && <small>{changes}</small>}</button>)}
    {!view.archive && <button className="icon-button" data-testid="terminal-toggle" title={`终端（${workspace}）`} aria-label="终端"
      aria-expanded={terminalShown} onClick={() => setVisible(meta.id, !terminalShown)}><Icon name="terminal" /></button>}
    <button className="icon-button" title="更多" aria-label="更多" popoverTarget="more-menu"><Icon name="more" /></button>
    <div popover="auto" id="more-menu" className="header-menu" ref={more}><button onClick={() => { more.current?.hidePopover(); onFind(); }}>在对话中查找</button></div>
    </div>
  </header>;
}
