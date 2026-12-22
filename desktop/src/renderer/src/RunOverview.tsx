/**
 * 运行面板的「概览」：这一会话的计划、子代理、改动和上下文，一屏看完。
 * 只读视图：点击条目跳到对应的面板标签，不在这里做任何操作。
 */
import { useMemo } from "react";
import type { FileChange, SessionView } from "../../shared/types";
import { groupConversation, hasAwaitingTool } from "./toolGroups";
import { backgroundAgents } from "./background-agents";
import { useBackgroundStates, agentSummary, StatusIcon, stepState } from "./activity";
import { TodoPanel } from "./InteractionCard";
import { DiffCount } from "./ToolCard";
import { Elapsed } from "./CallDuration";
import { contextMeter, formatTokens } from "./presentation";
import type { PaneTab } from "./SidePane";

const MAX_AGENTS = 8;
const MAX_CHANGES = 6;

export function RunOverview({ view, changes, onTab }: { view: SessionView; changes: FileChange[]; onTab: (tab: PaneTab) => void }) {
  const todos = view.aux?.todos ?? [];
  const agents = useMemo(() => {
    const background = new Set(backgroundAgents(view.items, view.aux?.backgroundAgents).map(a => a.id));
    const all = groupConversation(view.items).filter(({ item }) => item.kind === "tool" && item.name === "agent")
      .map(({ item, children }) => ({ item: item as Extract<typeof item, { kind: "tool" }>, children, background: background.has(item.id) }));
    // Running first, then the most recent.
    const running = new Set(view.aux?.backgroundAgents?.map(a => a.id));
    const on = (item: { id: string; status: string }) => Number(running.has(item.id) || isActive(item.status));
    // Running ones in the order they started, then finished ones newest first.
    return [...all.filter(a => on(a.item)), ...all.filter(a => !on(a.item)).reverse()].slice(0, MAX_AGENTS);
  }, [view.items, view.aux?.backgroundAgents]);
  const states = useBackgroundStates(view);
  const active = (item: { id: string; status: string }) => view.live && (states.get(item.id) === "running" || isActive(item.status));
  const context = view.aux?.context;
  const empty = !todos.length && !agents.length && !changes.length && !context;
  return <div className="run-overview" data-testid="run-overview">
    {empty && <div className="pane-empty">Agent 开始工作后，这里会显示计划、子代理和改动。</div>}
    {todos.length > 0 && <section className="overview-section" aria-label="计划">
      <h4>计划</h4>
      <TodoPanel todos={todos} progress />
    </section>}
    {agents.length > 0 && <section className="overview-section" aria-label="子代理">
      <h4>子代理<span>{agents.some(a => active(a.item)) ? `${agents.filter(a => active(a.item)).length} 个进行中` : "均已结束"}</span></h4>
      <div className="overview-agents">{agents.map(({ item, children, background }) => {
        const info = agentSummary(item, children);
        // A background agent's call ends at launch; it is running while the server still lists it.
        const state = view.live && hasAwaitingTool(children) ? "waiting" : states.get(item.id) ?? stepState(item, view.live);
        return <div className={`overview-agent ${state}`} key={item.id} title={info.description}>
          <StatusIcon state={state} />
          <b>{info.description}</b>
          {/* C6: the agent type (local-task …) stays in the expanded card in the conversation. */}
          {background && <span className="step-chip">后台</span>}
          <span className="overview-agent-now">{state === "waiting" ? "有一步等你确认" : state === "running" && info.now ? info.now : `${info.toolCount} 步`}</span>
          <span className="overview-agent-time"><Elapsed start={item.startedAt} end={background ? undefined : item.endedAt} running={view.live && active(item)} /></span>
        </div>;
      })}</div>
    </section>}
    {changes.length > 0 && <section className="overview-section" aria-label="改动">
      <h4>改动<span>{changes.length} 个文件</span></h4>
      <div className="overview-changes">
        {changes.slice(0, MAX_CHANGES).map(change => <button key={change.path} className="overview-change" onClick={() => onTab("changes")} title={change.path}>
          <span className="mono">{change.path}</span><DiffCount diff={change.diff} /></button>)}
        {changes.length > MAX_CHANGES && <button className="link" onClick={() => onTab("changes")}>查看全部 {changes.length} 个文件</button>}
      </div>
    </section>}
    {context && <ContextSection context={context} />}
  </div>;
}

const isActive = (status: string) => status === "running" || status === "pending" || status === "awaiting";

function ContextSection({ context }: { context: NonNullable<NonNullable<SessionView["aux"]>["context"]> }) {
  const meter = contextMeter(context);
  const compactAt = context.autoCompactTokens ? Math.min(100, context.autoCompactTokens / context.maxTokens * 100) : undefined;
  return <section className="overview-section" aria-label="上下文">
    <h4>上下文<span className={meter.level}>{meter.percent}%</span></h4>
    <div className={`overview-meter ${meter.level}`} title={meter.title}>
      <i style={{ width: `${meter.percent}%` }} />
      {compactAt !== undefined && <b style={{ left: `${compactAt}%` }} aria-hidden="true" />}
    </div>
    <div className="overview-meter-text">
      <span>{formatTokens(context.usedTokens)} / {formatTokens(context.maxTokens)} tokens</span>
      {context.autoCompactTokens && <span>{formatTokens(context.autoCompactTokens)} 时自动压缩</span>}
    </div>
  </section>;
}
