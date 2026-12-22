/**
 * Agent 活动时间线的公共部件：每一步的状态、类型、动词和结果。
 * ToolCard（对话里的步骤行）、OperationGroup（一组步骤的摘要）和 RunOverview（运行面板）共用。
 */
import { createContext, useMemo, useRef } from "react";
import type { ToolItem, SessionView } from "../../shared/types";
import type { ToolGroup } from "./toolGroups";
import { Icon, type IconName } from "./Icon";
import { activityCounts, liveOperation } from "./presentation";
import { TOOL_LABEL } from "../../shared/tool-labels";

/** The launch acknowledgement is not the final outcome of a background agent. */
export const BackgroundStates = createContext<ReadonlyMap<string, StepState>>(new Map());
export function useBackgroundStates(view: Pick<SessionView, "items" | "aux" | "live">) {
  // Keep the context stable while text streams, even with active background workers.
  const previous = useRef<ReadonlyMap<string, StepState>>(new Map());
  return useMemo(() => {
    const next = backgroundStates(view);
    if (previous.current.size !== next.size || [...next].some(([id, state]) => previous.current.get(id) !== state)) {
      previous.current = next;
    }
    return previous.current;
  }, [view.items, view.live, view.aux?.backgroundAgents]);
}

function backgroundStates(view: Pick<SessionView, "items" | "aux" | "live">) {
  const states = new Map<string, StepState>();
  for (const item of view.items) {
    if (item.kind !== "notice" || !item.backgroundAgent) continue;
    const { id, state } = item.backgroundAgent;
    states.set(id, state === "completed" ? "done" : state);
  }
  if (view.live) for (const agent of view.aux?.backgroundAgents ?? []) states.set(agent.id, "running");
  return states;
}

/** 一步的状态，用于图标、颜色和读屏文字。 */
export type StepState = "running" | "waiting" | "done" | "failed" | "denied" | "stopped" | "idle";
export function stepState(item: ToolItem, live: boolean): StepState {
  if (item.stoppedByUser || item.delivery?.state === "cancelled") return "stopped";
  if (item.status === "awaiting") return live ? "waiting" : "stopped";
  if (item.status === "running" || item.status === "pending") return live ? "running" : "stopped";
  if (item.status === "denied") return "denied";
  if (item.status === "error") return "failed";
  const result = item.commandResult;
  if (result && result.exitCode !== null && result.exitCode !== 0) return "failed";
  return "done";
}

const STATE_LABEL: Record<StepState, string> = {
  running: "进行中", waiting: "等你确认", done: "已完成", failed: "未成功", denied: "未执行", stopped: "已停止", idle: "",
};

export function StatusIcon({ state }: { state: StepState }) {
  return <span className={`step-status ${state}`} role="img" aria-label={STATE_LABEL[state]} title={STATE_LABEL[state]}>
    {state === "running" ? <span className="step-spinner" />
      : state === "waiting" ? <span className="step-dot" />
      : state === "done" ? <Icon name="check" size={13} />
      : state === "failed" ? <Icon name="close" size={12} />
      : state === "denied" ? <Icon name="ban" size={12} />
      : state === "stopped" ? <span className="step-ring" /> : null}
  </span>;
}

const KIND: Partial<Record<string, IconName>> = {
  bash: "command", monitor: "command", read_file: "file", write_file: "edit", edit_file: "edit", notebook_edit: "edit",
  grep: "search", glob: "search", web_search: "globe", web_fetch: "globe", agent: "agents", todo: "tasks",
  ask_user: "chat", exit_plan_mode: "tasks", lsp: "code", task_output: "terminal", task_stop: "terminal",
  schedule_wakeup: "clock", schedule_task: "clock", list_scheduled_tasks: "clock", update_scheduled_task: "clock", delete_scheduled_task: "clock",
  notify_user: "bell", enter_worktree: "branch", exit_worktree: "branch", read_session: "chat", list_sessions: "chat",
  send_to_session: "chat", start_session: "chat", window_screenshot: "panel",
};
export function KindIcon({ item }: { item: ToolItem }) {
  const name = KIND[item.name] ?? (item.name.startsWith("preview_") ? "panel" : "code");
  return <span className="step-kind"><Icon name={name} size={15} /></span>;
}

/** 时间线上的动词：短、主动，和后面的对象连读成一句话。 */
const VERB: Partial<Record<string, string>> = {
  bash: "运行", monitor: "监视", read_file: "读取", write_file: "写入", edit_file: "编辑", notebook_edit: "编辑",
  grep: "搜索", glob: "查找", web_search: "搜索网页", web_fetch: "抓取", agent: "子代理", todo: "更新计划", lsp: "查询",
};
export const stepVerb = (item: ToolItem) => VERB[item.name] ?? TOOL_LABEL[item.name] ?? "操作";

/** 命令结果：失败时给出退出码；输出行数只在展开后说明（行数不等于测试数）。 */
export function ExitChip({ item }: { item: ToolItem }) {
  const result = item.commandResult;
  if (!result || item.stoppedByUser || result.exitCode === 0) return null;
  return <span className="step-chip bad" data-testid="exit-chip">{result.exitCode === null ? "未正常结束" : `退出码 ${result.exitCode}`}</span>;
}

export function outputSummary(item: ToolItem): string | undefined {
  const result = item.commandResult;
  if (!result) return undefined;
  return [`输出 ${result.outputLines.toLocaleString("zh-CN")} 行`, result.truncated && "输出已截断",
    result.exitCode === null ? "未正常结束" : `退出码 ${result.exitCode}`].filter(Boolean).join(" · ");
}

/** 子代理的说明、类型、步数和此刻在做的事；旧会话没有 agent 字段时从输入和子步骤推出来。 */
export function agentSummary(item: ToolItem, children: ToolGroup[]) {
  const info = item.agent;
  const steps = flatten(children);
  const description = (info?.description || String(item.input.description || "") || "未命名子代理").split("\n")[0];
  const type = info?.subagent_type ?? (typeof item.input.subagent_type === "string" ? item.input.subagent_type : undefined);
  const toolCount = info?.toolCount ?? steps.length;
  const currentId = info?.currentActivity?.id;
  const current = (currentId ? steps.find(s => s.id === currentId) : undefined)
    ?? steps.findLast(s => s.status === "running" || s.status === "pending" || s.status === "awaiting");
  const currentStatus = info?.currentActivity?.status ?? current?.status;
  const now = currentStatus !== "running" && currentStatus !== "pending" ? undefined : current ? liveOperation(current) : info?.currentActivity ? `正在${TOOL_LABEL[info.currentActivity.name] ?? "处理"}…` : undefined;
  return { description, type, toolCount, current, currentStatus, now };
}

function flatten(groups: ToolGroup[]): ToolItem[] {
  return groups.flatMap(({ item, children }) => [item, ...flatten(children)]);
}

/**
 * 一组步骤的一句话摘要。只数顶层步骤：子代理内部的步骤属于子代理，不再重复计数。
 * 状态取最需要关注的一个：等你确认 > 进行中 > 未成功 > 完成。
 */
export function groupSummary(tools: ToolGroup[], live: boolean, background?: ReadonlyMap<string, StepState>): { text: string; state: StepState; start?: number; end?: number } {
  const done: ToolItem[] = [];
  let agents = 0, agentsRunning = 0, running = 0, waiting = 0, failed = 0, denied = 0, stopped = 0;
  let start: number | undefined, end: number | undefined, open = false;
  for (const { item, children } of tools) {
    const nestedWaiting = live && flatten(children).some(c => c.status === "awaiting");
    const state = nestedWaiting ? "waiting" : background?.get(item.id) ?? stepState(item, live);
    if (item.startedAt !== undefined) start = Math.min(start ?? item.startedAt, item.startedAt);
    if (item.endedAt === undefined) open = true; else end = Math.max(end ?? item.endedAt, item.endedAt);
    if (item.name === "agent" && (state === "done" || state === "running" || state === "waiting")) { agents++; if (state === "running" || state === "waiting") agentsRunning++; }
    if (state === "waiting") waiting++;
    else if (state === "running") { if (item.name !== "agent") running++; }
    else if (state === "failed") failed++;
    else if (state === "denied") denied++;
    else if (state === "stopped") stopped++;
    else if (item.name !== "agent") done.push(item);
  }
  const agentText = !agents ? "" : agentsRunning ? `${agents} 个子代理` + (agentsRunning < agents ? `（${agents - agentsRunning} 个已完成）` : "")
    : `${agents} 个子代理已完成`;
  const text = [activityCounts(done, false), agentText, running && `${running} 步进行中`, waiting && `${waiting} 步等你确认`,
    failed && `${failed} 步未成功`, denied && `${denied} 步未执行`, stopped && `${stopped} 步已停止`].filter(Boolean).join("，");
  const state: StepState = waiting ? "waiting" : running || agentsRunning ? "running" : failed ? "failed" : denied ? "denied" : stopped ? "stopped" : "done";
  return { text: text || "处理了 0 个操作", state, start, end: open ? undefined : end };
}
