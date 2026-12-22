import { Location, OPEN_INSTRUCTIONS, instructionAttention, instructionSummary } from "./custom/Location";
import { ShareInbox, IncomingShare, type ShareJob, type Selection } from "./custom/ShareInbox";
import { shortcutKey, shortcutLabel, windows } from "./host-ui";
import { CommandPalette, ShortcutSheet, type PaletteAction, type SessionHit } from "./CommandPalette";
import { MemoryCard } from "./MemoryCard";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TerminalRunner, setVisible as setTerminalVisible, useTerminalVisible } from "./terminal-visibility";
import { concreteEffort } from "../../shared/effort";
// The embedded terminal (xterm) loads the first time it is opened.
const TerminalPanel = lazy(() => import("./TerminalPanel"));
import type { AuthMode, ChatItem, EffortLevel, Connection, FileChange, MainEvent, Mode, RemoteState, SpaceActivity, SessionMeta, SessionView, Settings, TodoItem, ToolItem, UserItem } from "../../shared/types";
import { AUTH_MESSAGE, availableConnections, settingsNeedSetup, updateRemoteStates, visibleRemoteState } from "../../shared/connections";
import { AuthAction, RemoteProgress } from "./RemoteProgress";
import { Message } from "./Message";
import { HeldPeerCard, HeldPeerHistory } from "./HeldPeerMessage";
import { isHeldPeerItem, type HeldPeerItem } from "../../shared/peer-messages";
import { NextStepCard, PlanReturn, ReviewSession, TodoPanel } from "./InteractionCard";
import { BackgroundStates, useBackgroundStates } from "./activity";
import { ToolCard } from "./ToolCard";
import { SettingsDialog } from "./SettingsDialog";
import { TasksDialog } from "./TasksDialog";
import { Icon, QueueClock } from "./Icon";
import { useNavigation } from "./custom/navigation";
import {ReplayButton} from "./custom/MemoryReplay";
import { ConversationMemory } from "./custom/Knowledge";
import { AnswerEvidence, delivered } from "./custom/Evidence";
import { type LibraryPage, ProjectLibrary, ProjectLinks, useProjects } from "./custom/Projects";
import { projectSurface, memoryCommand, type MemoryFeedback } from "../../shared/memory-v2";
import type { Project } from "../../shared/projects";
import { DraftFiles, type LoadDraft, StartScope, WorkspaceBar, RetainedFiles, WelcomeTitle, shortTime } from "./custom/Surfaces";
import { draftScope } from "../../shared/types";
import type { DraftOptions, DraftSummary, ChatDraft, Surface, FirstMessage, StartRestore } from "../../shared/types";
import { Sidebar, folderName } from "./Sidebar";
import { BYPASS_CONFIRM, Composer, MODES, type ComposerHandle } from "./Composer";
import { useDraft } from "./draft";
import { SideQuestionCard } from "./SideQuestionCard";
import { SidePane, type PaneTab } from "./SidePane";
import { OperationGroup } from "./OperationGroup";
import { compactionText, deliveryNote, duration, groupOperations, shortWorkingLabel, workingLabel, reuseEntries, turnBlocks, turnSideQuestionsText, turnUsageText, type PresentationEntry } from "./presentation";
import { FindContext, NO_FIND, findItems, useRevealed, type FindState } from "./find";
import { FindBar } from "./FindBar";
import { BrandMark } from "./BrandMark";
import { TurnRail } from "./TurnRail";
import { FileMenu } from "./FileMenu";
import { ForkActions } from "./ForkMenu";
import type { FileMenu as FileMenuHandler, OpenFile } from "./Message";
import { ScrollFollow } from "./follow";
import type { ToolGroup } from "./toolGroups";
import { renderStats } from "./renderStats";
import { UpdateButton, UpdateLine, useUpdateStatus } from "./UpdateViews";

import { ThumbnailWorkspace } from "./ToolThumbnail";
import { cacheStats, cacheTtlMs } from "./cache-stats";
import { CacheExpiry } from "./CacheExpiry";
import { applyStartDraft, useCreatePluginRequests, type StartDraft } from "./plugins/start-draft";
import { SessionCost } from "./SessionCost";
import { SessionHeader } from "./SessionHeader";

const api = window.heyclaude;

/**
 * D4: the project instructions. A line above the composer only when they need the user (aux.instructionState is
 * attention, worded by its reason); otherwise the dialog opens from the location dialog (OPEN_INSTRUCTIONS).
 * Its diagnostics (index, delivery, budget) fold into 详情.
 */
function InstructionPanel({session,status,attention,summary,generation}:{session:string;status:string;attention?:string;summary:string;generation?:number}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view,setView] = useState<Awaited<ReturnType<typeof api.instructions>>>();
  const [error,setError] = useState("");
  async function load(action?:Parameters<typeof api.instructions>[1]) {
    if (!dialog.current?.open) dialog.current?.showModal();
    try {
      setView(await api.instructions(session,action));
      setError("");
    } catch (e) { setError(String((e as Error).message)); }
  }
  useEffect(()=>{ if (dialog.current?.open) void load(); },[status,session,generation]);
  const loader = useRef(load);
  loader.current = load;
  useEffect(()=>{
    const open = () => void loader.current();
    window.addEventListener(OPEN_INSTRUCTIONS,open);
    return ()=>window.removeEventListener(OPEN_INSTRUCTIONS,open);
  },[]);
  return <>
    {attention && <button type="button" className="background-chip instruction-chip" data-testid="instruction-chip" title="查看项目指令" onClick={()=>void load()}>
      <Icon name="alert" size={13} />{attention}<span>查看</span></button>}
    <dialog ref={dialog} className="instruction-panel" aria-label="项目指令">
      <form method="dialog"><button className="secondary" style={{float:"right"}}>关闭</button></form>
      <h3>项目指令</h3>
      {error && <p role="alert">{error}</p>}
      {view && <>
        <p>{attention ?? "现在：" + summary}{view.entries.some(row=>row.error?.includes("不完整")) && "，可在下方「详情」里补读"}</p>
        <div className="instruction-actions">
          {view.project && <button className="secondary" disabled={view.disabled} onClick={()=>void load(view.trusted?"revoke":"trust")}>{view.trusted?"撤销项目信任":"信任项目…"}</button>}
          <button className="secondary" onClick={()=>void load("reload")}>重新加载</button>
          <button className="secondary" onClick={()=>void load("toggle")}>{view.disabled?"恢复项目指令":"本会话停用"}</button>
        </div>
        {view.entries.map(row=><details key={row.source}>
          <summary>{row.source==="personal"?"个人指令":row.source} {row.error}</summary>
          <small>{row.directory==="@personal"?"所有会话":(row.directory==="."?"项目根目录":row.directory)+" 及子目录"} {row.modified ? new Date(row.modified).toLocaleString() : ""}</small>
          <pre>{row.text}</pre>
        </details>)}
        <details className="instruction-details" data-testid="instruction-details"><summary>详情</summary>
          <p>状态 · {view.status} · 约 {Math.ceil(view.entries.reduce((n,row)=>n+new Blob([row.text]).size,0)/4)} tokens</p>
          {view.index && <details><summary>指令文件 · {{ready:"已发现",partial:"不完整",scanning:"发现中"}[view.index.state]} · {view.index.files.length} 个{view.index.truncated>0 && "，另有 "+view.index.truncated+" 个未展示"}</summary>
            <pre>{view.index.files.join("\n")}</pre></details>}
          {view.delivery && <p>主对话 · {view.delivery}</p>}
          {view.scope && <p>上次命令 · {view.scope}</p>}
          {view.paused && <p>上次暂停原因 · {view.paused}</p>}
          {view.entries.some(row=>row.error?.includes("不完整")) && <button className="secondary" onClick={()=>void load("more")}>补读 64 KiB</button>}
        </details>
      </>}
    </dialog>
  </>;
}
/** D4: what the server logged for an error or notice (a log path, for example), folded under the readable message. */
function Diagnostic({ text }: { text: string }) {
  return <details className="diagnostic" data-testid="diagnostic"><summary>诊断信息</summary><pre>{text}</pre></details>;
}
/**
 * A8: a first message that did not start its conversation. It stays above the composer (its text is back in the box)
 * until the user sends again or closes it; 重试 sends what is in the box, like pressing Enter.
 */
function StartFailure({ reason, retry, close }: { reason: string; retry: () => void; close: () => void }) {
  return <div className="start-failed-bar" role="alert" data-testid="start-failed">
    <Icon name="alert" size={14} /><span>上次没发出去：{reason}</span>
    <button type="button" className="link" data-testid="start-failed-retry" onClick={retry}>重试</button>
    <button type="button" className="link muted" data-testid="start-failed-close" onClick={close}>关闭</button>
  </div>;
}
const EMPTY: SessionView = { meta: null, items: [], status: "idle", live: false };
const SUGGESTIONS = ["解释这个项目的结构", "运行测试并修复失败", "找出 TODO 并整理成清单"];

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [setupError,setSetupError]=useState(false);
  const [activity, setActivity] = useState<SpaceActivity[]>([]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [storedView, setView] = useState<SessionView>(EMPTY);
  const [settingsDialog, setSettingsDialog] = useState<{ initialPage?: "servers"; initialConnectionId?: string; initialAdvanced?: boolean } | null>(null);
  const [showTasks, setShowTasks] = useState(false);
  // 提示条可以带一个操作（例如批量归档后的「撤销」）。只有文字时仍然传字符串。
  // A8: kept here (not in the start page) so it survives visiting another conversation and coming back.
  const [startFailure, setStartFailure] = useState<{ key: string; reason: string }>();
  const [toast, setToast] = useState<string | { text: string; action?: { label: string; run: () => void } } | null>(null);
  const [pane, setPane] = useState<PaneTab | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [remoteStates, setRemoteStates] = useState<RemoteState[]>([]);
  const connections = settings ? availableConnections(settings) : [];
  const selected = connections.find(c => c.id === settings?.selectedConnectionId) ?? connections[0];
  const visibleId = storedView.meta ? storedView.meta.connectionId : selected?.id;
  const visibleConnection = connections.find(c => c.id === visibleId);
  const visibleState = visibleRemoteState(remoteStates, visibleId);
  const memory = visibleConnection?.kind === "ssh" && visibleState?.step === "ready" ? visibleState.memory : undefined;
  const view = memory ? { ...storedView, aux: { tasks: [], ...storedView.aux, memory } } : storedView;
  const needsAuth = visibleState?.authStatus === "unknown" || visibleState?.authStatus === "logged-out";
  const remoteState = visibleState && visibleState.step !== "idle" && (visibleState.step !== "ready" || needsAuth) ? visibleState : undefined;
  // For live sessions the single delayed banner owns transient health-check errors.
  const retrying = view.live && remoteState?.step === "error" && remoteState.problem?.retryStopped === false;
  const nav = useNavigation();
  const [starting, setStarting] = useState(false);
  const [draftOff,setDraftOff]=useState<boolean>();
  const newDraft = useRef<(() => void) | null>(null);
  const scope = draftScope(selected);
  // One destination per connection. The storage discriminator stays at the draft/session boundary.
  const [homes,setHomes]=useState<Record<string,{kind:Surface;projectId?:string;token?:string}>>({});
  const home=homes[scope];
  const surface: Surface = view.meta ? view.meta.surface ?? "code" : view.recoveredChat ? "chat" :
    view.startRestore ? view.startRestore.chat ? "chat" : "code" : home?.kind??"chat";
  const library=useProjects(scope);
  const returning=view.recoveredChat??view.startRestore;
  const [folders, setFolders] = useState<Record<string, string>>({});
  const projectId=view.meta ? view.meta.projectId : returning ? returning.projectId : home?.projectId;
  const project=library.records.find(p=>p.id===projectId);
  const selectedDraft=useRef(new Map<string,string>());
  const draftSlot=JSON.stringify([scope,projectId]);
  const setHome=(mode:Surface,id?:string,token?:string)=>setHomes(prev=>({...prev,[scope]:{kind:mode,projectId:id,token}}));
  function openLibrary(id?:string) {
    nav.dismiss();
    library.open({project:id});
  }
  const consumedRestore = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (view.meta && surface==="chat" && view.meta.connectionId===selected?.id) selectedDraft.current.delete(draftSlot);
  }, [view.meta?.id, view.meta?.connectionId, scope, surface, view.archive]);
  const [focusRequest, setFocusRequest] = useState(0);
  const startLock = useRef(false);
  const connectionIds = JSON.stringify(connections.map(c => c.id));
  const [updateStatus, setUpdateStatus] = useUpdateStatus();
  const appRoot = useRef<HTMLDivElement>(null);
  const [compactChat, setCompactChat] = useState(() => storage()?.getItem(COMPACT_CHAT_KEY) === "true");
  const [sidebarWidth, setSidebarWidth] = useState<number | undefined>(() => {
    const saved = Number(storage()?.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX ? saved : undefined;
  });
  const searchRef = useRef<HTMLInputElement>(null);
  // Stable across renders (issue #19): it reaches every row, and a new function each time defeated their memo.
  const fail = useCallback((e: unknown) => {
    const message = String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    if (message !== "服务器内存不足") setToast(message);
  }, []);
  const setMode = useCallback((mode: Mode) => { api.setMode(mode).catch(fail); }, [fail]);
  const openServerSettings = (initialConnectionId?: string, initialAdvanced = false) => setSettingsDialog({ initialPage: "servers", initialConnectionId, initialAdvanced });

  function login() {
    if (visibleConnection?.kind !== "ssh") return;
    openServerSettings(visibleConnection.id, true);
  }
  function retryAuth() {
    if (visibleConnection?.kind === "ssh") void api.authStatus(visibleConnection.id).catch(fail);
  }
  async function loadSettings(){
    setSetupError(false);
    try {setSettings(await api.getSettings());}
    catch(error){setSetupError(true);fail(error);}
  }
  useEffect(() => {
    void Promise.allSettled([loadSettings(), api.listSessions().then(setSessions).catch(fail), api.spaceActivity().then(setActivity).catch(fail), api.getView().then(setView).catch(fail)])
      .then(() => api.takeStateWarnings()).then((warnings) => { if (warnings.length) setToast(warnings.join("\n")); }).catch(fail);
    return api.onEvent((e: MainEvent) => {
      if (e.type === "view") setView(v => ({ ...e.view, items: [...e.view.items],
        promptSuggestion: e.view.live && e.view.status === "ready" && v.meta?.localId === e.view.meta?.localId ? v.promptSuggestion : undefined }));
      else if (e.type === "prompt_suggestion") setView(v => v.live && v.status === "ready" && v.meta?.localId === e.localId ? { ...v, promptSuggestion: { text: e.text } } : v);
      else if (e.type === "status") setView((v) => ({ ...v, status: e.status, promptSuggestion: undefined, ...(e.meta ? { meta: e.meta } : {}), ...(e.live !== undefined ? { live: e.live } : {}) }));
      else if (e.type === "sessions") { setSessions(e.sessions); setActivity(e.activity); }
      else if (e.type === "settings") setSettings(e.settings);
      else if (e.type === "remote_state") setRemoteStates((states) => updateRemoteStates(states, e.state));
      else if (e.type === "connection_restored") setToast("已重新连接");
      else if (e.type === "state_warning" || e.type === "link_notice") setToast(e.message);
      else if (e.type === "aux") setView((v) => ({ ...v, aux: e.aux }));
      else if (e.type === "item") setView((v) => {
        const i = v.items.findIndex((x) => x.id === e.item.id);
        const items = i < 0 ? [...v.items, e.item] : v.items.map((x, j) => (j === i ? e.item : x));
        return { ...v, items, promptSuggestion: e.item.kind === "user" ? undefined : v.promptSuggestion };
      });
    });
  }, []);
  useEffect(() => {
    let active = true;
    for (const id of JSON.parse(connectionIds) as string[]) {
      void api.remoteState(id).then(state => {
        if (active) setRemoteStates(states => states.some(s => s.connectionId === id) ? states : [...states, state]);
      }).catch(fail);
    }
    return () => { active = false; };
  }, [connectionIds, fail]);
  useEffect(() => {
    const online = () => { void api.networkOnline().catch(fail); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);
  // Like Claude Desktop: switching to another app closes open menus (the native popovers do not do this themselves).
  useEffect(() => {
    const blur = () => document.querySelectorAll<HTMLElement>(":popover-open").forEach(p => p.hidePopover());
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, []);
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(null), typeof toast === "string" ? 5000 : 10000); return () => clearTimeout(t); } }, [toast]);
  useEffect(() => { document.title = (view.meta ? view.meta.title+" · " : "")+"heyClaude X"; }, [view.meta?.title]);

  const defaultWorkspace = surface === "code"
    ? (view.startRestore&&consumedRestore.current!==view.startRestore.key?view.startRestore.workspace:undefined)??(!view.archive && view.meta && view.meta.connectionId === selected?.id ? view.meta.workspace : folders[scope]) : undefined;
  const choiceKey=projectId?scope+":"+projectId:surface==="code"&&defaultWorkspace ? scope+":"+JSON.stringify(defaultWorkspace) : scope;
  function chooseFolder(dir: string) {
    if (selected) setFolders(prev => ({ ...prev, [scope]: dir }));
  }
  // Issue #84: a new conversation that did not start reopens the start page in its own folder.
  useEffect(() => {
    if (returning) setHome(surface,returning.projectId);
    if (view.startRestore && !view.startRestore.chat) chooseFolder(view.startRestore.workspace);
  }, [view.startRestore?.key,view.recoveredChat?.draftId]);
  function openFolder(dir:string,p?:Project) {
    nav.dismiss();
    setHome("code",p?.id,crypto.randomUUID());
    if(dir)chooseFolder(dir);
    else setFolders(previous=>{const next={...previous};delete next[scope];return next;});
    setPane(null);
    library.open(undefined);
    setFocusRequest(n=>n+1);
    return api.showStart();
  }
  async function fromProject(p:Project) {
    if(!selected||startLock.current||p.unavailable)return;
    startLock.current=true;
    try { await openFolder(p.root,p); }
    finally { startLock.current=false; }
  }
  async function start(first: FirstMessage, chat?: ChatDraft) {
    if (!selected || startLock.current) throw new Error("请稍候再试");
    startLock.current = true;
    setStarting(true);
    try {
      if (surface === "chat") {
        if (!chat) throw new Error("草稿尚未就绪");
        await api.startChat(chat, crypto.randomUUID(), first,first.memoryOff);
        if(selectedDraft.current.get(draftSlot)===chat.draftId) selectedDraft.current.delete(draftSlot);
        return;
      }
      const dir = defaultWorkspace || await api.pickWorkspace();
      if (!dir) throw new Error("请选择工作文件夹");
      await api.newSession(dir, selected.id, first, scope, projectId,first.memoryOff,!defaultWorkspace);
      chooseFolder(dir);
    } finally { startLock.current = false; setStarting(false); }
  }
  function selectConnection(id: string) {
    if (!settings) return;
    void api.saveSettings({ selectedConnectionId: id }).catch(error => {
      fail(error);
      void api.getSettings().then(setSettings).catch(fail);
    });
  }
  // Plugins only: "创建插件" opens the start page in the plugin folder with the guide in the composer.
  const pluginOwner = useRef<string>("");
  const consumedPlugin = useRef<number | undefined>(undefined);
  const draftRequest = useCreatePluginRequests(dir => { pluginOwner.current = scope; setHome("code"); chooseFolder(dir); setSettingsDialog(null); setShowTasks(false); void api.showStart().catch(fail); });
  async function privateChat(){
    if(!selected||startLock.current)return;
    startLock.current=true;
    try {
      const chat=await api.prepareChat(selected.id,undefined,undefined,true);
      await api.saveDraftOptions(selected.id,"chat:"+chat.draftId,{...startOptions(settings?.model??"",settings?.effort,settings?.mode??"auto",view.aux),memoryOff:true});
      selectedDraft.current.set(JSON.stringify([scope,undefined]),chat.draftId);
      setHome("chat",undefined,crypto.randomUUID());
      setPane(null);
      await api.showStart();
      setFocusRequest(n=>n+1);
    } finally {startLock.current=false;}
  }
  function showStart() {
    nav.dismiss();
    if (startLock.current && !starting) return;
    library.open(undefined);
    setSettingsDialog(null); setShowTasks(false);
    if (!projectId && surface === "chat" && !view.meta && newDraft.current && !startLock.current) {
      newDraft.current();
      setFocusRequest(n => n + 1);
      return;
    }
    setPane(null);
    void (async()=>{
      const ownsLock=!startLock.current;
      if(ownsLock)startLock.current=true;
      try {
        const draft=selected?await api.prepareChat(selected.id,undefined,undefined,true):undefined;
        if(draft)selectedDraft.current.set(JSON.stringify([scope,undefined]),draft.draftId);
        setHome("chat",undefined,draft?.draftId);
        await api.showStart();
        setFocusRequest(n=>n+1);
      } finally {if(ownsLock)startLock.current=false;}
    })().catch(fail);
  }
  const continuation=useRef<{token:string;link:string}|undefined>(undefined);
  // 项目记忆在这个对话里的状态。标题栏位置、记忆浮层和位置详情只用这一份，说法见 DESIGN.md。
  const memoryState:{short:string;detail:string;on:boolean}|undefined=!project?undefined
    : !project.enabled||project.unavailable?{short:"项目不可用",detail:"项目文件夹不可用，暂时用不了项目记忆",on:false}
    : (view.meta?view.meta.memoryOff:draftOff)?{short:"本次不用记忆",detail:"这次对话不使用记忆",on:false}
    : library.memoryEnabled===false?{short:"全局记忆已关闭",detail:"全局记忆已关闭，可在 设置 → 记忆 打开",on:false}
    : !view.meta&&draftOff===undefined?{short:"",detail:"正在读取…",on:false}
    : project.access==="local"?{short:"记忆未开启",detail:"项目记忆未开启，可在项目的「记忆」页启用",on:false}
    : !view.meta?{short:"记忆待开始",detail:"项目记忆已开启，开始对话后生效",on:false}
    : !view.live?{short:"记忆待连接",detail:"项目记忆已开启，连上服务器后生效",on:false}
    : !view.aux?.projectContext?{short:"记忆不可用",detail:"这台服务器不支持项目记忆",on:false}
    : {short:"记忆已开启",detail:"项目记忆已开启 · "+(project.access==="full"&&view.aux.projectContext==="full"?"摘要＋按需查询":"只发摘要"),on:true};
  // 项目已被移除时，位置名本身就是「项目不可用」，不再重复。
  const memoryLabel=memoryState?.short??"";
  async function continueAt(folder?:string,p?:Project){
    if(startLock.current||!selected||!view.meta)throw Error("请稍后重试");
    startLock.current=true;
    try{
      const {draftId,link}=await api.continueAt(selected.id,scope,view.meta.id,folder,p?.id);
      const token=crypto.randomUUID();
      continuation.current={token,link};
      if(draftId)selectedDraft.current.set(JSON.stringify([scope,undefined]),draftId);
      if(folder)chooseFolder(folder);
      setHome(draftId?"chat":"code",p?.id,token);
      setPane(null);
      await api.showStart();
      setFocusRequest(n=>n+1);
    }finally{startLock.current=false;}
  }
  function restartHere(){
    if(project)void fromProject(project).catch(fail);
    else if(view.meta&&surface==="code"&&!projectId)void openFolder(view.meta.workspace).catch(fail);
    else showStart();
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector(".overlay,dialog[open]")) return;
      if (shortcutKey(e) && !e.altKey) {
        if (e.key.toLowerCase() === "n") { e.preventDefault(); showStart(); }
        if (e.key === ",") { e.preventDefault(); nav.dismiss(); setSettingsDialog({}); }
        if (e.key === "\\") { e.preventDefault(); setPane((p) => p ? null : view.archive ? "background" : "overview"); }
      } else if (e.key === "Escape" && !nav.drawer && !document.querySelector(".sidebar-search-wrap,.session-menu,.file-menu,.environment-menu") && view.live && view.status === "busy" && !document.querySelector(".overlay, :popover-open")) {
        e.preventDefault(); void api.interrupt().catch(fail);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [defaultWorkspace, scope, view.meta?.id, view.live, view.status, view.archive, surface, nav.drawer, projectId, starting]);
  useEffect(() => { nav.dismiss(); }, [view.meta?.id, view.startRestore?.key, selected?.id, settingsDialog, showTasks]);

  // ⌘K 命令面板、⌘/ 快捷键一览、⌘1–9 与 ⌘[ ⌘] 切换会话、⌘L 聚焦输入框。弹窗（模态）开着时不响应；
  // 项目页是非模态的，这些仍可用。会话顺序取侧栏当前显示的顺序。
  const [palette, setPalette] = useState(false);
  const [sheet, setSheet] = useState(false);
  useEffect(() => { setPalette(false); setSheet(false); }, [scope]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || !shortcutKey(e) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "k") {
        if (document.querySelector("dialog:modal, .overlay:not(.palette-overlay)")) return;
        e.preventDefault(); nav.dismiss(); setSheet(false); setPalette(p => !p); return;
      }
      if (document.querySelector("dialog:modal, .overlay")) return;
      if (k === "/") { e.preventDefault(); setSheet(true); return; }
      if (k === "l") {
        const box = document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
        if (box && !library.page) { e.preventDefault(); box.focus(); }
        return;
      }
      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>(".sidebar .session-entry:not(.archived) > .session-row"));
      const go = (row?: HTMLButtonElement) => { if (!row) return; e.preventDefault(); library.open(undefined); row.click(); };
      if (/^[1-9]$/.test(e.key) && !e.shiftKey) go(rows[Number(e.key) - 1]);
      else if (e.key === "[" || e.key === "]") {
        const at = rows.findIndex(r => r.classList.contains("active"));
        go(at < 0 ? rows[0] : rows[at + (e.key === "]" ? 1 : -1)]);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [library.page]);
  // The project page covers the conversation but not the sidebar: going to another conversation leaves it.
  useEffect(() => { library.open(undefined); }, [view.meta?.id]);
  const [target, setTarget] = useState<SessionHit>();
  useEffect(() => {
    if (!target) return;
    const timer = setTimeout(() => setTarget(undefined), 5000);
    return () => clearTimeout(timer);
  }, [target]);
  useEffect(() => { setTarget(undefined); }, [scope]);
  const openFromPalette = (id: string) => { library.open(undefined); setTarget(undefined); void api.openSession(id).catch(fail); };
  const openHit = (hit: SessionHit) => {
    library.open(undefined);
    setTarget(hit);
    void api.openSession(hit.id).catch(error => {
      setTarget(current => current === hit ? undefined : current);
      fail(error);
    });
  };
  /** A shortcut the conversation itself handles (find, terminal), as if pressed. */
  const press = (key: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: !windows, ctrlKey: windows, bubbles: true }));
  const currentMode = view.aux?.mode ?? settings?.mode ?? "auto";
  // 反馈对话框画在侧栏里（portal 到 body），⌘K 也能打开。
  const [feedback, setFeedback] = useState(false);
  const paletteActions: PaletteAction[] = [
    { id: "new", label: "新对话", icon: "plus", keys: shortcutLabel + "N", run: showStart },
    ...(view.meta && !view.archive && !library.page ? [
      { id: "overview", label: "打开运行面板", icon: "panelRight", keys: shortcutLabel + "\\", keywords: "概览 计划 子代理", run: () => setPane("overview") },
      { id: "find", label: "在对话中查找", icon: "search", keys: shortcutLabel + "F", run: () => press("f") },
      { id: "terminal", label: "显示或隐藏终端", icon: "terminal", keys: shortcutLabel + "J", run: () => press("j") },
    ] satisfies PaletteAction[] : []),
    // Only the entry point changes: switching into 全部放行 asks exactly as the mode menu does.
    ...(view.meta && view.live && !library.page ? MODES.filter(m => m.id !== currentMode && !(view.meta?.taskId && m.id === "plan")).map((m): PaletteAction => ({ id: "mode:" + m.id, label: "审批模式：" + m.label, icon: "shield",
      hint: m.hint, keywords: "切换审批模式 权限", run: () => { if (m.id === "bypass" && !window.confirm(BYPASS_CONFIRM)) return; setMode(m.id); } })) : []),
    ...(["light", "dark", "system"] as const).filter(t => (settings?.theme ?? "system") !== t).map((t): PaletteAction => ({ id: "theme:" + t,
      label: "外观：" + { light: "浅色", dark: "深色", system: "跟随系统" }[t], icon: "palette", keywords: "主题 切换外观 深色模式",
      run: () => void api.saveSettings({ theme: t }).then(setSettings).catch(fail) })),
    { id: "projects", label: "打开项目", icon: "folder", keywords: "记忆 项目库", run: () => library.open({}) },
    ...(selected ? [{ id: "tasks", label: "定时任务", icon: "clock", keywords: "定时 自动运行 计划任务", run: () => { nav.dismiss(); setShowTasks(true); } }] satisfies PaletteAction[] : []),
    { id: "settings", label: "设置", icon: "settings", keys: shortcutLabel + ",", run: () => { nav.dismiss(); setSettingsDialog({}); } },
    ...([["general", "通用"], ["appearance", "外观"], ["servers", "服务器"], ["personal", "个性化"], ["memory", "记忆"], ["files", "文件与工具"], ["notifications", "通知"],
      ["mobile", "手机访问"], ...(window.heyPluginSwitch ? [["plugins", "插件"] as const] : []), ["about", "关于"]] as const)
      .map(([page, label]): PaletteAction => ({ id: "settings:" + page, label: "设置 · " + label, icon: "settings", keywords: "设置 偏好" + (page === "about" ? " 更新 版本" : page === "files" ? " 权限 文件夹" : ""),
        run: () => { window.sessionStorage?.setItem("heyclaude.settingsCategory", page); nav.dismiss(); setSettingsDialog({}); } })),
    { id: "feedback", label: "反馈", icon: "chat", keywords: "问题 建议 GitHub", run: () => { nav.dismiss(); setFeedback(true); } },
    { id: "keys", label: "快捷键一览", icon: "info", keys: shortcutLabel + "/", run: () => setSheet(true) },
  ];

  const [incoming,setIncoming]=useState<ShareJob>();
  async function acceptShare(destination:string,selection:Selection){
    if(!selected||startLock.current||incoming)throw Error("请稍后再试");
    startLock.current=true;
    try{
      let key:string;
      if(destination.startsWith("s:")){
        const id=destination.slice(2);
        if(!sessions.some(s=>s.id===id&&s.connectionId===selected.id))throw Error("会话不可用");
        if(view.meta?.id!==id||view.archive)await api.openSession(id);
        key="session:"+id;
      }else if(destination.startsWith("p:")){
        const p=library.records.find(p=>p.id===destination.slice(2)&&p.enabled&&!p.unavailable);
        if(!p)throw Error("项目不可用");
        await openFolder(p.root,p);
        key="project:"+p.id;
      }else{
        const chat=await api.prepareChat(selected.id,undefined,undefined,true);
        selectedDraft.current.set(JSON.stringify([scope,undefined]),chat.draftId);
        setHome("chat",undefined,chat.draftId);
        await api.showStart();
        key="draft:"+chat.draftId;
      }
      setPane(null);
      let claimed=false;
      const job={...selection,owner:selected.id,key,claim(){
        if(claimed)return false;
        claimed=true;
        clearTimeout(timeout);
        setIncoming(undefined);
        return true;
      }};
      const timeout=setTimeout(()=>{
        if(job.claim())setToast("目标还没准备好，文件仍在「收到的文件」里。");
      },15000);
      setIncoming(job);
    }finally{startLock.current=false;}
  }
  // The one title bar: where this conversation works (project or folder), then the conversation's own header.
  const memoryTrigger = view.meta && !view.archive && selected ? <ConversationMemory key={view.meta.id}
    owner={selected.id} id={view.meta.id} off={view.meta.memoryOff} live={view.live} fresh={privateChat} fail={fail}
    project={projectId ? project?.name ?? "项目不可用" : undefined} scope={memoryState?.detail} active={memoryState?.on} global={library.memoryEnabled!==false}
    manage={projectId ? () => library.open({ project: projectId, tab: "longterm" }) : undefined}
    settings={() => { window.sessionStorage?.setItem("heyclaude.settingsCategory", "memory"); nav.dismiss(); setSettingsDialog({}); }}/> : null;
  const locationChip = (view.meta||projectId) ? <div className="project-chip" title={view.aux?.worktree?.path??view.meta?.worktree?.path??view.meta?.workspace??project?.root}>
    {projectId?<button data-testid="project-chip" onClick={()=>openLibrary(projectId)}>
      <Icon name="folder" size={15}/><span>{project?.name??"项目不可用"}</span><small>{memoryLabel}</small>
    </button>:<><Icon name="folder" size={15}/><span>{surface==="chat"?"未选文件夹":folderName(view.meta!.workspace)}</span></>}
    {view.meta&&!view.archive&&selected&&selected.id===view.meta.connectionId&&
      <Location key={view.meta.id} view={view} name={selected.name} owner={selected.id} projects={library.records}
        memory={memoryState?.detail??""} again={restartHere} move={continueAt} fail={fail}/>}
  </div> : null;
  return <IncomingShare.Provider value={incoming?.owner===selected?.id?incoming:undefined}><div className={["app", compactChat && "compact-chat", !nav.visible && "nav-closed", nav.drawer && "nav-drawer"].filter(Boolean).join(" ")} ref={appRoot} style={sidebarWidth ? { ["--sidebar-width" as string]: `${sidebarWidth}px` } : undefined}>
    {nav.drawer && <button className="nav-backdrop" aria-label="关闭侧栏" onClick={nav.closeDrawer} />}
    <SidebarResizer root={appRoot} width={sidebarWidth} onWidth={setSidebarWidth} />
    <Sidebar inbox={/Macintosh/.test(navigator.userAgent)&&<ShareInbox key={selected?.id} server={selected?.name} dismiss={nav.dismiss}
        projects={library.records} sessions={sessions.filter(s=>!!selected&&!s.archivedAt&&s.connectionId===selected.id)} accept={acceptShare}/>}
      projectLinks={<ProjectLinks library={library} open={openLibrary} start={selected?p=>void fromProject(p).catch(fail):undefined}/>}
      projects={library.records} feedback={feedback} onFeedback={setFeedback} onDismiss={nav.drawer ? nav.closeDrawer : undefined} key={"sidebar:" + selected?.id} selectedConnectionId={selected?.id} activity={activity} onSelect={selectConnection} sessions={sessions} selected={view.meta?.id} ready={!!settings} searchRef={searchRef}
      onStart={showStart} onPalette={() => { nav.dismiss(); setSheet(false); setPalette(true); }} states={remoteStates} connections={connections} onSettings={() => setSettingsDialog({})} onTasks={() => setShowTasks(true)} onError={fail}
      prefs={settings?.sidebar} onNotice={(text, action) => setToast(action ? { text, action } : text)} footer={<UpdateLine status={updateStatus} />} update={<UpdateButton status={updateStatus} onError={fail} />}
      onPrefs={settings ? (sidebar) => { setSettings({ ...settings, sidebar }); api.saveSettings({ sidebar }).then(setSettings).catch(fail); } : undefined} />
    <main className="main" inert={nav.drawer || !!library.page}>
      <WorkspaceBar project={view.meta ? <div className="titlebar-slot" ref={setHeaderSlot} /> : locationChip} onWaiting={() => {
        const local = sessions.find(s => s.needsInput);
        const remote = activity.find(a => a.id !== selected?.id && a.waiting);
        if (local) void api.openSession(local.id).catch(fail);
        else if (remote) void api.openAttention(remote.id).catch(fail);
      }} nav={nav} waiting={sessions.filter(s => s.needsInput).length + activity.filter(a => a.id !== selected?.id).reduce((n,a) => n + a.waiting,0)} />
      {!settingsDialog && !retrying && remoteState && <div className="remote-status-bar"><RemoteProgress state={remoteState} compact
        name={visibleConnection?.name ?? view.meta?.connectionName} onLogin={login} onRetry={retryAuth} onOpen={visibleConnection ? () => openServerSettings(visibleConnection.id) : undefined} /></div>}
      {view.memoryLow && selected && <MemoryCard retryLabel={view.reviewFirstMessage ? "返回输入框" : undefined} numbers={view.memoryLow} sessions={sessions.filter(s => s.connectionId === selected.id)}
        onClose={id => api.disconnectSession(id, selected.id)} onRetry={() => api.retrySession(selected.id)} onError={fail} />}
      {view.meta ? <Conversation searchHit={target?.id === view.meta.id ? target : undefined} reconnectState={remoteState} key={JSON.stringify([view.archive, view.meta.connectionId, view.meta.localId ?? view.meta.id])} view={view} serverName={visibleConnection?.name ?? view.meta.connectionName} authMode={visibleConnection?.authMode} mode={view.aux?.mode ?? settings?.mode ?? "auto"}
        evidenceOpen={!view.archive&&!view.meta.forkedFrom&&selected&&selected.id===view.meta.connectionId&&(!projectId||project)?library.open:undefined}
        onMode={setMode} onError={fail} onRestart={restartHere} pane={pane} setPane={setPane} onNotice={setToast}
        headerSlot={headerSlot} location={locationChip} memory={memoryTrigger} />
        : !settings?<div className="welcome" role="status">{setupError?
          <button className="secondary" onClick={()=>void loadSettings()}>重新读取本机设置</button>:"正在读取本机设置…"}</div>
        : <StartScope projectId={projectId} key={JSON.stringify([surface, scope, projectId, home?.token, view.startRestore?.key])}
          owner={selected?.id} surface={surface} existingId={view.recoveredChat?.draftId ?? view.startRestore?.chat?.draftId}
          remembered={home?.token ? selectedDraft.current.get(draftSlot) : undefined}
          onSelectDraft={id=>selectedDraft.current.set(draftSlot,id)} onError={fail}>
          {(load,chat) => <Welcome newDraft={newDraft} failure={{startFailure, setStartFailure}}
            initialReference={continuation.current&&continuation.current.token===home?.token?continuation.current.link:undefined}
            consumeReference={()=>{continuation.current=undefined;}}
            origin={scope} projects={library.records}
            associate={p=>void fromProject(p).catch(fail)} reportMemory={setDraftOff} project={project} boundId={projectId} openLibrary={openLibrary} onMemory={result=>{
            setToast(result.notice);
            if(result.open)library.open({project:projectId,tab:"longterm",memoryId:result.memoryId,memoryVersion:result.memoryVersion,memorySource:result.memorySource});
          }} key={chat?.draftId ?? choiceKey} chat={chat} load={load} scope={choiceKey}
            consumePlugin={n => { consumedPlugin.current = n; }} surface={surface} focusRequest={focusRequest} draftRequest={pluginOwner.current === scope && consumedPlugin.current !== draftRequest?.n ? draftRequest : undefined}
          consumeRestore={key => { consumedRestore.current = key; }}
          restore={consumedRestore.current === view.startRestore?.key || (chat && chat.draftId !== view.startRestore?.chat?.draftId) ? undefined : view.startRestore} onFolder={dir=>{
            if(dir===undefined){setHome("chat",undefined,crypto.randomUUID());void api.showStart().catch(fail);}
            else void openFolder(dir).catch(fail);
          }} model={settings?.model ?? ""} effort={settings?.effort} mode={settings?.mode ?? "auto"} aux={view.aux} onError={fail} connections={connections} selected={selected} states={remoteStates} workspace={defaultWorkspace} starting={starting}
          needsSetup={!!settings && settingsNeedSetup(settings)} onStart={start} onSettings={() => openServerSettings(selected?.id)}
          onSelect={selectConnection} onLogin={login} onRetry={retryAuth} />}
        </StartScope>}
    </main>
    {library.page && <ProjectLibrary key={JSON.stringify([scope,view.meta?.id,surface,projectId])} library={library} owner={selected} sessions={sessions}
      start={p=>void fromProject(p).catch(fail)}/>}
    {settingsDialog && settings && <SettingsDialog compactChat={compactChat} onSettings={setSettings} onCompactChat={enabled => {
      setCompactChat(enabled);
      storage()?.setItem(COMPACT_CHAT_KEY, String(enabled));
    }} settings={settings} states={remoteStates} {...settingsDialog} updateStatus={updateStatus} onUpdate={setUpdateStatus} onClose={() => setSettingsDialog(null)} />}
    {showTasks && <TasksDialog key={"tasks:" + selected?.id} onClose={() => setShowTasks(false)} lastWorkspace={settings?.lastWorkspace} onOpenSession={(id) => { setShowTasks(false); api.openSession(id).catch(fail); }} />}
    {palette && <CommandPalette sessions={sessions} projects={library.records} actions={paletteActions}
      onSession={openFromPalette} onHit={openHit} onProject={id => library.open({ project: id })} onClose={() => setPalette(false)} />}
    {sheet && <ShortcutSheet onClose={() => setSheet(false)} />}
    {toast && <div className="toast" role="alert" onClick={() => setToast(null)}>{typeof toast === "string" ? toast : <>{toast.text}
      {toast.action && <button type="button" className="toast-action" onClick={e => { e.stopPropagation(); const run = toast.action!.run; setToast(null); run(); }}>{toast.action.label}</button>}</>}</div>}
  </div></IncomingShare.Provider>;
}

function startOptions(model:string,effort:EffortLevel|null|undefined,mode:Mode,aux?:SessionView["aux"]):DraftOptions {
  const offered=aux?.model?.models?.find(m=>m.id===model||m.resolved===model)?.efforts;
  return {model,effort:concreteEffort(effort,offered),mode:mode==="bypass"?"ask":mode};
}

function Welcome({ newDraft,origin,initialReference,consumeReference,projects,associate,reportMemory, boundId, project, openLibrary, onMemory, surface, chat, load, scope, consumeRestore, consumePlugin, connections, selected, states, workspace, onFolder, starting, needsSetup, onStart, onSettings, onSelect, onLogin, onRetry, model, effort, mode, aux, focusRequest, draftRequest, restore, failure, onError }: {
  origin:string;initialReference?:string;consumeReference:()=>void;projects:Project[];associate:(project:Project)=>void;
  onMemory:(result:MemoryFeedback)=>void;
  reportMemory:(off:boolean|undefined)=>void; boundId?:string; project?:Project; openLibrary:(id?:string)=>void;
  newDraft: React.RefObject<(() => void) | null>; load:LoadDraft; scope:string; consumeRestore:(key:string)=>void; consumePlugin:(n:number)=>void;
  chat?: ChatDraft; surface: Surface; connections: Connection[]; selected?: Connection; states: RemoteState[]; workspace?: string;
  /** Issue #84: a new conversation that did not start, opened from the sidebar: its message goes back in the box. */
  restore?: StartRestore;
  /** A8: the start failure and the draft it belongs to, kept by App across leaving the start page. */
  failure: { startFailure?: { key: string; reason: string }; setStartFailure: (value?: { key: string; reason: string }) => void };
  onLogin: () => void; onRetry: () => void;
  starting: boolean; needsSetup: boolean; model: string; effort?: EffortLevel; mode: Mode; aux?: SessionView["aux"]; focusRequest: number; draftRequest?: StartDraft;
  onStart: (first: FirstMessage, chat?: ChatDraft) => Promise<void>; onSettings: () => void; onSelect: (id: string) => void;
  onFolder: (dir?: string) => void; onError: (error: unknown) => void;
}) {
  const [choice,setChoice]=useState<Partial<DraftOptions>>({});
  const [menu, setMenu] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  useEffect(() => { if (surface === "code" && draftRequest) { applyStartDraft(composer.current,draftRequest); consumePlugin(draftRequest.n); } }, [draftRequest?.n]);
  // Issue #83: the start page keeps one draft per server, text and images, like a conversation's.
  const isChat = surface === "chat";
  const draftId=chat?"chat:"+chat.draftId:isChat?"offline-chat":scope?"code:"+scope:"start";
  const draft=useDraft(draftId,selected?.id,onError,true,!!draftRequest,isChat?undefined:restore?.key);
  // List drafts only after the previous editor's debounced changes have reached the main process.
  const switchDraft=useCallback(async (id?:string)=>{
    if (await draft.flush()) await load(id,!id);
  },[draft.flush,load]);
  useEffect(()=>{
    if (!chat) return;
    newDraft.current=()=>void switchDraft().catch(onError);
    return ()=>{newDraft.current=null;};
  },[chat,newDraft,switchDraft,onError]);
  useLayoutEffect(()=>{
    if(!draft.seed)return;
    if(initialReference)consumeReference();
    const saved=restore?.options??draft.options??chat?.options;
    setChoice({...saved,...(saved?.mode==="bypass"?{mode:"ask" as const}:{}),...(draft.memoryOff?{memoryOff:true}:{})});
  },[draft.seed]);
  useEffect(()=>{if(focusRequest&&draft.seed)composer.current?.focus();},[focusRequest,draft.seed]);
  // A8: why the last first message did not start stays above the composer until the user sends again or closes it.
  // It is kept by App with the draft it belongs to, so leaving the start page and coming back shows it again.
  const {startFailure,setStartFailure}=failure;
  useEffect(() => {
    if(!restore||!draft.seed)return;
    consumeRestore(restore.key);
    composer.current?.focus();
    setStartFailure({key:restore.chat?"chat:"+restore.chat.draftId:"code:"+restore.workspace,reason:restore.error});
  }, [restore?.key,draft.seed]);
  useEffect(() => { if (starting) setStartFailure(undefined); }, [starting]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => { if (!(e.target as Element).closest("[data-retained]") && !root.current?.contains(e.target as Node)) setMenu(false); };
    const blur = () => { if (!document.querySelector("[data-retained]")) setMenu(false); };
    document.addEventListener("mousedown", close);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("blur", blur); };
  }, [menu]);
  const [binding,setBinding]=useState(false);
  async function selectFolder(dir:string,p?:Project) {
    if(binding||starting)return;
    setMenu(false);
    if(p ? p.id===boundId : !boundId && dir===workspace) return;
    if(!await draft.flush())return;
    if(chat?.unavailable||chat?.files.length)throw Error("此草稿已有文件副本，请先移除副本或另开对话。");
    if(selected && dir && (!workspace || (p && !boundId && workspace===dir))) {
      setBinding(true);
      let result:Awaited<ReturnType<typeof api.bindFolderDraft>>;
      try {
        result=await api.bindFolderDraft(selected.id,origin,dir,chat?.draftId,p?.id,!!workspace);
      } finally {setBinding(false);}
      if(!composer.current)return;
      if(result==="conflict" && !confirm("这里已有草稿。当前输入会保留在原位置，打开已有草稿吗？")) return;
    }
    if(p)associate(p); else onFolder(dir);
  }
  const [savedFolders,setSavedFolders]=useState<string[]>([]);
  useEffect(()=>{
    if(!menu||!selected||!api.folderDrafts)return;
    let active=true;
    void api.folderDrafts(selected.id).then(dirs=>{if(active)setSavedFolders(dirs);}).catch(onError);
    return ()=>{active=false;};
  },[menu,selected?.id]);
  // Model and effort start as the last ones the user picked (settings); the effort is always a level the model offers.
  const initial=startOptions(choice.model??model,choice.effort??effort,mode,aux);
  const options = { ...initial, ...(choice.memoryOff?{memoryOff:true}:{}),mode: choice.mode ?? initial.mode };
  const state = visibleRemoteState(states, selected?.id);
  const missing=!!boundId&&!project;
  useLayoutEffect(()=>{
    reportMemory(!draft.seed?undefined:!!options.memoryOff);
    return ()=>reportMemory(undefined);
  },[draft.seed,options.memoryOff,reportMemory]);
  const [retired,setRetired]=useState<{id:string;updatedAt:number}[]>([]);
  // 进入首页时就查一次（只读），有可取回的草稿时在输入框上方提示；打开菜单时再查一次。
  useEffect(()=>{
    if(!selected || !api.retiredCode) return;
    let active=true;
    void api.retiredCode(selected.id).then(rows=>{if(active)setRetired(rows);}).catch(()=>{});
    return ()=>{active=false;};
  },[menu,isChat,selected?.id]);
  // 「草稿与文件」只在有可以取回的草稿或留存文件时出现：打开菜单时先看一眼（只读）。读不到时照常显示入口。
  const [stash,setStash]=useState<{code?:boolean;legacy?:boolean;retained?:number}>({});
  useEffect(()=>{
    if(!selected)return;
    let active=true;
    // 读不到时：菜单里照常显示入口（不丢功能），但不在输入框上方主动提示。
    const has=(id:string)=>api.readComposerDraft(id,selected.id).then(d=>!!d.text||d.images.length>0,()=>menu);
    if(isChat)void Promise.all([has("code:"+origin),api.retainedWorkspaces(selected.id).then(rows=>rows.length,()=>1)])
      .then(([code,retained])=>{if(active)setStash({code,retained});});
    else void has("start").then(legacy=>{if(active)setStash({legacy});});
    return ()=>{active=false;};
  },[menu,isChat,selected?.id,origin]);
  const canStart = !!selected && !needsSetup && !starting && !chat?.unavailable && !missing;
  function select(patch:Partial<DraftOptions>) {
    const next = {...options,...patch};
    setChoice(next);
    if(selected)void api.saveDraftOptions(selected.id,draftId,next).catch(onError);
  }
  const refresh = async () => { if (chat) await load(chat.draftId).catch(onError); };
  async function discardOther(item: DraftSummary) {
    const count = item.copies > 1 ? "全部 "+item.copies+" 份相同草稿" : "这份草稿";
    if (!chat || !window.confirm("删除"+count+"？\n"+item.preview+"\n文字和图片将删除，文件副本仍保留在「管理留存文件」中。")) return;
    await api.discardChat(chat,item);
    await refresh();
  }
  async function discard() {
    if (!chat || !window.confirm("放弃草稿中的文字和图片？文件副本将保留，可在「管理留存文件」中查看。")) return;
    await api.discardChat(chat);
    await load(undefined,true);
  }
  // 位置按钮：「不选文件夹 ▾」「文件夹：Studio ▾」「项目：设计系统 ▾」。
  const place = project ? "项目："+project.name : isChat ? (missing ? "项目已移除" : "不选文件夹") : workspace ? "文件夹："+folderName(workspace) : "选择文件夹";
  const recoverable = isChat
    ? !!chat?.offline || !!chat?.retired?.length || !!chat?.others?.length || !!stash.code || !!stash.retained || retired.length > 0
    : !!stash.legacy || retired.length > 0;
  // 可以取回的草稿有几份（留存文件不算）。「还有一份保留的草稿」已单独提示时不重复。
  const recoverableDrafts = isChat
    ? (chat?.offline ? 1 : 0) + (chat?.retired?.length ?? 0) + (stash.code ? 1 : 0) + retired.length + (draft.additional ? 0 : chat?.others?.length ?? 0)
    : (stash.legacy ? 1 : 0) + retired.length;
  const failureKey = isChat ? "chat:"+(chat?.draftId ?? "") : "code:"+(workspace ?? "");
  return <div className="welcome">
    <div className="welcome-center">
      <WelcomeTitle />
      {state?.authStatus && <div className="welcome-auth" role="status">
        <span>{AUTH_MESSAGE[state.authStatus]}</span>
        <AuthAction state={state} onLogin={onLogin} onRetry={onRetry} />
      </div>}
      {needsSetup && <div className="welcome-setup">
        {api.localTrial&&<p className="trial-note" data-testid="trial-note">要开始对话，请先在 设置 → 服务器 添加一台服务器。</p>}
        <button className="primary" onClick={onSettings}>{selected ? "配置服务器" : "添加服务器"}</button>
      </div>}</div>
    <fieldset className="composer-wrap" disabled={starting||binding}>
      {startFailure && startFailure.key === failureKey && <StartFailure reason={startFailure.reason} retry={() => composer.current?.submit()} close={() => setStartFailure(undefined)} />}
      {recoverableDrafts > 0 && !menu && !missing && <div className="draft-files" data-testid="recoverable-drafts">有 {recoverableDrafts} 份草稿可以取回。
        <button className="link" onClick={() => setMenu(true)}>查看</button></div>}
      {missing && !chat && <div className="draft-files" role="alert">这个项目已被移除，草稿还在。可以在下方文件夹菜单里取回。</div>}
      {missing && chat && <div className="draft-files" role="alert">这个项目已被移除，草稿和文件还在。
        <button className="link" onClick={()=>void api.recoverProjectDraft(chat!.connectionId,chat!.draftId).catch(onError)}>转为普通草稿</button></div>}
      {chat && <DraftFiles chat={chat} removed={name=>composer.current?.forgetImported?.(name)} load={load} onError={onError}/>}
      {draft.additional&&draft.seed&&<div className="draft-files">还有一份保留的草稿。
        <button className="link" data-testid="cycle-welcome" onClick={draft.cycle}>切换草稿</button></div>}
      {!draft.seed?<DraftLoading draft={draft} create={chat?()=>void load(undefined,true).catch(onError):undefined}/>:<Composer {...draft.seed} owner={selected?.id} initialReference={initialReference} ref={composer} welcome onFilesChange={refresh} filesTarget={chat ?? (workspace ? { workspace,projectId:boundId } : undefined)} onEnvironment={() => setMenu(!menu)} view={{ ...EMPTY, status: "ready", live: canStart, aux: {
        // Before the first handshake images are local. An incompatible server keeps the entire draft here.
        tasks: [], images: true, memory: aux?.memory, subscription: selected?.authMode === "claude-login" ? aux?.subscription : undefined, commands: aux?.commands, localSkills: aux?.localSkills,
        model: { model: options.model || "默认模型", effort: options.effort, models: aux?.model?.models, canSwitch: true } } }}
        mode={options.mode} onMode={mode => select({mode})} onModel={select}
        files={[]} onError={onError} onSend={async (text, images, references) => {
          if(((isChat&&chat?.projectId&&!chat.files.length)||(!isChat&&boundId&&selected&&workspace))&&!options.memoryOff&&!images.length&&!references?.length&&memoryCommand(text)){
            if(!await draft.flush())throw Error("草稿尚未保存，请先检查空间。");
            const result=isChat&&chat?.projectId
              ? await api.memoryV2Command(chat.connectionId,chat.projectId,{draft:chat.draftId,revision:chat.revision},text)
              : await api.memoryV2Command(selected!.id,boundId!,{codeScope:scope,workspace:workspace!},text);
            if(result.keepDraft){onMemory(result);return "keep-draft" as const;}
            draft.onText("");
            await draft.flush();
            onMemory(result);
            return;
          }
          if(!await draft.flush())throw Error("草稿尚未保存，请先检查空间。");
          try { await onStart({ ...options, text, ...(references && { references }), ...(images.length ? { images } : {}) }, chat); }
          catch (error) { await refresh(); throw error; }
        }}
        onDraftChange={draft.onText} onImagesChange={draft.onImages}
        environment={<div className="environment" ref={root} onKeyDown={e => { if (e.key === "Escape") setMenu(false); }}>
          <button className="environment-trigger" data-testid="location-trigger" aria-expanded={menu} aria-haspopup="dialog" aria-label={"位置："+place}
            title={project?.root ?? workspace} onClick={() => setMenu(!menu)}>{(project || (!isChat && workspace)) && <Icon name="folder" size={15} />}{place} <Icon name="down" size={14} /></button>
          {options.memoryOff&&<span className="memory-caption">记忆已关</span>}
          {/* 位置 · 项目 · 本次不用记忆 · 草稿与文件（只在有可取回的东西时）。切换服务器在左下角的菜单里。 */}
          {menu && <div className="environment-menu location-menu" role="dialog" aria-label="位置" data-testid="location-menu">
            <div className="menu-label">位置</div>
            <button data-testid="location-none" aria-pressed={isChat&&!boundId} onClick={()=>{
              if(isChat&&!boundId){setMenu(false);return;}
              void draft.flush().then(ok=>{if(ok){setMenu(false);onFolder();}}).catch(onError);
            }}><Icon name="chat" size={15}/><span>不选文件夹</span>{isChat&&!boundId&&<Icon name="check" size={15}/>}</button>
            {/* Keep the same membership and order as the sidebar, even when old sessions still reference removed roots. */}
            {projects.map(p => <button key={p.id} data-testid="environment-project" title={p.root}
              disabled={!selected||p.unavailable||binding||starting} aria-pressed={p.id===boundId}
              onClick={()=>void selectFolder(p.root,p).catch(onError)}>
              <Icon name="folder" size={15}/><span>{!boundId&&workspace===p.root?"在此文件夹关联项目 · ":""}{p.name}</span>
              {p.unavailable?<small>不可用</small>:p.id===boundId&&<Icon name="check" size={15}/>}
            </button>)}
            <button className="menu-indent" onClick={() => { setMenu(false); void api.pickWorkspace().then(dir => dir?selectFolder(dir):undefined).catch(onError); }}>选择其他文件夹…</button>
            <div className="menu-divider" role="separator" />
            <button data-testid="draft-memory" aria-pressed={!!options.memoryOff}
              onClick={()=>{select({memoryOff:!options.memoryOff});setMenu(false);}}>
              <Icon name="memory" size={15}/><span>本次不用记忆</span>{options.memoryOff&&<Icon name="check" size={15}/>}</button>
            <div className="menu-divider" role="separator" />
            <button onClick={()=>{setMenu(false);openLibrary(boundId);}}><Icon name="folder" size={15}/><span>{missing?"打开项目页":project?`打开项目「${project.name}」`:"从项目开始…"}</span></button>
            {(recoverable || savedFolders.length > 0) && <>
              <div className="menu-divider" role="separator" />
              <div className="menu-label">草稿与文件</div>
              {savedFolders.length > 0 && <details className="folder-drafts">
                <summary>普通文件夹草稿（{savedFolders.length}）</summary>
                {savedFolders.map(dir=><button key={dir} title={dir} aria-pressed={!boundId&&dir===workspace}
                  onClick={()=>void selectFolder(dir).catch(onError)}>
                  <Icon name="folder" size={15}/>
                  <span>{savedFolders.some(d=>d!==dir&&folderName(d)===folderName(dir))?dir:folderName(dir)}</span>
                  {!boundId&&dir===workspace&&<Icon name="check" size={15}/>}
                </button>)}
              </details>}
              {isChat ? <>
                {chat?.offline && <button className="menu-indent" onClick={() => { setMenu(false); void api.importOffline(chat).then(value =>
                  composer.current?.restoreMessage(value.text,value.images)).catch(onError); }}>复制未连接时写的草稿到这里</button>}
                {chat?.retired?.map(d=><button key={d.id} className="menu-indent" onClick={()=>{
                  setMenu(false);void api.recoverProjectDraft(chat.connectionId,d.id).catch(onError);
                }}>取回已移除项目的草稿 · {shortTime(d.updatedAt)}</button>)}
                {stash.code&&selected&&<button className="menu-indent" onClick={()=>void draft.flush().then(ok=>{if(ok)onFolder("");})}>打开还没选文件夹的草稿</button>}
                {chat?.others?.map(d => <div className="draft-row" key={d.id}>
                  <button className="menu-indent" title={d.preview} onClick={() => { setMenu(false); void switchDraft(d.id).catch(onError); }}>
                    <span>{d.preview}<small>打开草稿 · {shortTime(d.updatedAt)}{d.copies>1 && " · "+d.copies+" 份相同"}</small></span>
                  </button>
                  <button className="draft-delete" aria-label={"删除草稿 "+d.preview} title="删除草稿"
                    onClick={()=>void discardOther(d).catch(onError)}><Icon name="trash" size={15}/></button>
                </div>)}
                {chat && <button className="menu-indent" onClick={() => void discard().catch(onError)}>放弃这份草稿并新建…</button>}
                {selected && !!stash.retained && <RetainedFiles owner={selected.id} onError={onError} />}
              </> : selected && stash.legacy && <button className="menu-indent" onClick={() => {
                setMenu(false);
                void api.readComposerDraft("start",selected.id).then(({text,images})=>{
                  if (!text && !images.length) throw new Error("没有可取回的旧版草稿");
                  composer.current?.restoreMessage(text,images);
                }).catch(onError);
              }}>取回旧版草稿</button>}
              {selected && retired.map(row=><button key={row.id} className="menu-indent" onClick={()=>{
                setMenu(false);setBinding(true);
                void draft.flush().then(async saved=>{
                  if(!saved)return;
                  await api.recoverCode(selected.id,row.id);
                  if(composer.current)onFolder("");
                }).catch(onError).finally(()=>setBinding(false));
              }}>取回已移除项目的草稿 · {shortTime(row.updatedAt)}</button>)}
            </>}
          </div>}
        </div>} />}
    </fieldset>
    <div className="welcome-foot">
      {needsSetup ? <span role="status">尚未连接，消息未发送</span>
      : isChat ? <span>没选文件夹：文件放在这个对话自己的文件夹里</span>
      : !workspace ? <span>发送前会请你选一个文件夹</span>
      : <span title={workspace}>可以直接读写这个文件夹里的文件 · 读到的内容可能发给 {selected?.name}</span>}
    </div>
  </div>;
}

export function Conversation({ searchHit, reconnectState, view, mode, onMode, onError, onRestart, pane, setPane, onNotice, serverName, authMode, evidenceOpen, headerSlot, location, memory }: {
  searchHit?: SessionHit;
  /** The title bar's slot: this conversation's header is drawn there, on the same row as the window controls. */
  headerSlot?: HTMLElement | null; location?: ReactNode; memory?: ReactNode;
  reconnectState?: RemoteState;
  evidenceOpen?:(page:LibraryPage)=>void;
  view: SessionView; mode: Mode; onMode: (m: Mode) => void; onError: (e: unknown) => void; onRestart: () => void; serverName?: string;
  /** Issue #63: how the conversation's server signs in, for what the cost figure means. */
  authMode?: AuthMode;
  pane: PaneTab | null; setPane: (p: PaneTab | null) => void; onNotice?: (message: string) => void;
}) {
  const [files, setFiles] = useState<string[]>([]);
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [fileLine, setFileLine] = useState<number | undefined>();
  const [newOutput, setNewOutput] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(new ScrollFollow()).current;
  const composer = useRef<ComposerHandle>(null);
  const busy = view.status === "busy";
  const reconnecting = view.status === "reconnecting";
  const working = busy || (reconnecting && view.aux?.turnStartedAt !== undefined);
  // Issue #19: rows whose items did not change keep their entry objects, so their memoised components skip rendering.
  const previousEntries = useRef<PresentationEntry[]>([]);
  const entries = useMemo(() => {
    // Hide legacy retry countdowns without rewriting saved conversations or hiding stopped retries.
    const items = view.items.filter(item => !(item.kind === "notice" && item.message.startsWith("连接问题：") && /（第 \d+ 次失败，\d+ (?:秒|分钟)后自动重试）$/.test(item.message)));
    return previousEntries.current = reuseEntries(previousEntries.current, groupOperations(items));
  }, [view.items]);
  const blocks = useMemo(() => turnBlocks(entries), [entries]);
  // The long-conversation rail: one mark per message you wrote.
  const pauseFollow = useCallback(() => { follow.following = false; }, [follow]);
  const railTurns = useMemo(() => view.items.flatMap(item => item.kind === "user"
    ? [{ key: item.id, text: item.text.trimStart().slice(0, 80).split("\n", 1)[0].trimEnd() || "（图片）" }] : []), [view.items]);
  const ttl = cacheTtlMs(authMode);
  const cache = useMemo(() => cacheStats(view.items, ttl, view.aux?.context?.usedTokens), [view.items, ttl, view.aux?.context?.usedTokens]);
  const revision = view.items.filter((i): i is ToolItem => i.kind === "tool").map((i) => `${i.id}:${i.status}:${i.undone}`).join("|");
  const sessionId = view.meta!.id;
  // A fork can contain the same message IDs as its parent. Only reveal inside the selected conversation.
  useEffect(() => {
    if (!searchHit) return;
    const el = scroller.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(searchHit.messageId)}"]`);
    if (!el) return;
    pauseFollow();
    const block = el.closest(".turn-block");
    block?.setAttribute("data-palette-reveal", "");
    const frame = requestAnimationFrame(() => {
      el.scrollIntoView({ block: "center" });
      el.classList.add("message-flash");
    });
    const clear = () => {
      el.classList.remove("message-flash");
      block?.removeAttribute("data-palette-reveal");
    };
    const timer = setTimeout(clear, 2200);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); clear(); };
  }, [searchHit, pauseFollow]);
  const terminalShown = useTerminalVisible(view.archive ? undefined : sessionId);
  const runInTerminal = useCallback((code: string) => import("./terminal-store").then((m) => m.runInTerminal(sessionId, code)), [sessionId]);
  // Path lookups for every word of every message: a Set, kept while the list is unchanged.
  const fileSet = useMemo(() => new Set(files), [files]);
  const workspace = view.aux?.worktree?.path ?? view.meta!.workspace;

  const background = useBackgroundStates(view);
  const thumbnailWorkspace = useMemo(() => view.archive ? null : { id: sessionId, cwd: workspace }, [view.archive, sessionId, workspace]);
  useEffect(() => {
    let active = true;
    if (view.archive) return;
    const timer = setTimeout(() => {
      void api.listWorkspaceFiles(sessionId).then((r) => { if (active) setFiles((old) => sameList(old, r) ? old : r); }).catch((e) => { if (active) onError(e); });
      void api.listChanges(sessionId).then((r) => { if (active) setChanges(r); }).catch((e) => { if (active) onError(e); });
    }, 160);
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId, revision, view.aux?.worktree?.path]);

  useEffect(() => {
    const el = scroller.current;
    if (el && follow.following) { follow.toBottom(el); setNewOutput(false); }
    else if (el) setNewOutput(true);
  }, [view.items, view.aux?.todos]);
  useEffect(() => {
    const el = scroller.current;
    if (!el?.firstElementChild) return;
    const observer = new ResizeObserver(() => { if (follow.following) follow.toBottom(el); });
    observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  const pending = view.items.some((i) => i.kind === "tool" && i.status === "awaiting");
  // What the turn waits for, in the words of the card below: a question is answered, a plan reviewed, the rest confirmed.
  const waitingName = view.items.find((i): i is ToolItem => i.kind === "tool" && i.status === "awaiting")?.name;
  const waitingFor = waitingName === "ask_user" ? "等你回答后继续" : waitingName === "exit_plan_mode" ? "等你审阅计划后继续" : "等你确认后继续";
  const workingTitle = useMemo(() => {
    if (!working) return "";
    const turn = view.items.slice(view.items.findLastIndex(item => item.kind === "turn") + 1);
    return workingLabel({ pending, preparing: view.aux?.preparing,
      // Only the top level: a subagent's own steps are the subagent's, not more work for this turn.
      active: turn.filter((item): item is ToolItem => item.kind === "tool" && !item.parentId && (item.status === "running" || item.status === "pending")),
      compacting: turn.some(item => item.kind === "compaction" && item.state === "running") });
  }, [working, pending, view.items, view.aux?.preparing]);
  const running = view.aux?.tasks.filter((t) => t.status === "running").length ?? 0;
  const openFile = useCallback<OpenFile>((path, line) => { setFilePath(path); setFileLine(line); setPane("files"); }, [setPane]);
  // The run panel opens by itself once per conversation, when there is a plan or a subagent to watch and room beside
  // the transcript. Closed by the user, it stays closed for this conversation.
  const watchKey = JSON.stringify([view.meta!.connectionId, view.meta!.localId ?? sessionId]);
  const watchable = !!view.aux?.todos?.length || !!view.aux?.backgroundAgents?.length || view.items.some(i => i.kind === "tool" && i.name === "agent" && (i.status === "running" || i.status === "pending"));
  useEffect(() => {
    if (!view.live || view.archive || !watchable || autoOpened.has(watchKey)) return;
    if (window.innerWidth < AUTO_OPEN_WIDTH) return;
    autoOpened.add(watchKey);
    if (pane === null) setPane("overview");
  }, [view.live, view.archive, watchable, watchKey]);
  const [fileMenu, setFileMenu] = useState<Parameters<FileMenuHandler>[0] | null>(null);
  const showFileMenu = useCallback<FileMenuHandler>((target) => setFileMenu(target), []);
  const closeFileMenu = useCallback(() => setFileMenu(null), []);
  const notice = useCallback((message: string) => onNotice?.(message), [onNotice]);
  // Issue #21: a live conversation, or a saved one whose transcript the server still keeps, can be forked.
  const canFork = view.live || view.resumeAvailable === true;

  // ---- issues #20, #83: the draft of this session (text and images), kept on this computer by the main process ----
  const draft=useDraft(sessionId,view.meta?.connectionId,onError,!view.archive&&!!(view.live||view.autoResuming||view.resumeOnSend));
  const flushDraft = draft.flush;
  const localCommand=useCallback((text:string,images:Uint8Array[],references?:string[])=>{
    const meta=view.meta;
    if(view.archive||!meta||!projectSurface(meta.surface)||!meta.projectId||!meta.connectionId||!meta.conversationKey||
      meta.memoryOff||meta.forkedFrom||meta.startedBy||meta.taskId||images.length||references?.length||!memoryCommand(text))return;
    return api.memoryV2Command(meta.connectionId,meta.projectId,{session:meta.id,key:meta.conversationKey},text)
      .then(result=>{
        notice(result.notice);
        if(result.open)evidenceOpen?.({project:meta.projectId,tab:"longterm",memoryId:result.memoryId,memoryVersion:result.memoryVersion,memorySource:result.memorySource});
        if(result.keepDraft)return "keep-draft" as const;
      });
  },[view.meta,view.archive,notice,evidenceOpen]);
  const send = useCallback((text: string, images: Uint8Array[], references?: string[]) => {
    follow.resume(scroller.current);
    // Queue any pending local edits ahead of the admission request on the same IPC channel.
    void flushDraft();
    return localCommand(text,images,references)??api.send(text, images.length ? images : undefined, view.meta?.localId,undefined,true,references);
  }, [view.meta?.localId,flushDraft,localCommand]);

  // ---- issue #20: find in the conversation (⌘F) ----
  const [find, setFind] = useState<string | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const previousReveal = useRef<ReadonlySet<string>>(new Set());
  const findState = useMemo<FindState>(() => {
    if (find === null || !find.trim()) return NO_FIND;
    const next = findItems(view.items, find);
    const before = previousReveal.current;
    // Same rows as before: keep the same set, so rows reading it do not re-render for every streamed piece.
    const reveal = before.size === next.size && [...next].every((id) => before.has(id)) ? before : next;
    previousReveal.current = reveal;
    return { query: find, reveal };
  }, [find, view.items]);
  // ⌘J: this conversation's terminal (not in a saved record).
  useEffect(() => {
    if (view.archive) return;
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || !shortcutKey(e) || e.altKey || e.key.toLowerCase() !== "j") return;
      if (document.querySelector("dialog[open], .overlay")) return;
      e.preventDefault(); setTerminalVisible(sessionId, !terminalShown);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [sessionId, terminalShown, view.archive]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (shortcutKey(e) && !e.altKey && e.key.toLowerCase() === "f" && !document.querySelector(".overlay, dialog[open]")) {
        e.preventDefault();
        setFind((f) => f ?? "");
        requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  const toBottom = () => { follow.resume(scroller.current); setNewOutput(false); };
  const touchY = useRef<number | null>(null);
  const lastItem = view.items.at(-1);
  // As in Claude: a turn's time and 复制 sit under its last reply only, once the turn is over; text between tool calls has none.
  let replyEnd: string | undefined;
  const renderEntry = (entry: PresentationEntry) => entry.kind === "operations" ? <OperationGroup key={entry.id} tools={entry.tools} live={view.live} onError={onError} />
    : entry.item.kind === "next_step" ? <NextStepCard key={entry.item.id} card={entry.item} onError={onError}
      enabled={view.live && view.aux?.activeNextStep === entry.item.id && view.aux?.queueAhead === undefined && (view.status === "ready" || busy && !!view.aux?.queueMessages)} />
    : <Item lossLabel={cache.losses.get(entry.item.id)?.label} lossTitle={cache.losses.get(entry.item.id)?.title} key={entry.item.id} item={entry.item} tools={entry.children} live={view.live} files={fileSet} workspace={workspace} onFile={view.archive ? () => {} : openFile} onFileMenu={view.archive ? undefined : showFileMenu} onError={onError}
      last={busy && (entry.item.kind === "thinking" || entry.item.kind === "assistant") && entry.item === lastItem} replyEnd={entry.item.id === replyEnd} sessionId={sessionId} origin={view.meta?.connectionId} canFork={canFork} onNotice={notice} />;
  return <ReviewSession.Provider value={view.meta?.localId}><TerminalRunner.Provider value={view.archive ? undefined : runInTerminal}><div className="conversation">
    {headerSlot && createPortal(<SessionHeader view={view.autoResuming ? { ...view, status: "ready" } : view} pane={pane} setPane={setPane} changes={changes.length} serverName={serverName} pending={pending}
      status={pending && !reconnecting ? "等你处理" : statusText(view)} onError={onError} notice={notice} location={location} memory={memory}
      onFind={() => { setFind(f => f ?? ""); requestAnimationFrame(() => findInput.current?.focus()); }} />, headerSlot)}
    <BackgroundStates.Provider value={background}><ThumbnailWorkspace.Provider value={thumbnailWorkspace}>
    <FindContext.Provider value={findState}>
    <div className="conversation-body"><div className="conversation-main">
      {find !== null && <FindBar query={find} onQuery={setFind} onClose={() => setFind(null)} root={column} scroller={scroller} inputRef={findInput}
        revision={findState} onJump={pauseFollow} />}
      <div className="messages" ref={scroller}
        onScroll={(e) => { if (follow.scrolled(e.currentTarget)) setNewOutput(false); }}
        onWheel={(e) => { if (e.deltaY < 0) follow.upward(e.currentTarget); }}
        onTouchStart={(e) => { touchY.current = e.touches[0]?.clientY ?? null; }}
        onTouchMove={(e) => { const y = e.touches[0]?.clientY; if (y !== undefined && touchY.current !== null && y > touchY.current) follow.upward(e.currentTarget); touchY.current = y ?? null; }}>
        <div className="column" ref={column}>
          {!view.archive && !view.items.length && <div className="conversation-empty"><div className="mark"><BrandMark size={32} /></div><h2>从哪里开始？</h2><div className="suggestions">{SUGGESTIONS.map((s) => <button key={s} onClick={() => { composer.current?.setDraft(s); composer.current?.focus(); }}>{s}<span>↗</span></button>)}</div></div>}
          {view.meta?.startedBy && <span className="session-link">由「{view.meta.startedBy.title}」启动</span>}
          {view.meta?.forkedFrom && !view.archive && <button className="session-link" title="打开原会话"
            onClick={() => void api.openSession(view.meta!.forkedFrom!.id).catch(onError)}>原会话 · {view.meta.forkedFrom.title}<span>›</span></button>}
          {blocks.map((block, b) => {
            replyEnd = busy && b === blocks.length - 1 ? undefined :
              (block.entries.findLast((e) => e.kind === "item" && e.item.kind === "assistant") as Extract<PresentationEntry, { kind: "item" }> | undefined)?.item.id;
            const receipt=evidenceOpen&&delivered(block);
            return <div key={block.key} className={"turn-block"+(block.settled?" settled":"")} data-testid="turn-block">
              {block.entries.map(entry=>{
                const row=renderEntry(entry);
                if(!receipt||!evidenceOpen||!view.meta?.connectionId||entry.kind!=="item"||entry.item.kind!=="assistant"||entry.item.intermediate||entry.item.id!==replyEnd)return row;
                return <AnswerEvidence key={entry.item.id} receipt={receipt} owner={view.meta.connectionId} project={view.meta.projectId}
                  answer={entry.item.text} open={evidenceOpen}>{row}</AnswerEvidence>;
              })}
            </div>;
          })}
          {!!view.aux?.todos?.length && pane !== "overview" && <TodoPanel todos={view.aux.todos} progress />}
          {view.aux?.queueAhead !== undefined ? <div className="queued-turn">
            {view.aux.retrieving?<span role="status">正在核对资料…</span>:<QueueClock ahead={view.aux.queueAhead} />}
            <button className="link" onClick={() => {
              flushDraft();
              void api.cancelQueued(view.meta!.localId!, view.aux!.queueTicket!).then(result => {
                if (!result) return;
                if (result.images||result.recovery) composer.current?.restoreMessage(result.text, result.images??[], result.recovery);
                else if (result.text) composer.current?.restoreDraft(result.text);
                if (result.droppedImages) notice("请重新粘贴图片后再发送。");
              }).catch(onError);
            }}>取消</button>
          </div> : working && <Working key={view.aux?.turnStartedAt} startedAt={view.aux?.turnStartedAt} label={workingTitle} todos={view.aux?.todos} waiting={waitingFor} />}
        </div>
      </div>
      <TurnRail turns={railTurns} scroller={scroller} onJump={pauseFollow} />
      {newOutput && <button className="back-to-bottom" data-testid="back-to-bottom" onClick={toBottom}>↓ 回到底部</button>}
      {/* Reconnecting a saved conversation is silent: the composer is there at once and sends once the session is live. */}
      {view.live || view.autoResuming || view.resumeOnSend ? <div className="composer-wrap" data-testid={view.autoResuming ? "resuming" : undefined}>
        <ReconnectBanner offlineSince={view.aux?.offlineSince} reconnecting={reconnecting}
          state={reconnectState} />
        <div className="composer-status">
          {view.live && view.meta?.localId && view.aux?.instructionStatus &&
            <InstructionPanel key={view.meta.localId} session={view.meta.localId} status={view.aux.instructionStatus} attention={instructionAttention(view.aux)} summary={instructionSummary(view.aux)} generation={view.aux.instructionGeneration}/>}
          {(running > 0 || !!view.aux?.wakeup || !!view.aux?.backgroundAgents?.length) && <button className="background-chip" data-testid="background-chip" onClick={() => setPane("background")}><span className="dot busy" />{[
            view.aux?.backgroundAgents?.length ? `${view.aux.backgroundAgents.length} 个后台子代理` : "",
            running > 0 ? `${running} 个后台命令` : "", view.aux?.wakeup ? "已预约唤醒" : ""].filter(Boolean).join(" · ")}<span>↗</span></button>}
        </div>
        {view.live && <PendingReview key={view.meta?.localId} mode={mode} planBypass={view.aux?.planReturnsToBypass} planReturn={view.aux?.planReturnMode} items={view.items} onError={onError} />}
        {view.live && view.aux?.side && <SideQuestionCard card={view.aux.side} localId={view.meta?.localId} onError={onError} />}
        <CacheExpiry view={view} lastTurn={cache.lastTurn} ttl={ttl} price={cache.latestPrice} onNew={onRestart} onError={onError} />
        {draft.additional&&draft.seed&&<div className="draft-files">还有一份待核对的草稿。
          <button className="link" data-testid="cycle-reply" onClick={draft.cycle}>切换草稿</button></div>}
        {!draft.seed?<DraftLoading draft={draft} session/>:<Composer {...draft.seed} ref={composer} view={view} mode={mode}
          environment={<SessionCost items={view.items} authMode={authMode} cache={cache} compact />}
          onRestoreFailed={draft.showWaiting}
          onRecovered={async token=>{if(!await flushDraft())throw Error("原草稿尚未保存，已保留备份");await api.completeRestore(view.meta!.localId!,token);}}
          onMode={view.live ? onMode : () => {}} onError={onError} files={files} onSend={send}
          onDraftChange={draft.onText} onImagesChange={draft.onImages}
          onQueue={async(text, images, references) => {
            if(!await flushDraft())throw Error("草稿尚未保存，消息未排队。请检查空间或减少附件。");
            const command=localCommand(text,images,references);
            if(command)return command;
            await api.queueNext(text, images.length ? images : undefined, view.meta?.localId, references);
          }}
          onContinue={() => { follow.resume(scroller.current); api.continueTurn().catch(onError); }} />}
      </div> : <div className="readonly-footer"><SessionCost items={view.items} authMode={authMode} cache={cache} /><div className="readonly-bar">{view.archive ? "已移除服务器的会话，只能查看。" : "这是保存的对话记录。"}
        {view.resumeAvailable && !view.memoryLow && <button className="link" data-testid="continue-session" onClick={() => void api.continueSession(sessionId, view.meta?.connectionId).catch(onError)}>重试接续</button>}
        <button className="link" onClick={onRestart}>{view.meta?.surface === "chat" ? "新对话（不选文件夹）" : "在这个文件夹新建对话"}</button></div></div>}
      {terminalShown && <Suspense fallback={null}><TerminalPanel sessionId={sessionId} onError={onError} /></Suspense>}
    </div>
      {pane && (!view.archive || pane === "background") && <SidePane tab={pane} onTab={setPane} onClose={() => setPane(null)} view={view} changes={changes} files={files} filePath={filePath} fileLine={fileLine} onFile={openFile} revision={revision} onError={onError} />}
    </div>
    </FindContext.Provider>
    </ThumbnailWorkspace.Provider></BackgroundStates.Provider>
    {fileMenu && <FileMenu sessionId={sessionId} target={fileMenu} onClose={closeFileMenu} onError={onError} onNotice={notice} />}
  </div></TerminalRunner.Provider></ReviewSession.Provider>;
}

function DraftLoading({draft,session,create}:{draft:ReturnType<typeof useDraft>;session?:boolean;create?:()=>void}){
  return draft.failed?<div role="alert">未能读完整份草稿，原稿已保留。<button className="link" onClick={draft.retry}>重试</button>
    <button className="link" data-testid="fresh-draft" onClick={create??draft.fresh}>保留原稿，另写一份</button>
    {session&&<button className="link" data-testid="skip-broken-reply" onClick={draft.cycle}>尝试其他草稿</button>}</div>:
    <div className="muted" role="status">正在读取草稿…</div>;
}

const autoOpened = new Set<string>();
const AUTO_OPEN_WIDTH = 1200;

function sameList(a: string[], b: string[]) { return a.length === b.length && a.every((v, i) => v === b[i]); }

export function ReconnectBanner({ offlineSince, reconnecting, state }: { offlineSince?: number; reconnecting: boolean; state?: RemoteState }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(false);
    if (!reconnecting) return;
    const deadline = (offlineSince ?? Date.now()) + 30_000;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () => {
      clearTimeout(timer);
      setVisible(false);
      if (!document.hidden) timer = setTimeout(() => setVisible(true), Math.max(0, deadline - Date.now()));
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [offlineSince, reconnecting]);
  // Recovery progress and actionable errors already have a top bar.
  if (state && !(state.step === "error" && state.problem?.retryStopped === false)) return null;
  const reason = state?.problem?.reason.split("\n")[0].replace(/^重新连接失败：/, "").replace(/[。.]$/, "");
  const attempt = state?.message.match(/第 \d+ 次失败/)?.[0];
  return visible && reconnecting ? <div className="reconnect-banner" role="status" data-testid="reconnect-banner"><span className="dot reconnecting" />{reason || "连接暂时中断"}{attempt && `（${attempt}）`}，正在重试。草稿和待确认操作已保留。</div> : null;
}

/**
 * Issue #67: after the card in the dock changes (the previous one was decided, withdrawn, or the user paged), its
 * buttons ignore clicks this long, so a double click or a click aimed at the previous card cannot decide one the user
 * has not seen. Every card in the dock puts its first button at the same place.
 */
export const APPROVAL_ARM_MS = 600;

export function PendingReview({ items, mode, planBypass, planReturn, onError }: { mode?: Mode; planBypass?: boolean;
  /** A3: the mode an approved plan continues in (aux.planReturnMode), written on the plan card. Display only. */
  planReturn?: Exclude<Mode, "plan">; items: ChatItem[]; onError: (e: unknown) => void }) {
  const pending = items.filter((item): item is ToolItem | HeldPeerItem => item.kind === "tool" && item.status === "awaiting" || isHeldPeerItem(item) && item.held === "waiting");
  const [selected, setSelected] = useState<string | null>(null);
  // Issue #67: the card on screen stays until it is decided or withdrawn. A card that becomes pending meanwhile goes
  // behind it, even when it comes earlier in the conversation, instead of taking its place under the pointer.
  const current = pending.find((item) => item.id === selected) ?? pending[0];
  const currentId = current?.id;
  // An A → B → A transition must not inherit A's old timer, even if B disappeared before its timeout.
  const appearance = useMemo(() => ({ currentId }), [currentId]);
  const [armed, setArmed] = useState<typeof appearance>();
  useEffect(() => {
    if (!currentId) return;
    setSelected(currentId);
    const timer = setTimeout(() => setArmed(appearance), APPROVAL_ARM_MS);
    return () => clearTimeout(timer);
  }, [currentId, appearance]);
  if (!current) return null;
  const item = current;
  const index = pending.indexOf(item);
  const arming = armed !== appearance;
  const parent = item.kind === "tool" && item.parentId ? items.find((i) => i.id === item.parentId && i.kind === "tool") as ToolItem | undefined : undefined;
  return <section className="approval-dock" data-testid="approval-dock" aria-label="等你处理">
    <div className="approval-dock-head"><span className="pending-dot" /><strong>等你处理 · {pending.length} 项</strong>{parent && <span className="dock-parent">子代理：{String(parent.input.description ?? "未命名")}</span>}<span className="dock-pages">{index + 1}/{pending.length}</span>
      {pending.length > 1 && <><button data-testid="approval-dock-prev" aria-label="上一项" disabled={index === 0} onClick={() => setSelected(pending[index - 1].id)}>‹</button><button data-testid="approval-dock-next" aria-label="下一项" disabled={index === pending.length - 1} onClick={() => setSelected(pending[index + 1].id)}>›</button></>}
    </div>
    {/* The fieldset disables every button while arming; the capture handler also drops a click that still arrives. */}
    <fieldset className={`approval-dock-body${arming ? " arming" : ""}`} disabled={arming} data-arming={arming ? "true" : undefined}
      onClickCapture={(event) => { if (arming) { event.preventDefault(); event.stopPropagation(); } }}>
      <PlanReturn.Provider value={planReturn ?? (planBypass ? "bypass" : undefined)}>
      {pending.map((p) => <div key={p.id} data-tool-id={p.id} hidden={p.id !== item.id} data-testid={p.id === item.id ? "approval-dock-active" : undefined}>{p.kind === "tool"
        ? <ToolCard item={p} live presentation="dock" onError={onError} />
        : <HeldPeerCard item={p} bypass={mode === "bypass" || !!planBypass} plan={mode === "plan"} onError={onError} />}</div>)}
      </PlanReturn.Provider>
    </fieldset>
  </section>;
}

/** What the turn is doing now, in words, with the plan step it belongs to and how long the turn has run. */
function Working({ startedAt, label, todos, waiting }: { startedAt?: number; label: string; todos?: TodoItem[]; waiting: string }) {
  const [now, setNow] = useState(Date.now);
  const fallbackStart = useRef(now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const step = todos?.findIndex(t => t.status === "in_progress") ?? -1;
  const text = label === "思考中" && step >= 0 && todos![step].activeForm ? `正在${todos![step].activeForm.replace(/^正在/, "")}…` : label;
  return <div className="working-indicator" data-testid="working" role="status" aria-label={label} title={label}>
    {label === "等待你确认" ? <span className="step-dot" aria-hidden="true" /> : <span className="step-spinner" aria-hidden="true" />}
    <span className={label === "等待你确认" ? "working-text waiting-note" : "working-text"}>{label === "等待你确认" ? waiting : shortWorkingLabel(text)}</span>
    {step >= 0 && <span className="working-plan">计划第 {step + 1} / {todos!.length} 步</span>}
    <time>{duration(now - (startedAt ?? fallbackStart.current))}</time>
  </div>;
}
/** Under a user message: “排队中 / 已送达 / 可能没有送达” and the resend link (issue #17). Resending is not an approval. */
export function DeliveryNote({ item, live, onError }: { item: UserItem; live: boolean; onError: (e: unknown) => void }) {
  const note = deliveryNote(item);
  if (!note) return null;
  return <div className={`delivery-note ${note.warn ? "warn" : ""}`} data-testid="delivery-note" title={note.hint}>{note.text}
    {live && note.resend && <button className="link" data-testid="resend" onClick={() => void api.resendMessage(item.id).catch(onError)}>重新发送</button>}</div>;
}
const EVENT_LABEL = { "background-task": "后台任务", monitor: "监视器", wakeup: "唤醒", session: "其他对话" } as const;

function EventItem({ id, source, text }: { id: string; source: keyof typeof EVENT_LABEL; text: string }) {
  const [userOpen, setOpen] = useState(false);
  const revealed = useRevealed(id);
  const open = userOpen || revealed;
  const [first, ...rest] = text.split("\n");
  // Monitor events: show the first output line right in the header, so short events need no click.
  const inline = source === "monitor" && first.endsWith(":") && rest.length ? rest[0] : "";
  const more = inline ? rest.slice(1) : rest;
  return (
    <div className={`event-msg ${source}`}>
      <button className="event-head" onClick={() => setOpen(!open)} aria-expanded={open} disabled={!more.length}>
        <span className="event-src">{EVENT_LABEL[source]}</span>
        <span className="event-first">{first}{inline && <code> {inline}</code>}</span>
        {more.length > 0 && <span className="event-more">{open ? "收起" : `+${more.length} 行`}</span>}
      </button>
      {open && <pre>{more.join("\n")}</pre>}
    </div>
  );
}

/** Issue #18: readable thinking, folded to one line; it is the API's summary, not instructions or intent. */
export function ThinkingItem({ id, text, streaming }: { id?: string; text: string; streaming: boolean }) {
  const [userOpen, setOpen] = useState(false);
  const revealed = useRevealed(id);
  const open = userOpen || revealed;
  const first = text.trim().split("\n")[0] ?? "";
  return <div className="thinking-msg" data-testid="thinking">
    <button className={`thinking-head${streaming ? " streaming" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}>
      <span className="thinking-icon"><Icon name="spark" size={14} /></span>
      <span className="thinking-label">{streaming ? "思考中" : "思考"}</span>
      {!open && <span className="thinking-first">{first}</span>}
      <span className="thinking-toggle">{open ? "收起" : "展开"}</span>
    </button>
    {open && <div className="thinking-body">{text.trim()}</div>}
  </div>;
}

/** One row; memoised (issue #19), so a streamed piece re-renders only the row it changed. */
const Item = memo(function Item({ item, lossLabel, lossTitle, tools, live, files, workspace, onFile, onFileMenu, onError, last, replyEnd, sessionId, origin, canFork, onNotice }: { item: ChatItem; lossLabel?: string; lossTitle?: string; tools: ToolGroup[]; live: boolean; files: ReadonlySet<string>; workspace: string; onFile: OpenFile; onFileMenu?: FileMenuHandler; onError: (e: unknown) => void;
  /** The row still being written: thinking, or the reply text the pieces are arriving in. */
  last?: boolean;
  /** The last reply of a finished turn: the only assistant text with the time and 复制 row. */
  replyEnd?: boolean;
  sessionId?: string; origin?: string; canFork?: boolean; onNotice?: (message: string) => void }) {
  renderStats.items++;
  switch (item.kind) {
    case "user": return <><Message messageId={item.id} text={item.text} role="user" files={files} workspace={workspace} onOpenFile={onFile} onFileMenu={onFileMenu} onError={onError} at={item.at}
      images={item.images} imagesUnsent={item.imagesUnsent}
      // Issue #21: only a message Claude Code took into a turn is in its transcript under this ID.
      actions={canFork && sessionId && item.delivery === "delivered" ? <ForkActions sessionId={sessionId} origin={origin} messageId={item.id} editable={!item.continued} onError={onError} onNotice={onNotice} /> : undefined} />
      {sessionId&&item.memorySource&&<ReplayButton key={item.id} session={sessionId} turn={item.id}/> }
      {item.memoryReceipt&&["preparing","limited","sent","unconfirmed"].includes(item.memoryReceipt.phase)&&
        <div className="memory-delivery" data-testid="memory-delivery">{
          item.memoryReceipt.phase==="preparing"?"正在本机核对资料…":item.memoryReceipt.phase==="limited"?item.memoryReceipt.reason
          :item.memoryReceipt.phase==="unconfirmed"?"资料送达状态未知，重发前请核对。":"正在准备参考资料…"}</div>}
      <DeliveryNote item={item} live={live} onError={onError} /></>;
    case "assistant": return <Message messageId={item.id} text={item.text} files={files} workspace={workspace} onOpenFile={onFile} onFileMenu={onFileMenu} onError={onError} at={item.at} tools={replyEnd&&!item.intermediate} streaming={!!last} />;
    case "tool": return <ToolCard item={item} tools={tools} live={live} presentation="history" onError={onError} />;
    case "turn": {
      // D7: the line reads “约 $0.38 · 12 秒”; tokens, cache and what else the cost includes are in its tooltip.
      const cost = item.costUsd == null || !(item.costUsd > 0) ? null : item.costUsd < 0.005 ? "不到 $0.01" : `约 $${item.costUsd.toFixed(2)}`;
      const shown = [cost, item.durationMs == null ? null : duration(item.durationMs)].filter(Boolean).join(" · ");
      const detail = [item.usage && turnUsageText(item.usage).text, item.usage?.mainOnly && "刚从会话记录恢复，只统计了主对话",
        item.costUnknown && "费用未知：这是接续或分叉后的第一轮", !!item.sideQuestions && `含 ${item.sideQuestions} 次「顺便问一句」的费用`,
        !!item.keepWarms && `含 ${item.keepWarms} 次保热请求的费用`].filter(Boolean).join("\n");
      return <div className={`turn-end ${item.subtype === "success" ? "" : "warn"}`}>
        {item.subtype !== "success" && `本轮结束：${({ error_during_execution: "执行出错", error_max_turns: "达到轮数限制", interrupted: "已中断" } as Record<string, string>)[item.subtype] ?? item.subtype}${shown || detail ? " · " : ""}`}
        {(shown || detail) && <span className="turn-metrics" data-testid="turn-usage" tabIndex={0} title={detail || undefined}
          aria-label={["本轮用量", shown, detail].filter(Boolean).join("；")}>{shown || "用量"}</span>}
        {lossLabel && <span className="cache-loss-tag" title={lossTitle}>{lossLabel}</span>}
      </div>;
    }
    case "thinking": return <ThinkingItem id={item.id} text={item.text} streaming={!!last} />;
    case "compaction": return <div className={`compaction-divider ${item.state}`} role="separator" data-testid="compaction"><span>{compactionText(item)}</span></div>;
    case "error": return <div className="error-msg"><Icon name="alert" size={16} /><div className="error-body"><span>{item.message}</span>
      {item.diagnostic && <Diagnostic text={item.diagnostic} />}</div></div>;
    // Records saved before 2026-11-20 still carry the old "context restored" notice; restoring is silent now.
    case "notice": return item.message === "已从 Claude Code 的会话记录恢复上下文" ? null : <div className="notice-msg">{item.message}
      {item.diagnostic && <Diagnostic text={item.diagnostic} />}</div>;
    case "event": return isHeldPeerItem(item) ? <HeldPeerHistory item={item} /> : <EventItem id={item.id} source={item.source} text={item.text} />;
  }
});
const COMPACT_CHAT_KEY = "heyclaude.compactChat";
const SIDEBAR_WIDTH_KEY = "heyclaude.sidebarWidth", SIDEBAR_MIN = 180, SIDEBAR_MAX = 480;
/** The window's localStorage; absent in the render tests, which run without a browser. */
const storage = () => typeof localStorage === "undefined" ? undefined : localStorage;

/** The sidebar's right edge: drag to resize (kept on this computer), double-click for the default width. */
function SidebarResizer({ root, width, onWidth }: { root: React.RefObject<HTMLDivElement | null>; width?: number; onWidth: (w: number | undefined) => void }) {
  const [dragging, setDragging] = useState(false);
  const maximum = () => Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, (window.innerWidth || 1440) - 580));
  const [limit, setLimit] = useState(maximum);
  useEffect(() => {
    const resize = () => setLimit(maximum());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const current = () => Math.min(limit, width ?? 248);
  return <div className={`sidebar-resizer${dragging ? " dragging" : ""}`} role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度"
    data-testid="sidebar-resizer" tabIndex={0} aria-valuemin={SIDEBAR_MIN} aria-valuemax={limit} aria-valuenow={current()}
    onKeyDown={e => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next = Math.min(limit, Math.max(SIDEBAR_MIN, current() + (e.key === "ArrowRight" ? 12 : -12)));
      onWidth(next); storage()?.setItem(SIDEBAR_WIDTH_KEY, String(next));
    }}
    onDoubleClick={() => { storage()?.removeItem(SIDEBAR_WIDTH_KEY); onWidth(undefined); }}
    onPointerDown={(e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const handle = e.currentTarget, start = e.clientX, from = current();
      handle.setPointerCapture(e.pointerId);
      setDragging(true);
      document.body.classList.add("resizing-sidebar");
      let next = from;
      const move = (m: PointerEvent) => { next = Math.round(Math.min(limit, Math.max(SIDEBAR_MIN, from + m.clientX - start))); onWidth(next); };
      const up = () => {
        handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); handle.removeEventListener("pointercancel", up);
        setDragging(false);
        document.body.classList.remove("resizing-sidebar");
        if (next !== from) storage()?.setItem(SIDEBAR_WIDTH_KEY, String(next));
      };
      handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", up); handle.addEventListener("pointercancel", up);
    }} />;
}

function statusText(v: SessionView) {
  // Silent reconnection (see the composer below): shown as the connected session it is about to be.
  if (v.autoResuming) return "已连接";
  if (!v.live) return "已保存";
  return { idle: "", connecting: "连接中", reconnecting: "重新连接中…", ready: "已连接", busy: "工作中", closed: "已断开" }[v.status];
}
