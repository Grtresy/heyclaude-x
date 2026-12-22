import { useState, type ReactNode } from "react";
import type { Project } from "../../../shared/projects";
import type { Decisions, HistoryView, MemorySettings } from "../../../shared/knowledge";
import type { MemoryView } from "../../../shared/memory-v2";
import type { Connection } from "../../../shared/types";
import { MemoryRecords } from "./MemoryRecords";
import { PrivateHistoryList, ProjectDecisions, type DecisionDraft } from "./Knowledge";
import { Review } from "./Review";
import { reasons, when, type LongTermMemory } from "./LongTermMemory";
import { MemorySettingsPage, OPUS, enableGlobalMemory, levelHint, levelLabel, modelName } from "./MemorySettings";
import { useProjectRead } from "./useProjectRead";
import { Icon } from "../Icon";

const api = window.heyclaude;
export type Segment = "all" | "review" | "decisions" | "records" | "history";
const segments: Record<Segment, string> = { all: "全部", review: "待确认", decisions: "决定", records: "自动整理", history: "参考的对话" };
const clock = (t: number) => {
  const d = new Date(t), today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
};
/** 记忆在这个项目里真正生效：全局开关开着、当前连接已授权、长期记忆已确认启用。 */
export const memoryReady = (view?: MemoryView, settings?: MemorySettings) =>
  !!view && view.active && view.authorized && view.master !== false && settings?.enabled !== false;
export const pendingCount = (view?: MemoryView, candidates = 0) =>
  (view?.rows.filter(r => r.review).length ?? 0) + (view?.pendingDeclarations?.length ?? 0) + candidates;

type Props = {
  p: Project; owner?: Connection; mem: LongTermMemory; settings?: MemorySettings; reloadSettings: () => void;
  mode: "list" | "settings"; setMode: (mode: "list" | "settings") => void; segment: Segment; setSegment: (segment: Segment) => void;
  candidates: number; tick: number; busy: boolean; act: (fn: () => Promise<unknown>) => Promise<void>;
  draft?: DecisionDraft; edit: (draft?: DecisionDraft) => void; decision?: string;
  focus?: { memoryId?: string; memoryVersion?: number; memorySource?: true };
  assist: () => void; onSessionOpen: () => void; notice: string; note: (message: string) => void;
};

/** 项目页「记忆」：没启用时是一张启用引导卡；启用后是状态条、分段列表和「记一条」。设置是这里的子页。 */
export function ProjectMemory(props: Props) {
  const { p, owner, mem, settings, mode, setMode, segment, setSegment, candidates, tick, assist, notice } = props;
  const [decisions, setDecisions] = useState<Decisions>();
  const [history, setHistory] = useState<HistoryView>();
  const [stored, showStored] = useState(false);
  useProjectRead([p.id], tick, 0, async active => {
    try { const value = await api.projectDecisions(p.id); if (active()) setDecisions(value); } catch { /* The list below reports it. */ }
  });
  useProjectRead([p.id, owner?.id], tick, 0, async active => {
    try { const value = await api.memoryHistory(p.id); if (active()) setHistory(value); } catch { if (active()) setHistory(undefined); }
  });
  const view = mem.view;
  if (mode === "settings" && owner)
    return <MemorySettingsPage p={p} owner={owner} mem={mem} settings={settings} reloadSettings={props.reloadSettings}
      act={props.act} busy={props.busy} back={() => setMode("list")}/>;
  const decisionCount = decisions?.records.length ?? 0;
  const decisionsBlock = <ProjectDecisions p={p} draft={props.draft} edit={props.edit} act={props.act} busy={props.busy} tick={tick}
    focus={props.decision} chooseBasis={() => {}} view={() => props.note("项目资料索引已停用，无法打开这段原文。")}/>;
  return <section className="project-memory" data-testid="longterm-panel" aria-label="项目记忆">
    {notice && <p className="ms-notice" role="status">{notice}</p>}
    {!owner ? <>
      <p>添加服务器后才能使用项目记忆。本机保存的决定仍可查看。</p>
      {decisionsBlock}
    </> : !view ? mem.error ? <p className="ms-alert" role="alert">{mem.error} <button className="link" onClick={mem.reload}>重试</button></p>
      : <p role="status">正在核对记忆…</p>
    : !memoryReady(view, settings) ? <>
      <Setup key={JSON.stringify([view.revision, p.access])} {...props} owner={owner} view={view}/>
      {decisionCount > 0 && <div className="pm-stored">
        <Icon name="memory" size={15}/>
        <span>本机已保存 <b>{decisionCount} 条项目决定</b>，启用后才会用在新对话里。</span>
        <button className="link" aria-expanded={stored} onClick={() => showStored(!stored)}>{stored ? "收起" : "先看看"}</button>
      </div>}
      {(stored || props.draft) && decisionsBlock}
    </> : <>
      <Strip view={view} mem={mem} settings={() => setMode("settings")}/>
      {mem.notice && <p className="ms-notice" role="status">{mem.notice}</p>}
      {mem.error && <p className="ms-alert" role="alert">{mem.error}</p>}
      <div className="pm-toolbar">
        <div className="memory-segments" role="tablist" aria-label="记忆内容">
          {(Object.keys(segments) as Segment[]).map(key => {
            const count = key === "review" ? pendingCount(view, candidates) : key === "decisions" ? decisionCount :
              key === "records" ? view.rows.filter(r => !r.review).length : key === "history" ? history?.entries.filter(e => e.included).length ?? 0 : 0;
            return <button key={key} role="tab" aria-selected={segment === key} data-testid={"memory-" + key}
              onClick={() => setSegment(key)}>{segments[key]}{count > 0 && (key === "review" ? <em>{count}</em> : <small>{count}</small>)}</button>;
          })}
        </div>
        <button className="secondary" data-testid="memory-add" onClick={assist}><Icon name="plus" size={14}/>记一条</button>
      </div>
      <Content {...props} owner={owner} view={view} history={history} decisionsBlock={decisionsBlock} decisionCount={decisionCount}/>
    </>}
  </section>;
}

function Content({p, owner, mem, view, segment, candidates, tick, focus, onSessionOpen, note, history, decisionsBlock, decisionCount}:
  Props & { owner: Connection; view: MemoryView; history?: HistoryView; decisionsBlock: ReactNode; decisionCount: number }) {
  const declarations = view.pendingDeclarations ?? [];
  const reviewRows = view.rows.filter(r => r.review).length;
  const pending = pendingCount(view, candidates);
  const historyOn = !!history?.enabled && history.history;
  const records = (preset?: "review") => <div className="long-term">
    <fieldset className="lt-content" disabled={mem.busy} aria-busy={mem.busy} key={JSON.stringify([preset, view.revision, view.expires, view.level])}>
      <MemoryRecords view={view} change={mem.change} owner={owner.id} project={p.id} preset={preset} skipReview={!preset}
        version={focus?.memoryVersion} memorySource={focus?.memorySource} focus={mem.query ? undefined : focus?.memoryId}
        jump={mem.jump && !preset} consumed={mem.consumeJump} query={mem.query} search={mem.search}
        openFile={() => note("项目资料索引已停用，无法打开这段原文。")} onSessionOpen={onSessionOpen}/>
    </fieldset>
  </div>;
  const review = (all: boolean) => <div className="pm-review">
    {declarations.map(d => <article key={d.id} className="pm-card attn" data-testid="pending-declaration">
      <div className="pm-meta"><b>待确认</b><span>以前只给「{owner.name}」用的说明 · {when(d.at)}</span></div>
      <p>{d.text}</p>
      <div className="pm-actions">
        <button className="secondary" disabled={mem.busy} onClick={() => mem.change({ op: "adoptDeclaration", id: d.id })}>采纳为项目决定…</button>
        <button className="link" disabled={mem.busy} onClick={() => mem.change({ op: "dismissDeclaration", id: d.id })}>保持原样</button>
        <small>采纳后其他获准的服务器也能使用；保持原样则只给「{owner.name}」用。</small>
      </div>
    </article>)}
    {reviewRows > 0 && records("review")}
    {historyOn && history && (!all || candidates > 0) && <Review key={p.id + ":" + history.owner} project={p.id} data={history} tick={tick}/>}
    {!all && !pending && !historyOn && <p className="pm-empty">没有需要你确认的内容。</p>}
  </div>;
  if (segment === "review") return review(false);
  if (segment === "decisions") return decisionsBlock;
  if (segment === "records") return records();
  if (segment === "history") return <PrivateHistoryList key={p.id + ":" + owner.id} project={p.id} canReview={false} tick={tick}/>;
  return <>
    {pending > 0 && <><h4 className="pm-heading">待确认<em>{pending}</em></h4>{review(true)}</>}
    <h4 className="pm-heading">决定{decisionCount > 0 && <small>{decisionCount}</small>}</h4>
    {decisionsBlock}
    <h4 className="pm-heading">自动整理{view.rows.some(r => !r.review) && <small>{view.rows.filter(r => !r.review).length}</small>}</h4>
    {records()}
  </>;
}

function Strip({view, mem, settings}: { view: MemoryView; mem: LongTermMemory; settings: () => void }) {
  const { policy: pol, status: s } = view;
  const ready = pol.background && pol.contribute && !!pol.model && view.level === "full";
  const organize = !pol.background ? "不自动整理" : pol.paused ? "自动整理已暂停" :
    `${modelName(pol.model)} 空闲时整理 · 今日 ${s.calls} / ${pol.dailyCalls}`;
  return <>
    <div className="pm-strip" data-testid="lt-status">
      <span className="pm-on"><i aria-hidden="true"/>记忆已开启</span>
      {view.level && <span>{levelLabel[view.level]}</span>}
      <span>{organize}{s.running ? " · 正在整理" : s.lastSuccess ? " · 上次 " + clock(s.lastSuccess) : ""}</span>
      <span className="pm-gap"/>
      {pol.background && <button className="link" data-testid="lt-run" disabled={mem.busy || !ready || pol.paused || !!s.running ||
        s.calls >= pol.dailyCalls || s.reason === "quota"} onClick={() => mem.change({ op: "run" })}>立即整理</button>}
      {pol.background && <button className="link" data-testid="lt-pause" disabled={mem.busy}
        onClick={() => mem.change({ op: pol.paused ? "resume" : "pause" })}>{pol.paused ? "继续" : "暂停"}</button>}
      <button className="secondary" data-testid="memory-settings-open" onClick={settings}><Icon name="settings" size={14}/>记忆设置</button>
    </div>
    {s.reason && <p className="ms-alert">{reasons.get(s.reason) ?? "处理受限，请核对连接和权限。"}</p>}
  </>;
}

/** 启用引导：三步，每步显示是否已满足；最后只弹一次系统确认。 */
function Setup({p, owner, view, settings, reloadSettings, mem, act, busy}: Props & { owner: Connection; view: MemoryView }) {
  const [level, setLevel] = useState<"excerpts" | "full">(p.access === "excerpts" ? "excerpts" : "full");
  const [persistent, setPersistent] = useState(!!p.persistent);
  const [organize, setOrganize] = useState(true);
  const [adjust, setAdjust] = useState(false);
  const [model, setModel] = useState(view.policy.model || OPUS);
  const [limit, setLimit] = useState(String(view.policy.dailyCalls || 10));
  const [error, setError] = useState("");
  const global = settings?.enabled;
  const full = level === "full";
  const quota = Number(limit);
  const validQuota = /^\d+$/.test(limit) && quota <= 1000;
  const models = [OPUS, ...(model !== OPUS ? [model] : [])];
  const renew = p.access !== "local";
  async function enable() {
    setError("");
    await act(async () => {
      try {
        const next = await api.enableProjectMemory(owner.id, p.id, { level, persistent: full && persistent,
          policy: { read: true, contribute: true, background: full && organize, share: false, paused: false, dailyCalls: quota, model } });
        mem.accept(next, "项目记忆已启用。");
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code === "cancelled") return;
        setError(code === "memory_off" ? "全局记忆已关闭，请先完成第 1 步。" : code === "offline" ? "当前服务器离线，请连接后再试。" :
          code === "invalid" ? "这个组合不能启用，请检查发送范围和自动整理。" : "没有启用成功，请稍后重试。");
      }
    });
  }
  return <div className="pm-setup" data-testid="memory-setup">
    <h3>{renew ? "继续使用项目记忆" : "让助手记住这个项目"}</h3>
    <p>{renew ? "当前授权还没有开启长期记忆，或已经过期。确认下面的选择后重新启用。" :
      "开启后，这个项目里的新对话会自动带上项目背景、已确认的决定和整理好的记忆。所有内容都能在这里查看、更正或删除。"}</p>
    <ol>
      <li className={global ? "done" : "now"}>
        <span className="pm-num">{global ? <Icon name="check" size={13}/> : 1}</span>
        <div><b>{global ? "全局记忆已开启" : "先打开全局记忆"}</b><small>在「设置 → 记忆」统一开关，影响所有对话。</small></div>
        {settings && !global && <button className="secondary" disabled={busy}
          onClick={() => void act(async () => { await enableGlobalMemory(settings, p.id); reloadSettings(); mem.reload(); })}>开启</button>}
      </li>
      <li className={global ? "now" : ""}>
        <span className="pm-num">2</span>
        <div><b>允许「{owner.name}」读取这个项目</b>
          <div className="pm-choices" role="radiogroup" aria-label="发送范围">
            {(["excerpts", "full"] as const).map(key => <button key={key} role="radio" aria-checked={level === key}
              data-testid={"setup-" + key} onClick={() => setLevel(key)}>
              <span className="pm-radio" aria-hidden="true"/>
              <b>{levelLabel[key]}{key === "full" && <em>推荐</em>}</b>
              <small>{key === "full" ? "助手还能在对话中主动查记忆、决定和参考的对话。自动整理需要这一档。" : levelHint.excerpts}</small>
            </button>)}
          </div>
          <label className="pm-check"><input type="checkbox" checked={full && persistent} disabled={!full}
            onChange={e => setPersistent(e.target.checked)}/>重启后保持授权<small>不勾选时 24 小时或退出应用后失效</small></label>
        </div>
      </li>
      <li>
        <span className="pm-num">3</span>
        <div><b>自动整理新对话<small>可选</small></b>
          <div className="pm-inline">
            <label className="pm-check"><input type="checkbox" checked={full && organize} disabled={!full}
              onChange={e => setOrganize(e.target.checked)}/>空闲时用 <b>{modelName(model)}</b> 整理，每天最多 <b>{validQuota ? quota : "—"}</b> 次</label>
            {full && organize && <button className="link" aria-expanded={adjust} onClick={() => setAdjust(!adjust)}>{adjust ? "收起" : "调整"}</button>}
          </div>
          {full && organize && adjust && <div className="ms-fields">
            <label>模型<select value={model} onChange={e => setModel(e.target.value)}>
              {models.map(id => <option key={id} value={id}>{modelName(id)}</option>)}</select></label>
            <label>每日上限<input type="number" min={0} max={1000} value={limit} onChange={e => setLimit(e.target.value)}/>次</label>
          </div>}
          <small>{full ? "会把获准的内容发给当前服务器上的模型，可能产生费用。" : "需要「摘要＋按需查询」。"}</small>
        </div>
      </li>
    </ol>
    {!validQuota && <p className="ms-alert" role="alert">每日上限应为 0 到 1000 的整数。</p>}
    {error && <p className="ms-alert" role="alert">{error}</p>}
    <footer>
      <button className="primary" data-testid="enable-memory" disabled={busy || !global || !validQuota} onClick={() => void enable()}>启用项目记忆</button>
      <span>点击后会弹出一次系统确认，列出将发送的内容。</span>
    </footer>
  </div>;
}
