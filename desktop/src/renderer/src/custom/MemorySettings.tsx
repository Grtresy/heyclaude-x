import { useState, type ReactNode } from "react";
import type { AccessLevel, Project } from "../../../shared/projects";
import type { MemorySettings } from "../../../shared/knowledge";
import type { MemoryPolicy, MemoryView } from "../../../shared/memory-v2";
import type { Connection } from "../../../shared/types";
import { HistoryInitialization } from "./HistoryInitialization";
import { PersonalPreferences } from "./MemoryRecords";
import { MemoryUsage, reasons, when, type LongTermMemory } from "./LongTermMemory";
import { Icon } from "../Icon";

const api = window.heyclaude;
/** 授权档位的显示名。取值不变。 */
export const levelLabel: Record<AccessLevel, string> = { local: "不发送", excerpts: "只发摘要", full: "摘要＋按需查询" };
export const levelHint: Record<AccessLevel, string> = {
  local: "记忆只留在本机，对话里用不到。",
  excerpts: "新对话自动带上项目概览和相关记忆。",
  full: "新对话自动带上项目概览和相关记忆，助手还能在对话中主动查记忆、决定和参考的对话。",
};
export const OPUS = "claude-opus-5-5";
export const modelName = (id: string) => id === OPUS ? "Opus 5.5" : id || "未设置";
const validModel = (id: string) => /^[a-zA-Z0-9][\w./:-]{0,199}$/.test(id);

export function Switch({label, hint, checked, disabled, onChange, testId, children}: {
  label: string; hint?: ReactNode; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; testId?: string; children?: ReactNode;
}) {
  return <label className="ms-row">
    <span className="ms-text"><b>{label}</b>{hint && <small>{hint}</small>}{children}</span>
    <input type="checkbox" role="switch" className="ms-switch" data-testid={testId} checked={checked} disabled={disabled}
      onChange={e => onChange(e.target.checked)}/>
  </label>;
}

/** 把全局「使用记忆」打开。项目里的提示直接给出这个开关，不必跳到设置。 */
export function enableGlobalMemory(settings: MemorySettings, project: string) {
  const { revision, projectPreferences, projectOverview, ...opts } = settings;
  return api.saveMemorySettings(revision, { ...opts, enabled: true }, project, projectPreferences, projectOverview);
}

type Props = {
  p: Project; owner: Connection; mem: LongTermMemory; settings?: MemorySettings; reloadSettings: () => void;
  act: (fn: () => Promise<unknown>) => Promise<void>; busy: boolean; back: () => void;
};

/** 记忆页里的「记忆设置」子页：发多少 → 新对话带什么 → 谁来整理。需要确认的改动集中到底部。 */
export function MemorySettingsPage(props: Props) {
  const view = props.mem.view;
  return <section className="memory-settings" data-testid="memory-settings">
    <div className="ms-head">
      <button className="ms-back" onClick={props.back}><Icon name="right" size={14}/>返回记忆</button>
      <h3>记忆设置</h3><span>{props.p.name} · {props.owner.name}</span>
    </div>
    {props.mem.notice && <p className="ms-notice" role="status">{props.mem.notice}</p>}
    {props.mem.error && <p className="ms-alert" role="alert">{props.mem.error}</p>}
    <Body key={view ? JSON.stringify([view.revision, view.level, view.expires, view.persistent]) : "loading"} {...props} view={view}/>
  </section>;
}

function Body({p, owner, mem, settings, reloadSettings, act, busy, view}: Props & {view?: MemoryView}) {
  const active = !!view?.active && !!view.authorized;
  const full = p.access === "full";
  const canRead = p.enabled && !p.unavailable;
  const base = view?.policy;
  const [draft, set] = useState<MemoryPolicy | undefined>(() => base && { ...base,
    share: !view?.folder && !view?.persistent && base.share, background: full && base.contribute && base.background });
  const [limit, setLimit] = useState(String(base?.dailyCalls ?? 10));
  const [importing, setImporting] = useState(false);
  const quota = Number(limit);
  const validQuota = /^\d+$/.test(limit) && quota <= 1000;
  const next = draft && { ...draft, model: draft.background ? (draft.model.trim() || OPUS) : draft.model.trim(),
    dailyCalls: validQuota ? quota : draft.dailyCalls, paused: draft.background && draft.paused };
  const changes = !base || !next || !active ? [] : [
    ...(["read", "share", "contribute", "background"] as const).filter(k => base[k] !== next[k]).map(k => ({
      read: "整理好的记忆", share: "其他项目的个人偏好", contribute: "记下新对话", background: "空闲时整理" }[k] + (next[k] ? "：开" : "：关"))),
    ...(base.dailyCalls !== next.dailyCalls ? ["每日上限 " + base.dailyCalls + " → " + next.dailyCalls] : []),
    ...(next.background && base.model !== next.model ? ["模型：" + modelName(next.model)] : []),
  ];
  const draftOf = (patch: Partial<MemoryPolicy>) => draft && set({ ...draft, ...patch });
  const instant = (patch: { projectPreferences?: boolean; projectOverview?: boolean }) => {
    if (!settings) return;
    const { revision, projectPreferences, projectOverview, ...opts } = settings;
    void act(async () => {
      try { await api.saveMemorySettings(revision, opts, p.id, patch.projectPreferences ?? projectPreferences, patch.projectOverview ?? projectOverview); }
      finally { reloadSettings(); mem.reload(); }
    });
  };
  const allow = (level: AccessLevel, persistent = false) => void act(async () => {
    await api.allowProject(p.id, owner.id, level, false, level === "full" && persistent);
    mem.reload();
  });
  // 只改授权会重置长期记忆。记忆已启用时，改范围或长期授权都走一次确认的启用接口，保留其余设置。
  const rescope = (level: AccessLevel, persistent: boolean) => {
    if (level === "local") {
      if (active && !confirm("改为「不发送」后，项目记忆会停用，之后需要重新启用。继续吗？")) return;
      return allow("local");
    }
    if (!active || !base) return allow(level, persistent);
    const keep = level === "full" && persistent, organize = level === "full" && base.background;
    void act(async () => {
      try {
        const next = await api.enableProjectMemory(owner.id, p.id, { level, persistent: keep,
          policy: { ...base, background: organize, paused: organize && base.paused, share: !keep && base.share } });
        mem.accept(next, level === "full" || !base.background ? "已更新发送范围。" : "已改为只发摘要，自动整理已关闭。");
      } catch (e) { if ((e as { code?: string })?.code !== "cancelled") throw e; }
    });
  };
  const needs = active ? undefined : "启用项目记忆后可调整";
  const models = [OPUS, ...(base?.model && base.model !== OPUS ? [base.model] : [])];
  return <>
    {settings && !settings.enabled && <div className="ms-banner">
      <span>全局记忆已关闭，这个项目的记忆不会生效。</span>
      <button className="secondary" disabled={busy} onClick={() => void act(async () => { await enableGlobalMemory(settings, p.id); reloadSettings(); mem.reload(); })}>开启全局记忆</button>
    </div>}
    {!view && !mem.error && <p role="status">正在核对记忆设置…</p>}

    <div className="ms-group">
      <h4>发给服务器多少<small>只影响「{owner.name}」</small></h4>
      <div className="ms-levels">
        <div className="memory-segments" role="radiogroup" aria-label="发送范围">
          {(["local", "excerpts", "full"] as AccessLevel[]).map(level => <button key={level} role="radio" aria-checked={p.access === level}
            data-testid={"access-" + level} disabled={busy || (!canRead && level !== "local")}
            onClick={() => { if (p.access !== level) rescope(level, !!p.persistent); }}>{levelLabel[level]}</button>)}
        </div>
        <p>{levelHint[p.access]}{p.access !== "local" && (view?.persistent ? " 重启后仍然有效。" : view?.expires ? " 有效至 " + when(view.expires) + "。" : "")}</p>
      </div>
      <Switch label="重启后保持授权" checked={!!p.persistent} disabled={busy || !full || !canRead} onChange={on => rescope("full", on)}
        hint={full ? "关闭时 24 小时或退出应用后失效。开启后不能使用其他项目的个人偏好。" : "只在「摘要＋按需查询」下可用。"}/>
    </div>

    <div className="ms-group" id="ms-include">
      <h4>新对话会带上</h4>
      <Switch label="项目概览" testId="brief-enabled" checked={!!settings?.projectOverview} disabled={busy || !settings}
        hint="目标、进展、下一步和已确认的决定。" onChange={on => instant({ projectOverview: on })}/>
      <Switch label="整理好的记忆" testId="lt-read" checked={!!draft?.read} disabled={busy || !active}
        hint={needs ?? "按问题找出相关的决定和记录。"} onChange={on => draftOf({ read: on })}/>
      <Switch label="表达偏好" testId="inherit-preferences" checked={!!settings?.projectPreferences} disabled={busy || !settings}
        hint="沿用「设置 → 记忆」中的语言、详略和排版。" onChange={on => instant({ projectPreferences: on })}/>
      <Switch label="从项目确认的个人偏好" testId="lt-share" checked={!!draft?.share}
        disabled={busy || !active || !!view?.persistent || !!view?.folder}
        hint={needs ?? (view?.persistent ? "重启后保持授权时不能使用。" : "只共享你确认过的一句话，不带项目内容。")}
        onChange={on => draftOf({ share: on })}/>
      {active && view && base?.share && <details className="ms-more">
        <summary><Icon name="right" size={13}/>管理已确认的个人偏好（{view.preferences.length} 条）</summary>
        <PersonalPreferences view={view} change={mem.change}
          permissions={() => document.getElementById("ms-include")?.scrollIntoView({ block: "start", behavior: "smooth" })}/>
      </details>}
    </div>

    <div className="ms-group">
      <h4>自动整理</h4>
      <Switch label="记下新对话" testId="lt-contribute" checked={!!draft?.contribute} disabled={busy || !active}
        hint={needs ?? "只在本机排队，不会立即发送。"} onChange={on => draftOf({ contribute: on, ...(on ? {} : { background: false }) })}/>
      <Switch label="空闲时用模型整理" testId="lt-background" checked={!!draft?.background} disabled={busy || !active || !full || !draft?.contribute}
        hint={needs ?? (!full ? "需要「摘要＋按需查询」。" : !draft?.contribute ? "需要先打开「记下新对话」。" :
          "获准内容会发给服务器上的模型，可能产生费用，已发送的内容无法收回。")}
        onChange={on => draftOf({ background: on })}/>
      {draft?.background && <div className="ms-fields">
        <label>模型<select data-testid="lt-model" value={draft.model.trim() || OPUS} disabled={busy}
          onChange={e => draftOf({ model: e.target.value })}>
          {models.map(id => <option key={id} value={id}>{modelName(id)}</option>)}</select></label>
        <label>每日上限<input data-testid="lt-quota" type="number" min={0} max={1000} value={limit} disabled={busy}
          onChange={e => setLimit(e.target.value)}/>次</label>
        <small>按 UTC 日计。上限为 0 时不会调用模型。</small>
      </div>}
      {!validQuota && <p className="ms-alert" role="alert">每日上限应为 0 到 1000 的整数。</p>}
      {next?.background && !validModel(next.model) && <p className="ms-alert" role="alert">模型名无效，请重新选择。</p>}
      <div className="ms-row">
        <span className="ms-text"><b>从以前的对话导入</b><small>{needs ?? (!full ? "需要「摘要＋按需查询」。" : "挑选过去的项目对话，一次性整理进项目记忆。")}</small></span>
        <button className="secondary" data-testid="lt-history" disabled={busy || !active || !full} aria-expanded={importing}
          onClick={() => setImporting(!importing)}>{importing ? "收起" : "选择对话…"}</button>
      </div>
      {importing && active && view && <div className="ms-import long-term">
        <HistoryInitialization view={view} change={mem.change} owner={owner.id} project={p.id}/>
      </div>}
    </div>

    {active && view && <details className="ms-group ms-more">
      <summary><Icon name="right" size={13}/>用量与诊断<span>今日调用 {view.status.calls} 次{view.status.reason ? " · " + (reasons.get(view.status.reason) ?? "处理受限") : ""}</span></summary>
      <div className="long-term"><MemoryUsage view={view}/></div>
    </details>}

    {active && view?.policy.background && <div className="ms-group">
      <div className="ms-row">
        <span className="ms-text"><b>停止自动整理</b><small>清空待处理队列，已整理的记忆保留。再次开启需要重新确认。</small></span>
        <button className="link danger" data-testid="lt-stop" disabled={busy} onClick={() => mem.change({ op: "stop" })}>停止并清空…</button>
      </div>
    </div>}

    {changes.length > 0 && <div className="ms-save" data-testid="ms-save">
      <i aria-hidden="true"/><span>改了 {changes.length} 项：{changes.join("、")}</span>
      <button className="link" disabled={busy} onClick={() => { set(base && { ...base }); setLimit(String(base?.dailyCalls ?? 10)); }}>撤销</button>
      <button className="primary" data-testid="lt-save" disabled={busy || mem.busy || !validQuota || !next || next.background && !validModel(next.model)}
        onClick={() => next && mem.change({ op: "settings", value: next })}>确认更改…</button>
    </div>}
  </>;
}
