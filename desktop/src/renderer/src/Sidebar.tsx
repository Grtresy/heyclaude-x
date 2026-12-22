import { shortcutKey, shortcutLabel } from "./host-ui";
import { FeedbackDialog } from "./FeedbackDialog";
import { useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Connection, RemoteState, SessionMeta, SidebarPrefs, SpaceActivity } from "../../shared/types";
import type { Project } from "../../shared/projects";
import { activeSessionIds, sidebarGroups, sessionTree, formatLocalTime, folderKey, type SidebarGroup } from "./presentation";
import { AUTH_MESSAGE } from "../../shared/connections";
import { DEFAULT_SIDEBAR } from "../../shared/ui-prefs";

import { Icon, QueueClock } from "./Icon";

const api = window.heyclaude;
export const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
/** Issue #84: a new conversation still starting, or one that did not start (not a saved session). */
const isStart = (s: SessionMeta) => !!s.starting || s.startError !== undefined;

export function Sidebar({ onPalette, projectLinks, inbox, projects = [], onDismiss, sessions, connections = [], states = [], selectedConnectionId, activity = [], onSelect, selected, ready, searchRef, onStart, onSettings, onTasks, onError, prefs = DEFAULT_SIDEBAR, onPrefs, onNotice, footer, update, feedback: feedbackProp, onFeedback }: {
  projectLinks?: ReactNode; onDismiss?: () => void;
  /** 「收到的文件」入口，排在「定时任务」和「项目」之前。 */
  inbox?: ReactNode;
  /** 已登记的项目：按文件夹分组时，项目文件夹的组名用项目名。 */
  projects?: Project[];
  /** ⌘K and the 搜索 row open the command palette; without it the old inline search is used. */
  onPalette?: () => void;
  states?: RemoteState[]; selectedConnectionId?: string; activity?: SpaceActivity[]; onSelect?: (id: string) => void;
  sessions: SessionMeta[]; connections?: Connection[]; selected?: string; ready: boolean; searchRef: RefObject<HTMLInputElement | null>;
  onStart: () => void; onSettings: () => void; onTasks: () => void; onError: (e: unknown) => void;
  /** Issue #20: grouping and pins, kept in the settings file. */
  prefs?: SidebarPrefs; onPrefs?: (prefs: SidebarPrefs) => void; onNotice?: (message: string, action?: { label: string; run: () => void }) => void; footer?: ReactNode; update?: ReactNode;
  /** 反馈对话框可由外部（⌘K）打开；不传时由侧栏自己管理。 */
  feedback?: boolean; onFeedback?: (open: boolean) => void;
}) {
  const [ownFeedback, setOwnFeedback] = useState(false);
  const feedback = feedbackProp ?? ownFeedback;
  const setFeedback = (open: boolean) => { if (onFeedback) onFeedback(open); else setOwnFeedback(open); };
  const [archive, setArchive] = useState<Awaited<ReturnType<typeof api.archivedSessions>> | null>(null);
  /** 已移除服务器的会话有几个；还不知道时为 undefined（入口照常显示）。 */
  const [orphans, setOrphans] = useState<number>();
  const other = activity.filter(s => s.id !== selectedConnectionId).sort((a, b) => b.waiting - a.waiting);
  const waiting = other.reduce((sum, s) => sum + s.waiting, 0);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [groupMenu, setGroupMenu] = useState(false);
  const current = connections.find(c => c.id === selectedConnectionId) ?? connections[0];
  function serverLabel(c: Connection) {
    const auth = states.find(s => s.connectionId === c.id)?.authStatus;
    return c.name + " · " + (auth ? AUTH_MESSAGE[auth] : c.authMode === "claude-login" ? "Claude 登录" : "API key");
  }
  function openSearch() { setSearchOpen(true); requestAnimationFrame(() => searchRef.current?.focus()); }
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => { if (!onPalette && !e.isComposing && e.keyCode !== 229 && !document.querySelector(".overlay,dialog[open]") && shortcutKey(e) && !e.altKey && e.key.toLowerCase() === "k") { e.preventDefault(); openSearch(); } };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  const [copyOpen, setCopyOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  // The account menu closes on a press anywhere else and when the window loses focus, like the other sidebar menus.
  useEffect(() => {
    if (!accountOpen) return;
    const close = (e: MouseEvent) => { if (!(e.target as Element).closest(".account-menu, .account-trigger")) setAccountOpen(false); };
    const blur = () => setAccountOpen(false);
    // Keyboard: the menu takes focus when it opens; Escape closes it and gives focus back to its button.
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || document.querySelector(".overlay,dialog[open]")) return;
      e.preventDefault(); e.stopPropagation(); setAccountOpen(false);
      document.querySelector<HTMLButtonElement>(".account-trigger")?.focus();
    };
    const focus = requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".account-menu button:not(:disabled)")?.focus());
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => { cancelAnimationFrame(focus); document.removeEventListener("mousedown", close); document.removeEventListener("keydown", key, true); window.removeEventListener("blur", blur); };
  }, [accountOpen]);
  // 「已移除服务器的会话」没有内容时不显示入口：挂载时和每次打开菜单时数一次。
  useEffect(() => {
    if (!api.archivedSessions || (orphans !== undefined && !accountOpen)) return;
    let live = true;
    void api.archivedSessions().then(list => { if (live) setOrphans(list.length); }).catch(() => { if (live) setOrphans(undefined); });
    return () => { live = false; };
  }, [accountOpen]);
  const choices = [["link", "复制会话链接", "L"], ["markdown", "复制为 Markdown", "M"], ["directory", "复制文件夹路径", "D"]] as const;
  async function copy(s: SessionMeta, [kind, label]: typeof choices[number]) {
    setMenu(null);
    try {
      await api.copySession(s.id, selectedConnectionId ?? "", kind);
      onNotice?.(kind === "markdown" ? "已复制会话 Markdown" : "已" + label);
    } catch (error) { onError(error); }
  }
  const [menu, setMenu] = useState<string | null>(null);
  useEffect(() => { setCopyOpen(false); }, [menu]);
  useEffect(() => {
    if (!searchOpen && !menu && !groupMenu) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented || document.querySelector(".overlay,dialog[open]")) return;
      e.preventDefault();
      if (menu || groupMenu) { setMenu(null); setGroupMenu(false); return; }
      setSearch(""); setSearchOpen(false);
      document.querySelector<HTMLButtonElement>(".sidebar [aria-label=搜索会话]")?.focus();
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [searchOpen, menu, groupMenu]);
  const [action, setAction] = useState<{ kind: "rename" | "delete"; session: SessionMeta } | null>(null);
  /** 归档整组之前先确认。 */
  const [archiveAsk, setArchiveAsk] = useState<{ label: string; list: SessionMeta[] } | null>(null);
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  // Issue #92: active conversations come first in their group. While the pointer is over the list the order of what
  // is active stays as it was, so the row about to be clicked does not jump away when a conversation finishes.
  const [frozen, setFrozen] = useState<ReadonlySet<string> | null>(null);
  // 文件夹分组：已登记为项目的文件夹，组名用项目名（按 root 匹配）。
  const projectKey = projects.map(p => p.root + "\n" + p.name).join("\n");
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) if (!map.has(folderKey(p.root))) map.set(folderKey(p.root), p.name);
    return map;
  }, [projectKey]);
  const groups = useMemo(() => sidebarGroups(sessions, prefs, search, now, frozen ?? undefined, names), [sessions, prefs, search, now, frozen, names]);
  // “已归档”组默认收起，只在这个窗口里记开关；搜索时总是展开。
  const [archiveOpen, setArchiveOpen] = useState(false);
  // 多选模式：点会话是勾选，不是打开。
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const groupOpen = (group: SidebarGroup) => !!search || (group.archived ? archiveOpen : !prefs.collapsedGroups?.includes(group.key));
  const visibleIds = groups.filter(groupOpen).flatMap(g => g.sessions.filter(s => !isStart(s)).map(s => s.id));
  function stopSelecting() { setSelecting(false); setPicked(new Set()); }
  function pick(id: string) { setPicked(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; }); }
  useEffect(() => {
    if (!selecting) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector(".overlay")) stopSelecting(); };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [selecting]);
  /** 归档或取消归档；主进程跳过正在用的会话。 */
  async function setArchived(list: SessionMeta[], archived: boolean): Promise<boolean> {
    setMenu(null);
    if (!list.length) return false;
    try {
      const { changed, skipped, reasons } = await api.archiveSessions(list.map(s => s.id), archived);
      const action = archived ? "归档" : "恢复";
      if (list.length === 1 && skipped) onNotice?.(`未能${action}，${reasons[0].message}`);
      else if (archived && list.length === 1 && changed === 1) onNotice?.(`已归档「${list[0].title}」，在侧栏最下面的“已归档”里可以找到`);
      else {
        const details = reasons.map(r=>`${r.count} 个${r.message}`).join("，");
        onNotice?.(`已${action} ${changed} 个会话${details ? "；"+details : ""}${archived && changed ? "。在侧栏最下方「已归档」里可以找回" : ""}`,
          archived && changed ? { label: "撤销", run: () => void setArchived(list, false) } : undefined);
      }
      return true;
    } catch (e) { onError(e); return false; }
  }
  async function archivePicked(archived: boolean) {
    if (await setArchived(sessions.filter(s => picked.has(s.id)), archived)) stopSelecting();
  }
  async function archiveGroup() {
    if (!archiveAsk || saving) return;
    setSaving(true);
    try { if (await setArchived(archiveAsk.list, true)) setArchiveAsk(null); }
    finally { setSaving(false); }
  }
  const toggle = (list: string[], value: string) => list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  const pinSession = (id: string) => { setMenu(null); onPrefs?.({ ...prefs, pinnedSessions: toggle(prefs.pinnedSessions, id) }); };
  const pinProject = (project: string) => onPrefs?.({ ...prefs, pinnedProjects: toggle(prefs.pinnedProjects, project) });
  async function exportSession(session: SessionMeta) {
    setMenu(null);
    try { const file = await api.exportSession(session.id); if (file) onNotice?.(`已导出到 ${file}`); }
    catch (e) { onError(e); }
  }
  // Both sidebar menus close on a press anywhere else (which still does its own thing) and when the window loses focus.
  useEffect(() => {
    if (!menu && !groupMenu) return;
    const close = (e: MouseEvent) => {
      const target = e.target as Element;
      const inTools = !!target.closest(".sidebar-tools");
      if (menu && !target.closest(".session-menu-toggle") && !(target.closest(".session-menu") && !inTools)) setMenu(null);
      if (groupMenu && !(inTools && target.closest(".session-menu, [aria-label='分组方式']"))) setGroupMenu(false);
    };
    const blur = () => { setMenu(null); setGroupMenu(false); };
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [menu, groupMenu]);
  function choose(kind: "rename" | "delete", session: SessionMeta) { setMenu(null); setAction({ kind, session }); setTitle(session.title); }
  async function save() {
    if (!action || saving) return;
    setSaving(true);
    try {
      if (action.kind === "rename") await api.renameSession(action.session.id, title.trim());
      else await api.deleteSession(action.session.id);
      setAction(null);
    } catch (e) { onError(e); }
    finally { setSaving(false); }
  }
  return <aside className="sidebar">
    <div className="drag">{onDismiss && <button className="icon-button" aria-label="收起导航" onClick={onDismiss}><Icon name="close" /></button>}</div>
    <div className="sidebar-primary">
      <button className="new-conversation" data-testid="new-session" aria-label="新对话" title={`新对话（${shortcutLabel}N）`} onClick={onStart} disabled={!ready}>
        <span className="nav-create"><Icon name="plus" size={16} /></span>新对话<kbd>{shortcutLabel}N</kbd>
      </button>
      <button aria-label="搜索会话" aria-expanded={searchOpen}
        onClick={() => { if (onPalette) onPalette(); else if (searchOpen) { setSearchOpen(false); setSearch(""); } else openSearch(); }}>
        <Icon name="search" size={19} />搜索<kbd>{shortcutLabel}K</kbd>
      </button>
      {inbox}
      <button data-testid="tasks" disabled={!current} title={current ? undefined : "先在设置里添加服务器"} onClick={onTasks}><Icon name="clock" size={19} />定时任务</button>
      {projectLinks}
    </div>
    <div className="sidebar-tools">
      <span className="sidebar-section-label">最近使用</span>
      {onPrefs && <div className="group-picker" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setGroupMenu(false); }}>
        <button className="icon-button" aria-label="分组方式" title="分组方式" aria-expanded={groupMenu} onClick={() => setGroupMenu(!groupMenu)}><Icon name="more" /></button>
        {groupMenu && <div role="menu" className="session-menu">{(["project", "date"] as const).map(by =>
          <button key={by} role="menuitemradio" aria-checked={prefs.groupBy === by} data-testid={`group-by-${by}`} onClick={() => { onPrefs({ ...prefs, groupBy: by }); setGroupMenu(false); }}>
            {by === "project" ? "按文件夹" : "按时间"}{by === prefs.groupBy && <Icon name="check" size={14} />}</button>)}</div>}
      </div>}
      <button className="icon-button" data-testid="select-sessions" aria-label="选择多个会话" title="选择多个会话（批量归档）" aria-pressed={selecting}
        onClick={() => { if (selecting) stopSelecting(); else { setMenu(null); setSelecting(true); } }}><Icon name="select" /></button>
    </div>
    {searchOpen && <div className="sidebar-search-wrap"><input ref={searchRef} className="sidebar-search" data-testid="sidebar-search" aria-label="搜索会话" placeholder="搜索会话或文件夹" value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
      if (!e.defaultPrevented && !e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Escape") { e.stopPropagation(); setSearch(""); setSearchOpen(false); document.querySelector<HTMLButtonElement>(".sidebar [aria-label=搜索会话]")?.focus(); }
    }} /></div>}
    <div className="session-list" onMouseEnter={() => setFrozen(activeSessionIds(sessions))} onMouseLeave={() => setFrozen(null)}>
      {!groups.length && <div className="empty">{search ? "没有匹配的会话" : "会话会保存在这里"}</div>}
      {groups.map((group) => <section className={`session-date-group session-group${group.project ? " project-group" : ""}`} key={group.key} data-testid="session-group">
        <div className="list-label" title={group.title}><button className="group-heading" aria-expanded={groupOpen(group)} data-testid={group.archived ? "archived-group" : undefined}
            onClick={() => group.archived ? setArchiveOpen(!archiveOpen) : onPrefs?.({ ...prefs, collapsedGroups: toggle(prefs.collapsedGroups ?? [], group.key) })}>{group.label}<Icon name="down" size={13} /></button>
          {!group.pinned && !group.archived && !selecting && <button className="project-pin group-archive" data-testid="archive-group" aria-label={`归档本组：${group.label}`} title="归档这一组里的会话（会先确认）"
            onClick={() => { const list = group.sessions.filter(s => !isStart(s)); if (list.length) setArchiveAsk({ label: group.label, list }); }}>归档</button>}
          {group.project && onPrefs && <button className="project-pin" aria-pressed={!!group.pinned} aria-label={`${group.pinned ? "取消置顶" : "置顶"}文件夹：${group.label}`} onClick={() => pinProject(group.project!)}>{group.pinned ? "取消置顶" : "置顶文件夹"}</button>}
        </div>
        {groupOpen(group) && sessionTree(group.sessions).map(({ session: s, depth }) => <div key={s.id} style={{ paddingLeft: Math.min(depth, 5) * 14 }} className={`session-entry ${selected === s.id ? "active" : ""}${group.archived ? " archived" : ""}`} onContextMenu={(e) => { e.preventDefault(); if (!selecting && !s.starting) setMenu(s.id); }} onKeyDown={(e) => { if (e.key === "Escape" && menu === s.id) { e.stopPropagation(); setMenu(null); } }}>
          <button className={`session-row ${selected === s.id ? "active" : ""}`} data-testid={selecting ? "pick-session" : undefined} aria-pressed={selecting ? picked.has(s.id) : undefined}
            onClick={() => selecting ? isStart(s) || pick(s.id) : api.openSession(s.id).catch(onError)}
            title={s.startError !== undefined ? `没能开始：${s.startError}\n点开把消息放回输入框重试` : `${s.workspace}\n${formatLocalTime(s.updatedAt)}${s.archivedAt !== undefined ? `\n归档于 ${formatLocalTime(s.archivedAt)}` : ""}`}>
            {selecting && <span className={`pick-box${picked.has(s.id) ? " on" : ""}`} aria-hidden="true">{picked.has(s.id) && <Icon name="check" size={11} />}</span>}
            <span className="title">{s.taskId && <span title="定时任务" aria-label="定时任务"><Icon name="clock" size={13} /> </span>}{s.taskId ? s.title.replace(/^⏱\s*/, "") : s.title}</span>
            {/* Like Claude: orange waits for you, gray is working, blue finished while you were elsewhere; nothing otherwise. */}
            {s.starting ? <span className="session-dot running" data-testid="session-dot" aria-label="正在启动" title="正在连接服务器，连上后在后台开始" />
              : s.startError !== undefined ? <span className="session-dot start-failed" data-testid="session-dot" aria-label="没能开始" title="没能开始，点开重试" />
              : !s.needsInput && s.queueAhead !== undefined ? <QueueClock ahead={s.queueAhead} sidebar /> : (s.needsInput || s.running || s.unread) && <span className={`session-dot ${s.needsInput ? "needs-input" : s.running ? "running" : "unread"}`}
              data-testid="session-dot" aria-label={s.needsInput ? "等你处理" : s.running ? "运行中" : "已完成，未查看"} title={s.needsInput ? "等你处理" : s.running ? "运行中" : "已完成，未查看"} />}
            {!s.starting && s.startError === undefined && s.queueAhead === undefined && !s.needsInput && !s.running && !s.unread && !selecting &&
              <span className="session-age" aria-hidden="true">{relativeAge(s.updatedAt, now)}</span>}
            {s.forkedFrom && <span className="branch-mark" aria-label="分叉会话"><Icon name="branch" size={13} /></span>}
          </button>
          {!selecting && !s.starting && <button className="session-menu-toggle" title="管理会话" aria-label={`管理会话：${s.title}`} aria-expanded={menu === s.id} onClick={() => setMenu(menu === s.id ? null : s.id)}><Icon name="more" size={16} /></button>}
          {menu === s.id && !selecting && (s.startError !== undefined ? <div className="session-menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setMenu(null); } }}>
            <button role="menuitem" className="delete-session" onClick={() => { setMenu(null); void api.discardStart(s.id).catch(onError); }}>丢弃这条消息</button>
          </div> : !isStart(s) && <div className="session-menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setMenu(null); } }}>
            <button role="menuitem" onClick={() => choose("rename", s)}>重命名</button>
            {onPrefs && <button role="menuitem" data-testid="pin-session" onClick={() => pinSession(s.id)}>{prefs.pinnedSessions.includes(s.id) ? "取消置顶" : "置顶"}</button>}
            <div onKeyDown={e => {
              if (!copyOpen || e.metaKey || e.ctrlKey || e.altKey) return;
              const choice = choices.find(c => c[2] === e.key.toUpperCase());
              if (choice) { e.preventDefault(); e.stopPropagation(); void copy(s, choice); }
              if (e.key === "ArrowLeft" || e.key === "Escape") { e.stopPropagation(); setCopyOpen(false); }
            }}>
              <button role="menuitem" aria-expanded={copyOpen} data-testid="copy-session"
                onClick={() => setCopyOpen(!copyOpen)} onKeyDown={e => { if (e.key === "ArrowRight") setCopyOpen(true); }}>
                复制 <kbd>{copyOpen ? "⌄" : "›"}</kbd></button>
              {copyOpen && <div className="copy-options" role="menu" aria-label="复制">
                {choices.map(choice => <button role="menuitem" key={choice[0]} data-testid={"copy-" + choice[0]}
                  onClick={() => void copy(s, choice)}>{choice[1]} <kbd>{choice[2]}</kbd></button>)}
              </div>}
            </div>
            <button role="menuitem" data-testid="export-session" onClick={() => void exportSession(s)}>导出 Markdown…</button>
            {s.archivedAt !== undefined ? <button role="menuitem" data-testid="unarchive-session" onClick={() => void setArchived([s], false)}>取消归档</button>
              : !s.running && !s.needsInput && !s.background && <button role="menuitem" data-testid="archive-session" onClick={() => void setArchived([s], true)}>归档</button>}
            {s.online && !s.running && !s.needsInput && !s.background && <button role="menuitem" onClick={() => {
              setMenu(null); void api.disconnectSession(s.id, s.connectionId!).catch(onError);
            }}>断开连接（不删除）</button>}
            <button role="menuitem" className="delete-session" onClick={() => choose("delete", s)}>删除</button>
          </div>)}
        </div>)}
      </section>)}
    </div>
    {archive && <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setArchive(null); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-label="已移除服务器的会话" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setArchive(null); } }}>
        <h2>已移除服务器的会话</h2>
        <p className="hint">这些会话来自已删除的服务器，只能查看。</p>
        {archive.length === 0 && <p className="hint">没有这样的会话。</p>}
        {archive.map(({ owner, meta }) => <button className="session-row" key={owner + "/" + meta.id} onClick={() => {
          api.openArchive(owner, meta.id).then(() => setArchive(null)).catch(onError);
        }}>{meta.title}<span className="sub">{meta.connectionName ?? owner} · {folderName(meta.workspace)}</span></button>)}
        <div className="dialog-actions"><button autoFocus onClick={() => setArchive(null)}>关闭</button></div>
      </section>
    </div>}
    {feedback && createPortal(<FeedbackDialog onClose={() => setFeedback(false)} />, document.body)}
    {selecting && <div className="sidebar-select-bar" role="toolbar" aria-label="批量管理会话">
      <span className="count">已选 {picked.size}</span>
      <button className="link" onClick={() => setPicked(visibleIds.every(id => picked.has(id)) ? new Set() : new Set(visibleIds))}>{visibleIds.length && visibleIds.every(id => picked.has(id)) ? "全不选" : "全选"}</button>
      <span className="spacer" />
      {sessions.some(s => picked.has(s.id) && s.archivedAt !== undefined) && <button data-testid="unarchive-picked" onClick={() => void archivePicked(false)}>取消归档</button>}
      <button className="primary" data-testid="archive-picked" disabled={!sessions.some(s => picked.has(s.id) && s.archivedAt === undefined)} onClick={() => void archivePicked(true)}>归档</button>
      <button className="secondary" onClick={stopSelecting}>完成</button>
    </div>}
    {footer}
    {update}
    <div className="sidebar-account">
      <button className="account-trigger" aria-label="侧栏服务器" aria-haspopup="menu" aria-expanded={accountOpen} data-testid="account-trigger"
        title={current ? serverLabel(current) : "服务器与历史"} onClick={() => setAccountOpen(!accountOpen)}>
        <span className="account-avatar" aria-hidden="true">{(current?.name ?? "?").slice(0, 1)}</span>
        <span className="account-name">{current?.name ?? "尚无服务器"}<small>{current ? serverLabel(current).slice(current.name.length + 3) : "添加服务器后开始"}</small></span>
        <Icon name="down" size={14} />
      </button>
      {accountOpen && <div className="account-menu" role="menu" aria-label="服务器与管理" onKeyDown={e => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}>
        <div className="menu-label">服务器</div>
        {connections.map(c => {
          const pending = activity.find(a => a.id === c.id)?.waiting ?? 0;
          return <button key={c.id} role="menuitemradio" aria-checked={c.id === current?.id} onClick={() => { setAccountOpen(false); if (c.id !== current?.id) onSelect?.(c.id); }}>
            <span className="account-row-name">{c.name}<small>{serverLabel(c).slice(c.name.length + 3)}</small></span>
            {pending > 0 && <span className="account-pending">{pending} 个等你处理</span>}
            {c.id === current?.id && <Icon name="check" size={14} />}
          </button>;
        })}
        {!connections.length && <div className="menu-hint">尚无服务器，在设置里添加。</div>}
        <div className="menu-divider" />
        {orphans !== 0 && <button role="menuitem" data-testid="orphan-sessions" onClick={() => { setAccountOpen(false); void api.archivedSessions().then(list => { setOrphans(list.length); setArchive(list); }).catch(onError); }}><Icon name="archive" size={15} />已移除服务器的会话</button>}
        <button role="menuitem" onClick={() => { setAccountOpen(false); setFeedback(true); }}><Icon name="chat" size={15} />反馈…</button>
        <div className="menu-divider" />
        <button role="menuitem" onClick={() => { setAccountOpen(false); onSettings(); }}><Icon name="settings" size={15} />设置<kbd>{shortcutLabel},</kbd></button>
      </div>}
      {waiting > 0 && <button className="attention-count" aria-label="查看其他服务器上等你处理的会话" title="其他服务器上等你处理的会话" onClick={() => api.openAttention(other[0].id).catch(onError)}>{waiting}</button>}
      <button className="icon-button" onClick={onSettings} title={`设置（${shortcutLabel},）`} aria-label="设置"><Icon name="settings" size={16} /></button>
    </div>
    {archiveAsk && <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setArchiveAsk(null); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-label="归档这一组" data-testid="archive-group-confirm" onKeyDown={(e) => { if (e.key === "Escape" && !saving) { e.stopPropagation(); setArchiveAsk(null); } }}>
        <h2>归档「{archiveAsk.label}」里的 {archiveAsk.list.length} 个会话？</h2>
        <p>可以在侧栏最下方「已归档」里找回。正在运行或等你处理的会话会留在原处。</p>
        <div className="dialog-actions"><button className="secondary" autoFocus disabled={saving} onClick={() => setArchiveAsk(null)}>取消</button><button className="primary" data-testid="archive-group-ok" disabled={saving} onClick={() => void archiveGroup()}>归档</button></div>
      </section>
    </div>}
    {action && <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setAction(null); }}>
      <section className="dialog" role="dialog" aria-modal="true" aria-label={action.kind === "rename" ? "重命名会话" : "删除会话"} onKeyDown={(e) => { if (e.key === "Escape" && !saving) { e.stopPropagation(); setAction(null); } }}>
        <h2>{action.kind === "rename" ? "重命名会话" : "删除会话？"}</h2>
        {action.kind === "rename" ? <label>会话标题<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
          : <p>删除「{action.session.title}」的对话记录和还没发出的消息。正在运行的会话和后台任务会先停止，文件夹里的文件会保留。</p>}
        <div className="dialog-actions"><button className="secondary" disabled={saving} onClick={() => setAction(null)}>取消</button><button className={action.kind === "delete" ? "danger" : "primary"} disabled={saving || (action.kind === "rename" && !title.trim())} onClick={save}>{action.kind === "rename" ? "保存" : "删除"}</button></div>
      </section>
    </div>}
  </aside>;
}

/** “3 分钟”“2 小时”“昨天”“5 天”“3/14”: how long ago a conversation was last active, short enough for a sidebar row. */
export function relativeAge(at: number | undefined, now: number): string {
  if (!at) return "";
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时`;
  const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天`;
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
