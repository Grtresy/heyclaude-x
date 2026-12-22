/**
 * ⌘K 命令面板：搜索会话（标题、文件夹在本机匹配，正文由 searchSessions 搜索）、项目、操作和设置页。
 * 只是入口：操作走原有的函数和确认（切到「全部放行」仍要确认），不新增任何批准路径。
 * 另含 ⌘/ 快捷键一览。规则见 theme/DESIGN.md。
 */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SessionMeta, SessionSearchHit } from "../../shared/types";
import type { Project } from "../../shared/projects";
import { Icon, type IconName } from "./Icon";
import { folderName, relativeAge } from "./Sidebar";
import { shortcutLabel } from "./host-ui";

const api = window.heyclaude;
export type PaletteAction = { id: string; label: string; icon: IconName; keys?: string; hint?: string; keywords?: string; run: () => void };
export type SessionHit = SessionSearchHit;
type Row = { key: string; group: string; icon: IconName; label: ReactNode; detail?: ReactNode; right?: ReactNode; run: () => void };

const LIMIT = 8;
/** A snippet is raw message text: drop Markdown marks (headings, emphasis, code ticks, quotes, list bullets) for one quiet line. */
const plainSnippet = (text: string) => text.replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "").replace(/\|(?:\s*:?-{2,}:?\s*\|)+/g, " ").replace(/\|/g, " ").replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim();

/** The query's matches in `text`, marked (case-insensitive; the query is plain text, not a pattern). */
function marked(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase(), needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let at = 0;
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + needle.length)) {
    if (i > at) parts.push(text.slice(at, i));
    parts.push(<mark key={i}>{text.slice(i, i + needle.length)}</mark>);
    at = i + needle.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts.length ? parts : text;
}

export function CommandPalette({ sessions, projects, actions, onSession, onHit, onProject, onClose }: {
  sessions: SessionMeta[]; projects: Project[]; actions: PaletteAction[];
  onSession: (id: string) => void; onHit: (hit: SessionHit) => void; onProject: (id: string) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SessionHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const restore = useRef<Element | null>(document.activeElement);
  const [now] = useState(Date.now);
  const q = query.trim();

  useEffect(() => { input.current?.focus(); return () => { (restore.current as HTMLElement | null)?.focus?.({ preventScroll: true }); }; }, []);
  // Message text is searched by the main process; wait for a pause in typing, and drop answers to older queries.
  useEffect(() => {
    if (!q || !api.searchSessions) { setHits([]); setSearching(false); return; }
    let live = true;
    setSearching(true);
    const timer = setTimeout(() => {
      void api.searchSessions(q).then(found => { if (live) setHits(found); }).catch(() => { if (live) setHits([]); })
        .finally(() => { if (live) setSearching(false); });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const needle = q.toLowerCase();
    const sessionRow = (s: SessionMeta, group: string): Row => ({ key: "s:" + s.id, group, icon: "chat", run: () => onSession(s.id),
      label: marked(s.title, q), detail: <>{folderName(s.workspace)}{s.archivedAt !== undefined ? " · 已归档" : ""}</>,
      right: s.needsInput ? <span className="palette-state attn">等你处理</span> : s.running ? <span className="palette-state">运行中</span> : relativeAge(s.updatedAt, now) });
    const usable = sessions.filter(s => !s.starting && s.startError === undefined);
    if (!q) {
      usable.filter(s => s.archivedAt === undefined).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 6).forEach(s => out.push(sessionRow(s, "最近")));
      actions.forEach(a => out.push({ key: "a:" + a.id, group: "操作", icon: a.icon, label: a.label, detail: a.hint, right: a.keys && <kbd>{a.keys}</kbd>, run: a.run }));
      return out;
    }
    const local = usable.filter(s => s.title.toLowerCase().includes(needle) || folderName(s.workspace).toLowerCase().includes(needle))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, LIMIT);
    local.forEach(s => out.push(sessionRow(s, "会话")));
    const seen = new Set(local.map(s => s.id));
    hits.filter(h => !seen.has(h.id)).slice(0, LIMIT).forEach(h => out.push({ key: "h:" + h.id, group: "对话内容", icon: "search", run: () => onHit(h),
      label: h.title, detail: <span className="palette-snippet">{marked(plainSnippet(h.snippet), q)}</span> }));
    projects.filter(p => p.name.toLowerCase().includes(needle)).slice(0, 4).forEach(p => out.push({ key: "p:" + p.id, group: "项目", icon: "folder",
      label: marked(p.name, q), detail: folderName(p.root), run: () => onProject(p.id) }));
    actions.filter(a => (a.label + " " + (a.keywords ?? "")).toLowerCase().includes(needle)).forEach(a => out.push({ key: "a:" + a.id, group: "操作", icon: a.icon,
      label: marked(a.label, q), detail: a.hint, right: a.keys && <kbd>{a.keys}</kbd>, run: a.run }));
    return out;
  }, [q, sessions, hits, projects, actions, now, onSession, onHit, onProject]);

  useEffect(() => { setSelected(0); }, [q]);
  useEffect(() => { if (selected >= rows.length) setSelected(Math.max(0, rows.length - 1)); }, [rows.length, selected]);
  useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: "nearest" }); }, [selected]);

  // Close first, then act once the palette is gone: shortcuts it triggers (查找、终端) ignore keys while an overlay is up.
  const choose = (row?: Row) => { if (!row) return; onClose(); requestAnimationFrame(() => row.run()); };
  return <div className="overlay palette-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="palette" role="dialog" aria-modal="true" aria-label="搜索或跳转" data-testid="command-palette">
      <div className="palette-input"><Icon name="search" size={18} />
        <input ref={input} value={query} placeholder="搜索会话、对话内容、项目，或输入操作…" aria-label="搜索或跳转" role="combobox" aria-expanded="true"
          aria-controls="palette-list" aria-activedescendant={rows[selected] ? "palette-row-" + selected : undefined} spellCheck={false} data-testid="palette-input"
          onChange={e => { if (q !== e.target.value.trim()) setHits([]); setQuery(e.target.value); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Tab") { e.preventDefault(); return; }
            if (e.key === "ArrowDown") { e.preventDefault(); setSelected(s => rows.length ? (s + 1) % rows.length : 0); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setSelected(s => rows.length ? (s - 1 + rows.length) % rows.length : 0); }
            else if (e.key === "Enter") { e.preventDefault(); choose(rows[selected]); }
            else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
          }} />
        {searching && <span className="step-spinner" aria-label="正在搜索对话内容" />}
        <kbd>Esc</kbd>
      </div>
      <div className="palette-list" id="palette-list" role="listbox" ref={list}>
        {!rows.length && <div className="palette-empty">{searching ? "正在搜索对话内容…" : "没有找到匹配的会话、项目或操作"}</div>}
        {rows.map((row, i) => <Fragment key={row.key}>
          {(i === 0 || rows[i - 1].group !== row.group) && <div className="palette-group" role="presentation">{row.group}</div>}
          <div className={"palette-row" + (i === selected ? " selected" : "")} role="option" id={"palette-row-" + i} data-index={i} aria-selected={i === selected}
            onMouseMove={() => { if (i !== selected) setSelected(i); }} onMouseDown={e => e.preventDefault()} onClick={() => choose(row)}>
            <Icon name={row.icon} size={15} />
            <span className="palette-label">{row.label}</span>
            {row.detail && <span className="palette-detail">{row.detail}</span>}
            {row.right && <span className="palette-right">{row.right}</span>}
          </div>
        </Fragment>)}
      </div>
      <div className="palette-foot"><span><kbd>↑</kbd><kbd>↓</kbd>选择</span><span><kbd>↵</kbd>打开</span><span className="spacer" />
        <span><kbd>{shortcutLabel}/</kbd>全部快捷键</span></div>
    </div>
  </div>;
}

const K = shortcutLabel;
const SHEET: Array<[string, Array<[string, string]>]> = [
  ["导航", [["搜索或跳转", K + "K"], ["新对话", K + "N"], ["第 1–9 个会话", K + "1 … " + K + "9"], ["上一个 / 下一个会话", K + "[  " + K + "]"],
    ["设置", K + ","], ["快捷键一览", K + "/"]]],
  ["对话", [["聚焦输入框", K + "L"], ["在对话中查找", K + "F"], ["上一轮 / 下一轮提问", "⌥↑  ⌥↓"], ["停止当前回复", "Esc"],
    ["回复中发消息：等这轮结束再发 / 马上插进这轮", "↵  /  " + K + "↵"], ["上一条消息", "↑（输入框为空时）"]]],
  ["面板", [["打开或关闭运行面板", K + "\\"], ["显示或隐藏终端", K + "J"]]],
];

export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const restore = document.activeElement as HTMLElement | null;
    box.current?.focus();
    return () => restore?.focus?.({ preventScroll: true });
  }, []);
  return <div className="overlay palette-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="shortcut-sheet" role="dialog" aria-modal="true" aria-label="快捷键" tabIndex={-1} ref={box} data-testid="shortcut-sheet"
      onKeyDown={e => { if (e.key === "Tab") { e.preventDefault(); box.current?.querySelector("button")?.focus(); } if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <header><h2>快捷键</h2><button className="icon-button" aria-label="关闭" onClick={onClose}><Icon name="close" /></button></header>
      {SHEET.map(([group, keys]) => <section key={group}><h3>{group}</h3>
        <div className="shortcut-grid">{keys.map(([label, combo]) => <div className="shortcut-row" key={label}>
          <span>{label}</span><kbd>{combo}</kbd></div>)}</div></section>)}
    </div>
  </div>;
}
