import { MemoryPreferences } from "./custom/Knowledge";
import { Icon } from "./Icon";
import { AppearanceSettings } from "./AppearanceSettings";
import { SettingsSave, SettingsToggle, type SettingsSaver } from "./SettingsToggle";
import { MobileAccess } from "./MobileAccess";
import { DEFAULT_MAX_RUNNING, MAX_RUNNING } from "../../shared/run-limit";
import { FeedbackDialog } from "./FeedbackDialog";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { type Connection, type ModelChoice, type NotificationPrefs, type RemoteState, type Settings, type SettingsPatch, type ThemeChoice } from "../../shared/types";
import { availableConnections, CUSTOM_ROOT, NEW_SSH_SETTINGS } from "../../shared/connections";
import { RemoteProgress } from "./RemoteProgress";
import { NOTIFICATION_CATEGORIES, notificationEnabled, soundEnabled } from "../../shared/ui-prefs";
import type { UpdateStatus } from "../../shared/types";
import { UpdateSection } from "./UpdateViews";

const PluginSettings = lazy(() => import("./plugins/PluginSettings"));
const api = window.heyclaude;
const errorText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const categories = [
  { id: "general", label: "通用", icon: "settings" },
  { id: "appearance", label: "外观", icon: "palette" },
  { id: "servers", label: "服务器", icon: "server" },
  { id: "personal", label: "个性化", icon: "user" },
  { id: "memory", label: "记忆", icon: "memory" },
  { id: "files", label: "文件与工具", icon: "folder" },
  { id: "notifications", label: "通知", icon: "bell" },
  { id: "mobile", label: "手机访问", icon: "phone" },
  ...(window.heyPluginSwitch ? [{ id: "plugins", label: "插件", icon: "plugin" } as const] : []),
  { id: "about", label: "关于", icon: "info" },
] as const;
type Category = typeof categories[number]["id"];
const categoryKey = "heyclaude.settingsCategory";
/** The 「其他…」 choice of 新对话默认模型: type a model ID by hand. */
const OTHER_MODEL = " other"; // a space is never part of a model ID (MODEL_ID)
const INSTRUCTIONS_LIMIT = 16384;
/** 「约 N 字 / 上限约 M 字」: the limit is in UTF-8 bytes, so M follows what has been written (Chinese ≈ 3 bytes a character). */
function instructionsSize(text: string) {
  const chars = [...text].length, bytes = new Blob([text]).size;
  const cap = Math.floor(INSTRUCTIONS_LIMIT / (chars ? bytes / chars : 3) / 100) * 100;
  return { chars, cap, over: bytes > INSTRUCTIONS_LIMIT };
}

export function SettingsDialog({ settings, compactChat = false, onCompactChat, onSettings, initialPage, initialConnectionId, initialAdvanced = false, states = [], onClose, updateStatus = null, onUpdate = () => {} }: { settings: Settings; compactChat?: boolean; onCompactChat?: (enabled: boolean) => void; onSettings?: (s: Settings) => void; initialPage?: "servers"; initialConnectionId?: string; initialAdvanced?: boolean; states?: RemoteState[]; onClose: () => void; updateStatus?: UpdateStatus | null; onUpdate?: (s: UpdateStatus) => void }) {
  const [page, setPage] = useState<Category>(() => {
    if (initialPage === "servers" || initialConnectionId || initialAdvanced) return "servers";
    return categories.find(c => c.id === window.sessionStorage?.getItem(categoryKey))?.id ?? "general";
  });
  const dialog = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialog.current?.focus();
  }, []);
  useEffect(() => {
    window.sessionStorage?.setItem(categoryKey, page);
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [page]);
  const [connections, setConnections] = useState<Connection[]>(() => availableConnections(settings));
  const [savedConnections, setSavedConnections] = useState(connections);
  const [selected, setSelected] = useState(connections.some((c) => c.kind === "ssh" && c.id === initialConnectionId) ? initialConnectionId! : connections.find(c => c.id === settings.selectedConnectionId && c.kind === "ssh")?.id ?? connections.find(c => c.kind === "ssh")?.id ?? "");
  const [model, setModel] = useState(settings.model);
  const [maxRunning, setMaxRunning] = useState(settings.maxRunning ?? DEFAULT_MAX_RUNNING);
  const [promptSuggestions, setPromptSuggestions] = useState(settings.promptSuggestions === true);
  const [theme, setTheme] = useState<ThemeChoice>(settings.theme ?? "system");
  const [savingTheme, setSavingTheme] = useState(false);
  const [autoResume, setAutoResume] = useState(settings.autoResume !== false);
  const [autoArchive, setAutoArchive] = useState(settings.autoArchive !== false);
  const [allowBroadWorkspace, setAllowBroadWorkspace] = useState(settings.allowBroadWorkspace === true);
  const [personalInstructions, setPersonalInstructions] = useState(settings.personalInstructions ?? "");
  const [localSkills, setLocalSkills] = useState(settings.localSkills !== false);
  const [localUi, setLocalUi] = useState(settings.localUi === true);
  const [localUiAutoVerify, setLocalUiAutoVerify] = useState(settings.localUiAutoVerify !== false);
  const [notifications, setNotifications] = useState<NotificationPrefs>(() => ({ ...Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c.id, notificationEnabled(settings.notifications, c.id)])), sound: soundEnabled(settings.notifications) }));
  const [aliases, setAliases] = useState<string[]>([]);
  const [models, setModels] = useState<ModelChoice[]>();
  const [otherModel, setOtherModel] = useState(false);
  const [cacheCleared, setCacheCleared] = useState(false);
  // 「登录」 of the selected server: opened from 「查看认证说明」 or with initialAdvanced.
  const login = useRef<HTMLElement>(null);
  function showLogin() {
    login.current?.scrollIntoView({ block: "nearest" });
    login.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }

  const [feedback, setFeedback] = useState(false);
  // The owner's options (run mode of SSH servers, conversations running at once) stay hidden until the version is tapped
  // 5 times in a row; the same again hides them. Display only: it changes nothing that may run.
  const [ownerOptions, setOwnerOptions] = useState(settings.ownerOptions === true);
  const [ownerNotice, setOwnerNotice] = useState<string | null>(null);
  const taps = useRef({ count: 0, at: 0 });
  function versionTap() {
    const now = Date.now();
    taps.current = { count: now - taps.current.at > 1500 ? 1 : taps.current.count + 1, at: now };
    if (taps.current.count < 5) return;
    taps.current = { count: 0, at: 0 };
    const next = !ownerOptions;
    void apply(setOwnerOptions, ownerOptions, "ownerOptions")(next);
    setOwnerNotice(next ? "已显示运行方式和“同时运行的对话”" : "已隐藏运行方式和“同时运行的对话”");
  }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const connection = connections.find((c) => c.id === selected)!;
  const saved = savedConnections.find(c => c.id === selected);
  const state = connection?.kind === "ssh" && saved?.kind === "ssh" && connection.host === saved.host && connection.isolation === saved.isolation
    ? states.find(s => s.connectionId === selected) : undefined;
  const [sharedHosts, setSharedHosts] = useState<string[][]>([]);
  // Preinstalled servers keep their data elsewhere (their own data root), not in the SSH user's ~/.heyclaude/.
  const hosts = JSON.stringify(connections.flatMap(c => c.kind === "ssh" && c.isolation !== "preinstalled" ? [c.host] : []));
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      void api.sharedSshHosts(JSON.parse(hosts)).then(groups => { if (active) setSharedHosts(groups); }).catch(() => {});
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [hosts]);

  useEffect(() => {
    void api.remoteAliases().then(setAliases).catch(() => {});
    if (initialAdvanced) showLogin();
  }, []);
  // 新对话默认模型: the current server's list; none (or an error) leaves only 「服务器默认」 and 「其他…」.
  useEffect(() => {
    let active = true;
    const owner = settings.selectedConnectionId;
    if (!owner) { setModels([]); return; }
    void api.availableModels(owner).then(r => { if (active) setModels(r.models); }).catch(() => { if (active) setModels([]); });
    return () => { active = false; };
  }, [settings.selectedConnectionId]);
  function select(id: string) {
    setErr(null); setSelected(id);
  }
  function update(patch: { name?: string; host?: string }) {
    setConnections((all) => all.map((c) => c.id === selected ? { ...c, ...patch } : c));
  }
  function add() {
    const id = crypto.randomUUID();
    setConnections(all => [...all, { ...NEW_SSH_SETTINGS, id, name: "新服务器", hasApiKey: false, hasToken: false, kind: "ssh", host: "" }]);
    select(id);
  }
  const stored = (list: Connection[]) => list.map(({ hasApiKey: _key, hasToken: _token, ...c }) => c);
  // One ordered queue for all edits, including the blur which precedes a click on 完成.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const failures = useRef(0);
  const [saving, setSaving] = useState(0);
  const [savedOnce, setSavedOnce] = useState(false);
  // The footer says so while the last change could not be saved (the control is back to its saved value).
  const [unsaved, setUnsaved] = useState(false);
  function commit(change: SettingsPatch, undo?: () => void) {
    setSaving(n => n + 1);
    setErr(null);
    const run = queue.current.then(async () => {
      try {
        const next = await api.saveSettings(change);
        onSettings?.(next);
        setSavedOnce(true);
        setUnsaved(false);
        return next;
      } catch (e) {
        failures.current++;
        setUnsaved(true);
        undo?.();
        setErr(errorText(e));
        return undefined;
      } finally { setSaving(n => n - 1); }
    });
    queue.current = run;
    return run;
  }

  // Only the newest request may revert the control. Roll back to the last successful value.
  const confirmed = useRef(new Map<keyof SettingsPatch, unknown>());
  const pending = useRef(new Map<keyof SettingsPatch, symbol>());
  function apply<T>(set: (value: T) => void, previous: T, key: keyof SettingsPatch) {
    return (value: T) => {
      if (!confirmed.current.has(key)) confirmed.current.set(key, previous);
      const id = Symbol();
      pending.current.set(key, id);
      set(value);
      return commit({ [key]: value }, () => {
        if (pending.current.get(key) === id) set(confirmed.current.get(key) as T);
      }).then(saved => { if (saved) confirmed.current.set(key, value); });
    };
  }

  const committed = useRef({ model: settings.model, personalInstructions: settings.personalInstructions ?? "", connections: stored(connections) });
  const requested = useRef({ ...committed.current });
  function saveDraft<K extends keyof typeof committed.current>(key: K, value: typeof committed.current[K]) {
    if (JSON.stringify(requested.current[key]) === JSON.stringify(value)) return;
    requested.current[key] = value;
    return commit({ [key]: value }, () => {
      if (requested.current[key] === value) requested.current[key] = committed.current[key];
    }).then(saved => {
      if (saved) {
        committed.current[key] = value;
        if (key === "connections") setSavedConnections(availableConnections(saved));
      }
      return saved;
    });
  }
  useEffect(() => {
    const timer = setTimeout(() => void saveDraft("personalInstructions", personalInstructions), 900);
    return () => clearTimeout(timer);
  }, [personalInstructions]);

  function commitConnections() { return saveDraft("connections", stored(connections)); }
  function saveDrafts() {
    void saveDraft("model", model);
    void saveDraft("personalInstructions", personalInstructions);
    void commitConnections();
  }
  // Editors with their own saving (个人记忆, 记忆设置) report to the footer and are saved before closing.
  const flushers = useRef(new Set<() => Promise<boolean>>());
  const saver = useMemo<SettingsSaver>(() => ({
    track<T>(run: Promise<T>, what: string) {
      setSaving(n => n + 1);
      setErr(null);
      return run.then(value => { setSavedOnce(true); setUnsaved(false); return value; }, (e: unknown) => {
        failures.current++;
        setUnsaved(true);
        setErr(`${what}没有保存：${errorText(e)}`);
        throw e;
      }).finally(() => setSaving(n => n - 1));
    },
    flush(save) {
      flushers.current.add(save);
      return () => { flushers.current.delete(save); };
    },
  }), []);
  async function removeConnection() {
    if (!confirm(`移除服务器「${connection.name}」？本机记录会保留，它的会话可在「已移除服务器的会话」里查看。`)) return;
    const rest = connections.filter(c => c.id !== selected);
    setBusy(true);
    try {
      const savingRemoval = saveDraft("connections", stored(rest));
      if (savingRemoval && !await savingRemoval) return;
      setConnections(rest);
      select(rest.find(c => c.kind === "ssh")?.id ?? "");
    } finally { setBusy(false); }
  }
  async function action(fn: () => unknown, flush = false) {
    if (busy) return;
    const before = failures.current;
    setBusy(true);
    try {
      if (flush) saveDrafts();
      await queue.current;
      if (before === failures.current) await fn();
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  }
  // Saves everything first; the dialog stays open when something could not be saved.
  function close() {
    return action(async () => {
      const saved = await Promise.all([...flushers.current].map(save => save()));
      if (saved.every(Boolean)) onClose();
    }, true);
  }
  function connect() {
    return action(async () => {
      if (selected !== settings.selectedConnectionId && !await commit({ selectedConnectionId: selected })) return;
      await api.connectServer(selected);
    }, true);
  }
  useEffect(()=>{
    // A disabled control (e.g. an in-flight native chooser) can leave focus on body.
    function recover(e:KeyboardEvent) {
      if(e.target!==document.body || e.defaultPrevented || e.isComposing || e.keyCode===229 || busy ||
        document.querySelector("dialog[open]") || document.querySelectorAll(".overlay").length!==1)return;
      if(e.key==="Escape"){e.preventDefault();void close();}
      if(e.key==="Tab"){e.preventDefault();dialog.current?.focus();}
    }
    document.addEventListener("keydown",recover);
    return ()=>document.removeEventListener("keydown",recover);
  },[busy,close]);
  // Enter in a field saves what it holds; it does not close the dialog.
  function save(e: React.FormEvent) {
    e.preventDefault();
    saveDrafts();
  }
  async function changeTheme(choice: ThemeChoice) {
    setSavingTheme(true);
    try { await apply(setTheme, theme, "theme")(choice); }
    finally { setSavingTheme(false); }
  }
  function chooseModel(value: string) {
    if (value === OTHER_MODEL) { setOtherModel(true); return; }
    setOtherModel(false);
    setModel(value);
    void saveDraft("model", value)?.then(saved => { if (!saved) setModel(committed.current.model); });
  }
  function clearInstructions() {
    if (!confirm("清空个人指令？清空后立即保存，之后的新对话不再带上这些要求。")) return;
    setPersonalInstructions("");
    void saveDraft("personalInstructions", "");
  }
  function clearCache() {
    if (!confirm("清理附件缓存？收到的文件、草稿和已导入的文件不受影响。")) return;
    void action(async () => { await api.clearAttachmentCache(); setCacheCleared(true); });
  }
  const isCurrent = selected === settings.selectedConnectionId;
  // Old (container) connections are disabled: they cannot connect or log in any more.
  const legacy = connection?.kind === "ssh" && !(connection.isolation === "preinstalled" && connection.preinstalledRoot === CUSTOM_ROOT);
  const listedModel = !!models?.some(m => m.id === model);
  const customModel = models !== undefined && (otherModel || (model !== "" && !listedModel));
  const instructions = instructionsSize(personalInstructions);
  return <div className="overlay" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) void close(); }}>
    <SettingsSave.Provider value={saver}><form ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="settings-heading" className="dialog connection-dialog" onSubmit={save} onKeyDown={e => {
      if (e.key === "Tab") {
        const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, textarea:enabled, select:enabled, summary"))
          .filter(el => el.getClientRects().length > 0);
        const first = controls[0], last = controls.at(-1);
        if (e.shiftKey && (e.target === first || e.target === e.currentTarget)) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && e.target === last) { e.preventDefault(); first?.focus(); }
      }
      if (e.key === "Escape" && !busy && !e.nativeEvent.isComposing) { e.preventDefault(); void close(); }
    }}>
      <header className="settings-header"><h2 id="settings-heading">设置</h2>
        <button type="button" className="settings-close" aria-label="关闭设置" disabled={busy} onClick={() => void close()}>×</button>
      </header>
      <div className="settings-body">
        <div className="settings-nav" role="tablist" aria-orientation="vertical" aria-label="设置分类">
          {categories.map((c, index) => <button key={c.id} type="button" role="tab" id={`tab-${c.id}`}
            aria-selected={page === c.id} aria-controls="settings-panel" title={c.label} aria-label={c.label}
            onClick={() => setPage(c.id)} onKeyDown={e => {
              const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
              if (!step) return;
              e.preventDefault();
              const next = categories[(index + step + categories.length) % categories.length];
              setPage(next.id);
              e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[id="tab-${next.id}"]`)?.focus();
            }}><Icon name={c.icon} size={17} /><span>{c.label}</span></button>)}
        </div>
        <div ref={scroll} className="connection-scroll" id="settings-panel" role="tabpanel" aria-labelledby={`tab-${page}`}>
          <div className="connection-heading"><h3>{categories.find(c => c.id === page)?.label}</h3>
            {page === "servers" && <button type="button" className="link" disabled={busy} onClick={add}>＋ 添加服务器</button>}
          </div>
          {page==="servers"&&api.localTrial&&<p className="trial-note" data-testid="trial-server-note">
            本机数据、远端程序和对话记录独立保存。仅只读使用官方版的 Claude 登录凭证。
          </p>}
          {page === "memory" && <MemoryPreferences onPersonal={() => setPage("personal")} />}
          {page === "plugins" && <Suspense fallback={null}><PluginSettings /></Suspense>}
          {page === "servers" && <>
            {selected ? <div className="connection-list" aria-label="服务器列表">{connections.filter(c => c.kind === "ssh").map((c) => <button type="button" key={c.id} disabled={busy} className={`connection-choice ${c.id === selected ? "selected" : ""}`} aria-pressed={c.id === selected} onClick={() => select(c.id)}>
              <span className="connection-name">{c.name}{c.id === settings.selectedConnectionId && <em className="connection-current" data-testid="current-server">当前</em>}</span><small>{c.host || "SSH"}</small></button>)}</div>
              : <p className="hint">还没有服务器。点右上角「＋ 添加服务器」。</p>}
            {sharedHosts.map(group => <p className="hint" key={group[0]}>「{connections.filter(c => c.kind === "ssh" && group.includes(c.host)).map(c => c.name).join("」和「")}」指向同一台主机。</p>)}
            {connection?.kind === "ssh" && state && <RemoteProgress state={state} onLogin={showLogin} onRetry={() => void action(() => api.authStatus(selected))} disabled={busy} />}
            {connection?.kind === "ssh" && <><fieldset disabled={busy} className="connection-fields">
              <label>名称<input value={connection.name} onChange={(e) => update({ name: e.target.value })} onBlur={() => void commitConnections()} maxLength={120} /></label>
              <label>SSH 主机<input value={connection.host} onChange={(e) => update({ host: e.target.value })} onBlur={() => void commitConnections()} list="ssh-aliases" placeholder="my-server 或 user@host:22" spellCheck={false} autoComplete="off" /></label>
              <datalist id="ssh-aliases">{aliases.map((a) => <option key={a} value={a} />)}</datalist>
              <p className="hint">使用系统 SSH 和已有密钥。首次连接或密钥需要口令时，请先在终端运行 ssh &lt;主机&gt; 完成确认。</p>
              {legacy ? <p role="alert" className="connection-legacy">这是旧的连接方式，已停用。请添加新连接，原有记录会保留。</p>
                : <p className="hint">首次连接会在 {CUSTOM_ROOT} 安装独立服务，空闲时自动更新。</p>}
            </fieldset>
            <div className="connection-actions">
              {legacy ? <button type="button" className="secondary" data-testid="add-new-connection" disabled={busy} onClick={add}>添加新连接</button>
                : <button type="button" className="secondary" data-testid="connect-server" disabled={busy} onClick={() => void connect()}>{isCurrent ? "重新连接" : "连接并设为当前"}</button>}
              {/* Issue #62: never automatic; restarting ends every session on that server. */}
              {state?.serviceUnresponsive && <button type="button" className="secondary" data-testid="restart-service" disabled={busy}
                onClick={() => { if (confirm("重启这台服务器上的受管服务？服务器上正在运行和断线等待接回的会话都会结束，本机记录保留，之后可从记录继续。")) void action(() => api.restartService(selected)); }}>重启服务</button>}
            </div>
            {!legacy && <section className="connection-login" ref={login} aria-labelledby="server-login">
              <h4 id="server-login">登录</h4>
              <p className="hint">只读使用服务器上的 Claude 登录：在官方 heyClaude 里登录或退出后，回到这里检查。订阅额度只供本人使用。</p>
              <button type="button" className="secondary" data-testid="check-login" disabled={busy} onClick={() => void action(() => api.authStatus(selected))}>重新检查登录</button>
            </section>}
            <details key={selected} className="connection-diagnostics">
              <summary><Icon name="right" size={13} />诊断</summary>
              <button type="button" className="link" data-testid="open-log-folder" disabled={busy} onClick={() => void action(() => api.openLogFolder(selected))}>打开日志文件夹</button>
              <p className="hint">agent.jsonl 记录会话、工具和记忆事件的状态、计数和耗时，不含消息正文和工具参数；本机最多保留两份，每份 16 MiB。</p>
              <p className="hint">connection.log 记录 SSH 步骤和每次连接的起止、断开方和关闭码，只有元数据，不含 token、密钥和消息内容。</p>
              <p className="hint">这台服务器的本机记录在应用数据目录的 servers/{selected}/，移除服务器后仍在，可以手动删除。</p>
            </details>
            <div className="connection-maintenance"><button type="button" className="link" disabled={busy} onClick={() => void removeConnection()}>移除此服务器</button><p className="hint">本机记录会保留。</p></div></>}
          </>}
          {page === "general" && <>
            <label className="settings-row"><span>新对话默认模型<small className="hint">只影响之后新建的对话，对话里可以随时换。</small></span>
              <select data-testid="default-model" value={customModel ? OTHER_MODEL : model} disabled={busy} onChange={e => chooseModel(e.target.value)}>
                <option value="">服务器默认</option>
                {models === undefined && model && <option value={model}>{model}</option>}
                {models?.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                {models !== undefined && (!models.length || customModel) && <option value={OTHER_MODEL}>其他…</option>}
              </select></label>
            {customModel && <label className="settings-row settings-subrow">模型 ID<input data-testid="default-model-id" value={model} autoFocus={otherModel}
              onChange={e => setModel(e.target.value)} onBlur={() => void saveDraft("model", model.trim())} placeholder="例如 claude-opus-5-5" spellCheck={false} autoComplete="off" disabled={busy} /></label>}
            <SettingsToggle label="启动时自动接上上次打开的会话" hint="关闭后，下次启动会进入开始页。" checked={autoResume} testId="auto-resume-toggle" disabled={busy} onChange={apply(setAutoResume, autoResume, "autoResume")} />
            <SettingsToggle label="自动归档不用的会话" hint="超过 14 天没有交互的会话收进侧栏最下面的“已归档”。置顶和正在使用的不动；记录不删，再发消息就回到普通列表。"
              checked={autoArchive} testId="auto-archive-toggle" disabled={busy} onChange={apply(setAutoArchive, autoArchive, "autoArchive")} />
            <SettingsToggle label="显示回复建议" hint="每轮会多一次请求，对话很长时会多用不少额度。下次连接生效。"
              checked={promptSuggestions} testId="prompt-suggestions-toggle" disabled={busy} onChange={apply(setPromptSuggestions, promptSuggestions, "promptSuggestions")} />
            {ownerOptions && <label className="settings-row"><span>同时运行的对话<small className="hint">所有服务器共用这个上限，空闲会话不占名额。</small></span><select data-testid="max-running" value={maxRunning} disabled={busy} onChange={e => apply(setMaxRunning, maxRunning, "maxRunning")(Number(e.target.value))}>
              {Array.from({ length: MAX_RUNNING }, (_, i) => <option key={i + 1}>{i + 1}</option>)}
            </select></label>}
          </>}
          {page === "appearance" && <AppearanceSettings theme={theme} saving={savingTheme} onTheme={changeTheme}
            compact={compactChat} onCompact={enabled => onCompactChat?.(enabled)} />}
          {page === "personal" && <>
            <h4 className="settings-subhead"><label htmlFor="personal-instructions">个人指令</label></h4>
            <p className="hint">每次新对话都会带上的固定要求，发给所用的服务器和模型；支持 Markdown，停止输入后自动保存。</p>
            <p className="hint settings-crosslink" data-testid="personal-to-memory">关于你的事实和习惯，写在<button type="button" className="link inline" onClick={() => setPage("memory")}>「记忆」</button>页的个人记忆里。</p>
            <textarea id="personal-instructions" className="personal-instructions" rows={12} value={personalInstructions}
              onChange={event => setPersonalInstructions(event.target.value)} onBlur={() => saveDraft("personalInstructions", personalInstructions)} disabled={busy} />
            <div className="personal-instructions-foot">
              <span className={instructions.over ? "hint over" : "hint"} data-testid="instructions-size">约 {instructions.chars} 字 / 上限约 {instructions.cap} 字{instructions.over ? "，已超出，请精简" : ""}</span>
              <button type="button" className="secondary" disabled={busy || !personalInstructions} onClick={clearInstructions}>清空…</button>
            </div>
            <h4 className="settings-subhead">项目指令</h4>
            <p className="hint">项目文件夹里的 CLAUDE.md、AGENTS.md 和 .claude/CLAUDE.md 会自动读取，可以覆盖这里的要求。在对话标题栏点位置名称，可以查看当前用到的项目指令。</p>
          </>}
          {page === "files" && <>
            <SettingsToggle label="允许选家目录或更大范围的文件夹" hint="默认只能选项目文件夹。即使开启，包含应用数据或 ~/.config/heyclaude 的文件夹也不能选。"
              checked={allowBroadWorkspace} disabled={busy} onChange={apply(setAllowBroadWorkspace, allowBroadWorkspace, "allowBroadWorkspace")} />
            <SettingsToggle label="把本机技能（~/.claude/skills）告诉 Claude" hint="开启后，技能的名称和简介会发给服务器，Claude 可以只读这个文件夹，输入 / 可以选用。新对话生效。"
              checked={localSkills} testId="local-skills-toggle" disabled={busy} onChange={apply(setLocalSkills, localSkills, "localSkills")} />
            <SettingsToggle label="让 Claude 看界面（预览和窗口截图，默认关闭）" hint="开启后，Claude 可以在预览窗口里打开本机的网页和网页游戏，截图、点击、看控制台，也可以按标题截取一个本机窗口。关闭后对话里没有这些工具。新会话生效，已开着的对话重新连接后生效。"
              checked={localUi} testId="local-ui-toggle" disabled={busy} onChange={apply(setLocalUi, localUi, "localUi")} />
            <SettingsToggle label="改完界面后自动验证" hint="开启后，Claude 改了界面代码会自己起预览、看报错和画面，确认没问题再结束这一轮（会多用一些时间和额度）。关闭后只在你要求时才看界面。"
              checked={localUi && localUiAutoVerify} testId="local-ui-verify-toggle" disabled={busy || !localUi} onChange={apply(setLocalUiAutoVerify, localUiAutoVerify, "localUiAutoVerify")} />
            <div className="settings-row">
              <div><span>清理附件缓存</span><p className="hint">收到的文件、草稿和已导入的文件不受影响。</p></div>
              <button type="button" className="secondary" data-testid="clear-attachment-cache" disabled={busy} onClick={clearCache}>{cacheCleared ? "已清理" : "清理…"}</button>
            </div>
          </>}
          {page === "notifications" && <>
            {NOTIFICATION_CATEGORIES.map(c => <SettingsToggle key={c.id} label={c.label} hint={c.hint} testId={`notify-${c.id}`}
              checked={notifications[c.id] !== false} disabled={busy} onChange={enabled => apply(setNotifications, notifications, "notifications")({ ...notifications, [c.id]: enabled })} />)}
            <SettingsToggle label="提示音" hint="完成、失败和定时任务响一种声音，等确认和提问响另一种；上面关掉的类别不响。正在看的会话也响。" testId="notify-sound"
              checked={notifications.sound !== false} disabled={busy} onChange={enabled => apply(setNotifications, notifications, "notifications")({ ...notifications, sound: enabled })} />
            <p className="hint">正在看的会话不弹通知；只有等你回答的会话会标在 Dock 图标上。点通知只会切到那个会话，不会批准任何操作。Claude 用“发送通知”工具发的通知另算，不受这里控制。</p>
          </>}
          <div hidden={page !== "mobile"}><MobileAccess /></div>
          <div hidden={page !== "about"}>
            <UpdateSection status={updateStatus} onStatus={onUpdate} onVersionTap={versionTap} />
            {ownerNotice && <p className="hint" role="status" data-testid="owner-notice">{ownerNotice}</p>}
            <div className="settings-row"><span>问题与建议</span><button type="button" className="secondary" disabled={busy} onClick={() => setFeedback(true)}>反馈</button></div>
          </div>
        </div>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      <div className="dialog-actions">
        <span className="hint save-status" role="status" data-testid="settings-save-status">{busy ? "处理中…" : saving ? "正在保存…" : unsaved ? "上次改动没有保存" : savedOnce && !err ? "已保存" : "改动会自动保存"}</span>
        <button type="button" className="primary" data-testid="settings-done" disabled={busy} onClick={() => void close()}>完成</button>
      </div>
    </form></SettingsSave.Provider>
    {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
  </div>;
}
