import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { hitRateText } from "../presentation";
import type { CacheMeter, MemoryAction, MemoryView } from "../../../shared/memory-v2";
import { expired, useMemoryExpiry } from "./useMemoryExpiry";

export type MemoryPanel = { view: MemoryView; change: (action: MemoryAction) => void };
export const when = (time: number) => new Date(time).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const duration = (ms?: number) => ms === undefined ? "暂无记录" : ms < 1000 ? ms + " 毫秒" : (ms / 1000).toFixed(1) + " 秒";
export const reasons = new Map(Object.entries({
  budget:"今日后台调用次数已用完。", quota:"模型服务额度不足，已暂缓。", offline:"当前服务离线，等待恢复连接。",
  source:"原始资料暂时不可用。", denied:"连接或模型授权已失效，请检查设置。", timeout:"上次处理超时。",
  unsupported:"当前服务不支持后台整理。", invalid:"模型返回的内容未通过校验。", cancelled:"上次处理已取消。",
  oversize:"部分资料超过处理上限，尚未整理。", failed:"上次整理失败，请核对资料和设置。",
}));
const success = {
  settings:"已保存记忆设置。", pause:"已暂停自动整理。", resume:"已恢复自动整理。",
  run:"已请求整理，空闲时处理有变化的资料。", stop:"自动整理已关闭，已完成的进度保留。",
  adoptDeclaration:"已采纳为项目决定，其他获准的服务器也能使用。", dismissDeclaration:"已保持原样，这条说明仍只给当前服务器使用。",
  remember:"已保存为项目决定。", correct:"已记下更正。旧记录和依赖同一来源的其他记忆已停止自动使用。",
  forget:"已忘记相关记忆，原始会话和文件保留。", accept:"复核通过，已加入本项目。",
  restore:"已核对来源，旧版内容已恢复为新版本。", promote:"已加入个人偏好。",
  removePreference:"已从个人偏好移除。", import:"已选好会话，可在本页查看整理进度或撤回。", undoBatch:"已撤回这次导入，原始会话保留。",
} satisfies Record<MemoryAction["op"],string>;

/**
 * 当前连接在这个项目里的长期记忆。由项目页按项目挂载，概览、记忆和记忆设置共用这一份视图。
 * 不跨连接或项目复用快照、表单、预览票据或迟到的 IPC 回复。
 */
export function useLongTermMemory(owner: string | undefined, project: string, focus?: string) {
  // A citation opens once per project page, even if a refresh or tab switch remounts the records.
  const [jump, setJump] = useState(!!focus);
  const consumeJump = useCallback(() => setJump(false), []);
  const [view, show] = useState<MemoryView>();
  const [busy, wait] = useState(false);
  const [notice, inform] = useState("");
  const [error, fail] = useState("");
  const generation = useRef(0);
  const reading = useRef(false);
  const saving = useRef(false);
  const selected = useRef(true);
  const query = useRef("");
  const publish = useCallback((value:MemoryView) => {
    if (expired(value.expires)) {
      show(undefined);
      fail("发送授权已过期，请重新启用项目记忆。");
    } else {
      if (!value.active) query.current = "";
      show(value);
    }
  }, []);
  const refresh = useCallback(async () => {
    ++generation.current;
    show(undefined);
    if (!owner) return;
    if (!selected.current) return fail("当前连接已切换。");
    // Indexing can report several changes during one read. Retire the old view at
    // once, but do not start a second batch of source checks until the first returns.
    if (reading.current) return;
    reading.current = true;
    try {
      while (selected.current && !document.hidden && !saving.current) {
        const seq = generation.current;
        try {
          const filter = query.current ? {query:query.current} : focus && /^[a-f0-9-]{32,64}$/.test(focus) ? {focus} : undefined;
          const value = filter ? await window.heyclaude.memoryV2(owner, project, filter) :
            await window.heyclaude.memoryV2(owner, project);
          if (seq === generation.current) publish(value);
        } catch {
          if (seq === generation.current) query.current = "";
          if (seq === generation.current) fail("暂时无法核对长期记忆，请检查连接和项目授权后重试。");
        }
        if (seq === generation.current) break;
      }
    } finally { reading.current = false; }
  }, [owner, project, focus, publish]);
  const reload = useCallback(() => { inform(""); fail(""); void refresh(); }, [refresh]);
  useLayoutEffect(() => {
    selected.current = true;
    if (!owner) { show(undefined); return; }
    const unsubscribe = window.heyclaude.onEvent(e => {
      if (e.type === "memory_progress" && e.projectId === project && e.owner === owner && selected.current && !document.hidden)
        show(old => old?.active && old.revision === e.revision && old.expires === e.expires && !expired(e.expires)
          ? {...old, status:e.status} : old);
      if (e.type === "project_changed" && (!e.projectId || e.projectId === project)) reload();
      if (e.type === "settings") {
        query.current = "";
        selected.current = e.settings.selectedConnectionId === owner;
        reload();
      }
    });
    document.addEventListener("visibilitychange", reload);
    reload();
    return () => {
      ++generation.current;
      selected.current = false;
      unsubscribe?.();
      document.removeEventListener("visibilitychange", reload);
    };
  }, [reload, owner, project]);
  useMemoryExpiry(view?.expires, () => { inform(""); void refresh(); });

  async function change(action:MemoryAction) {
    if (!owner || !view || saving.current || !selected.current || document.hidden) return;
    if (expired(view.expires)) return publish(view);
    const seq = ++generation.current;
    saving.current = true;
    wait(true); inform(""); fail("");
    let result:MemoryView | undefined;
    try { result = await window.heyclaude.memoryV2Change(owner, project, view.revision, action); }
    catch { /* No raw IPC errors: they can include source data or local paths. */ }
    saving.current = false;
    wait(false);
    if (!selected.current) return;
    if (!result || seq !== generation.current || query.current) void refresh();
    else publish(result);
    if (document.hidden) return;
    if (!result) fail("操作未完成，可能已取消、内容不符合要求或版本已变化。请核对最新记录后重试。");
    else if (!expired(result.expires)) inform(success[action.op]);
  }
  /** A view returned by another call (enabling memory) replaces whatever is still loading. */
  function accept(value:MemoryView, message="") { ++generation.current; fail(""); publish(value); inform(message); }
  function search(text:string) { query.current = text.trim(); reload(); }
  return { view, busy, notice, error, jump, consumeJump, query: query.current, change, reload, search, accept, inform };
}
export type LongTermMemory = ReturnType<typeof useLongTermMemory>;

function CacheLine({label,meter}:{label:string;meter?:CacheMeter}) {
  return <div><dt>{label}</dt><dd>{meter?.input ? <>
    <strong>{hitRateText(meter.read/meter.input)}</strong> · 普通输入 {meter.input-meter.read-meter.write} · 缓存读 {meter.read} / 写 {meter.write}
  </> : "暂无缓存明细"}{meter && <> · 已报告 {meter.reports}/{meter.calls} 次</>}</dd></div>;
}

/** 记忆设置里默认折叠的「用量与诊断」。 */
export function MemoryUsage({view}:{view:MemoryView}) {
  const s = view.status;
  return <>
    <dl className="lt-usage" data-testid="lt-usage">
      <div><dt>处理状态</dt><dd>待处理 {Math.max(0, s.pending - s.running - s.failed)} · 运行中 {s.running} · 失败 {s.failed}
        {!!(s.pendingSources || s.pendingEvents) && <> · 待提取 {s.pendingSources ?? 0} 条来源 · 待整理 {s.pendingEvents ?? 0} 条事件</>}</dd></div>
      <div><dt>今日用量（UTC）</dt><dd>调用 {s.calls} 次 · 总输入（含缓存）{s.input} · 输出 {s.output} token · 重试 {s.retries} 次</dd></div>
      <div><dt>今日费用估算</dt><dd>{s.costUSD === undefined ? "服务未报告费用" :
        (s.costUSD > 0 && s.costUSD < 0.000001 ? "不足 0.000001" : Number(s.costUSD.toFixed(6))) + " 美元（SDK 估算）"}
        {!!s.missingCosts && <> · {s.missingCosts} 次暂无费用数据</>}</dd></div>
      <div><dt>最近一次</dt><dd>等待 {duration(s.lastWaitMs)} · 处理 {duration(s.lastDurationMs)}</dd></div>
      <div><dt>累计纠正</dt><dd>{s.corrections} 次</dd></div>
    </dl>
    <dl className="lt-usage" data-testid="lt-cache">
      <CacheLine label="缓存命中 · 合计" meter={s.cache?.total}/>
      <CacheLine label="记忆提取" meter={s.cache?.extract}/>
      <CacheLine label="跨会话整理" meter={s.cache?.consolidate}/>
    </dl>
    <p>只统计当前项目和连接在本次授权范围内的记忆任务。命中率按 token 计算：缓存读取量除以普通输入、缓存读取和写入之和。缺少明细的调用不参与计算。</p>
  </>;
}
