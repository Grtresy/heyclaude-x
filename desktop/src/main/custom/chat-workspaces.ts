import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";
import { assertWorkspaceAllowed, isPathWithin } from "../../../../src/client/workspace-safety";
import { serverKey } from "../../../../src/client/server-key";
import type { DraftSummary, ChatDraft, ConversationScope, DraftOptions, RetainedWorkspace } from "../../shared/types";
import { DraftStore } from "../drafts";
import { writePrivateAtomic } from "../state-files";

export const uuid = (s: unknown): s is string =>
  typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);

export function managedRoots(userData: string, testing = false): [string, string, ...string[]] {
  // Never use a real profile or another test's root in isolated desktop tests.
  const base = testing ? userData + "-Chat" : path.join(path.dirname(userData), "HeyWorkspace");
  return [base, base + "-dev", ...(!testing&&path.basename(userData)==="heyClaude X"?[userData+"-Chat"]:[])];
}

type Allocation = {
  draftId: string;
  workspaceId: string;
  conversationKey: string;
  projectId?: string;
  endpoint: string;
  updatedAt: number;
  state: "draft" | "creating" | "starting" | "sent" | "discarded";
  fingerprint?: string;
  imports: string[];
  options?: DraftOptions;
  holders: string[];
  requestId?: string;
  pendingSession?: string;
};

export type ChatLaunch = { workspace: string; scope: ConversationScope; park: (sessionId: string) => void; optOut: (options: DraftOptions) => void; cancel: (deleting?:boolean) => void; seal: () => void };
const invalid = "独立目录不存在或身份已改变，保留原对话。请恢复原目录或新建对话。";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function checkDirectory(file: string, create = false) {
  if (create) {
    try { mkdirSync(file, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  const st = lstatSync(file, { bigint: true });
  if (!st.isDirectory() || (process.getuid && (Number(st.uid) !== process.getuid() || (st.mode & 0o077n)))) throw new Error(invalid);
  return [st.dev, st.ino, st.birthtimeNs].join(":");
}

/** One registry per server. It stores only local keys, identity checks and relative imports.
 * Do not infer ownership from a path provided by the renderer or from a directory name. */
export class ChatWorkspaces {
  private rows: Allocation[];
  private readonly parent: string;
  private readonly busy = new Set<string>();
  private readonly launches = new Map<string, { requestId: string; promise: Promise<void> }>();

  constructor(private readonly owner: string, private readonly file: string, private readonly root: string,
    private readonly userData: string, private readonly endpoint: () => string,
    private readonly drafts:DraftStore) {
    this.parent = path.join(root, digest(serverKey(owner)).slice(0, 32));
    const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, rows: [] };
    if (data.version !== 1 || !Array.isArray(data.rows) || !data.rows.every((r: Allocation) =>
      r && uuid(r.draftId) && uuid(r.workspaceId) && uuid(r.conversationKey) && (!r.projectId || uuid(r.projectId))
      && typeof r.endpoint === "string" && ["draft", "creating", "starting", "sent", "discarded"].includes(r.state)
      && Array.isArray(r.imports) && r.imports.every(i => typeof i === "string") && Number.isFinite(r.updatedAt))) {
      throw new Error("独立目录登记损坏，已停止分配，请检查备份。");
    }
    this.rows = data.rows;
    for (const field of ["draftId", "workspaceId", "conversationKey"] as const) {
      if (new Set(this.rows.map(r => r[field])).size !== this.rows.length) throw new Error("独立目录登记重复");
    }
    for (const r of this.rows) {
      // Older registries did not track forks. They must never be released from a missing list entry.
      r.holders ??= r.state === "sent" ? ["unknown-legacy-reference"] : [];
      if (!Array.isArray(r.holders) || r.holders.some(k => typeof k !== "string")) throw new Error("引用登记损坏");
    }
    // A send is impossible before seal() has durably changed 'starting' to 'sent'.
    for (const row of this.rows) if (row.state === "starting") row.state = row.holders.length ? "sent" : "draft";
    // Publish each migration before dropping its legacy source. Retry after interruption is idempotent.
    if(this.rows.some(r=>r.options)){
      for(const row of this.rows){
        if(!row.options||row.state==="sent"||row.state==="discarded")continue;
        const key="chat:"+row.draftId;
        if(!drafts.preferences(key))drafts.savePreferences(key,{...row.options,
          memoryOff:row.options.memoryOff||drafts.memoryOff(key)});
      }
      drafts.flushChecked();
      this.write(rows=>rows.map(({options,...row})=>row));
    }
  }

  recoverInterrupted(move:(from:string,to:string,later:()=>string)=>boolean) {
    for (const row of [...this.rows]) {
      if (row.state !== "draft" || !row.pendingSession || !this.current(row)) continue;
      const allocate=()=>{
        if(!this.current(row))throw new Error("原连接已变化，无法继续保存这份草稿");
        const sibling=this.prepare(row.projectId,new Set(),true);
        const options=this.drafts.preferences("chat:"+row.draftId);
        if(options)this.setOptions(sibling.draftId,options);
        return "chat:"+sibling.draftId;
      };
      const sibling=allocate();
      if (!move(row.pendingSession,sibling,allocate)) { this.discard(sibling.slice(5)); this.drafts.delete(sibling); }
      this.update(row,{pendingSession:undefined});
    }
  }
  private write(change: (rows: Allocation[]) => Allocation[]) {
    const next = change(this.rows);
    writePrivateAtomic(this.file, JSON.stringify({ version: 1, rows: next }));
    this.rows = next;
  }
  private update(r: Allocation, patch: Partial<Allocation>) {
    const current = this.rows.find(row => row.draftId === r.draftId);
    if (!current) throw new Error("草稿已关闭");
    const next = { ...current, ...patch, updatedAt: Date.now() };
    this.write(rows => rows.map(entry => entry.draftId === r.draftId ? next : entry));
    return next;
  }
  private current(r: Allocation) { return r.endpoint === digest(this.endpoint()); }
  private draft(id: string) {
    const row = this.rows.find(r => r.draftId === id);
    if (!row || row.state !== "draft" || !this.current(row)) throw new Error("草稿已关闭、正在发送或连接身份已变化，请重新打开。");
    return row;
  }
  private candidates(projectId?: string, skip = new Set<string>()) {
    return this.rows.filter(r => r.state === "draft" && this.current(r) && r.projectId === projectId && !skip.has(r.draftId))
      .reverse().sort((a,b) => b.updatedAt - a.updatedAt);
  }
  prepare(projectId?: string, skip = new Set<string>(), fresh = false): ChatDraft {
    if (projectId !== undefined && !uuid(projectId)) throw new Error("项目编号无效");
    let row = fresh ? undefined : this.candidates(projectId,skip)[0];
    if (!row) {
      row = { draftId: randomUUID(), workspaceId: randomUUID(), conversationKey: randomUUID(), projectId,
        endpoint: digest(this.endpoint()), updatedAt: Date.now(), state: "draft", imports: [], holders: [] };
      this.write(rows => [...rows, row!]);
    }
    return this.info(row.draftId,skip);
  }
  retired(active:Set<string>,skip=new Set<string>()) {
    return this.rows.filter(r=>r.state==="draft" && this.current(r) && r.projectId && !active.has(r.projectId) &&
      !skip.has(r.draftId)).map(r=>({id:r.draftId,updatedAt:r.updatedAt})).sort((a,b)=>b.updatedAt-a.updatedAt);
  }
  releaseProjectDraft(id:string,active:Set<string>,skip=new Set<string>()) {
    const row=this.draft(id);
    if(!row.projectId || active.has(row.projectId) || skip.has(id)) throw new Error("无法取回这个项目草稿");
    this.update(row,{projectId:undefined});
  }
  touchDraft(id:string) { this.update(this.draft(id),{}); }
  writable(id: string) {
    return this.rows.some(r => r.draftId === id && r.state === "draft" && this.current(r));
  }
  private listing(r: Allocation) {
    const entries = [];
    let remaining = 10_000;
    const inspect = (file:string,depth:number):string => {
      if (depth>48 || --remaining<0) throw new Error("草稿文件过多");
      const st=lstatSync(file,{bigint:true});
      if (!st.isDirectory() && (!st.isFile() || st.nlink!==1n)) throw new Error("草稿内存在不支持的文件或链接");
      return digest(JSON.stringify([[st.dev,st.ino,st.mtimeNs,st.ctimeNs,st.size].join(":"),
        st.isDirectory() ? readdirSync(file).sort().map(name=>[name,inspect(path.join(file,name),depth+1)]) : []]));
    };
    if (r.fingerprint) {
      const dir = this.checked(r);
      for (const name of readdirSync(dir)) {
        const st = lstatSync(path.join(dir,name), { bigint:true });
        if (!st.isDirectory() && (!st.isFile() || st.nlink !== 1n)) throw new Error("草稿内存在不支持的文件或链接");
        entries.push({name,bytes:st.isDirectory() ? undefined : Number(st.size), stamp:inspect(path.join(dir,name),0)});
      }
    }
    const revision = digest(JSON.stringify(entries.sort((a,b) => a.name < b.name ? -1 : 1)));
    const files = entries.map(({name,bytes}) => ({name,bytes})).sort((a,b) => {
      const index = (name:string) => r.imports.includes(name) ? r.imports.indexOf(name) : Infinity;
      return index(a.name)-index(b.name);
    });
    return { files, imports: files.map(f => f.name), revision };
  }
  private draftGroups(active: Allocation, skip: Set<string>) {
    const groups = new Map<string, { summary: DraftSummary; ids: string[] }>();
    for (const row of this.candidates(active.projectId,skip)) {
      if (row.pendingSession) continue;
      const key = "chat:"+row.draftId;
      const text = this.drafts.get(key);
      const image = this.drafts.imageReference(key);
      // Inspect only the top level. Never read image bytes or traverse other drafts' trees.
      let names: string[] = [];
      let unavailable = false;
      if (row.fingerprint) {
        try { names = readdirSync(this.checked(row)).sort(); }
        catch { unavailable = true; }
      }
      const title = text.trim().replace(/\s+/g," ");
      if (!title && !image && !names.length && !unavailable) continue;
      const preview = [title && Array.from(title.slice(0,160)).slice(0,80).join(""),
        image && "图片", unavailable ? "目录不可用" : names.length && (names.length===1 ? names[0] : names.length+" 个文件")
      ].filter(Boolean).join(" · ");
      // Only plain text can be compared without inspecting attachment contents.
      const unique = image || names.length || unavailable ? row.draftId : undefined;
      const signature = digest(JSON.stringify([text,this.drafts.preferences(key),this.drafts.memoryOff(key),
        unique,image,names,unavailable]));
      const group = groups.get(signature);
      if (group) {
        group.ids.push(row.draftId);
        group.summary.copies++;
      } else {
        groups.set(signature,{ids:[row.draftId],summary:{
          id:row.draftId,updatedAt:row.updatedAt,preview,copies:1,version:""
        }});
      }
    }
    for (const [signature,{summary,ids}] of groups) summary.version=digest(JSON.stringify([signature,ids]));
    return [...groups.values()].filter(group=>!group.ids.includes(active.draftId));
  }

  discardOther(activeId:string, expected:DraftSummary, skip:Set<string>) {
    const active=this.draft(activeId);
    const group=this.draftGroups(active,skip).find(({summary}) =>
      summary.id===expected.id && summary.version===expected.version && summary.copies===expected.copies);
    if (!group || skip.has(activeId) || group.ids.some(id=>this.busy.has(id)))
      throw new Error("草稿已变化或正在使用，请重新打开后确认");
    const ids=new Set(group.ids);
    this.write(rows=>rows.filter(r=>!ids.has(r.draftId)||r.fingerprint).map(r=>
      ids.has(r.draftId)?{...r,state:"discarded",updatedAt:Date.now()}:r));
    for (const id of ids) this.drafts.delete("chat:"+id);
    this.drafts.confirmDeletion();
  }

  info(id: string, skip = new Set<string>()): ChatDraft {
    const r = this.draft(id);
    const base = { draftId:id, connectionId:this.owner, projectId:r.projectId, options:this.drafts.preferences("chat:"+id),
      others:this.draftGroups(r,skip).map(group=>group.summary) };
    try { return { ...base, ...this.listing(r) }; }
    catch { return { ...base, files:[], imports:[], unavailable:true, revision:"" }; }
  }
  setOptions(id:string, options:DraftOptions) { this.draft(id); this.drafts.savePreferences("chat:"+id,options); }
  verify(id:string, revision:string) {
    if (this.listing(this.draft(id)).revision !== revision) throw new Error("草稿文件有变化，请检查更新后的清单再发送。");
  }
  detach(id:string, name:string, revision:string) {
    if (this.busy.has(id)) throw new Error("请等待文件或发送操作完成");
    const r = this.draft(id);
    const listing = this.listing(r);
    if (listing.revision !== revision || !listing.imports.includes(name)) throw new Error("文件有变化，请刷新后重试");
    const other:Allocation = { draftId:randomUUID(), workspaceId:randomUUID(), conversationKey:randomUUID(),
      endpoint:r.endpoint, state:"discarded", updatedAt:Date.now(), imports:[name], holders:[] };
    const dest = this.directory(other.workspaceId);
    mkdirSync(dest,{mode:0o700});
    other.fingerprint = this.fingerprint(other.workspaceId);
    this.write(rows => [...rows,other]);
    renameSync(path.join(this.checked(r),name),path.join(this.checked(other),name));
    this.update(r,{imports:listing.imports.filter(v => v !== name)});
  }
  discard(id: string) {
    const r = this.draft(id);
    if (this.busy.has(id)) throw new Error("请等待文件或发送操作完成");
    if (!r.fingerprint) this.write(rows => rows.filter(x => x !== r));
    else this.update(r, { state: "discarded" });
  }
  private directory(id: string) { return path.join(this.parent, id); }
  private fingerprint(id: string) {
    return [this.root, this.parent, this.directory(id)].map(p => checkDirectory(p)).join("/");
  }
  private allocate(r: Allocation) {
    if (r.fingerprint) { this.checked(r); return r; }
    const dir = this.directory(r.workspaceId);
    assertWorkspaceAllowed(this.root, { userData: this.userData });
    checkDirectory(this.root, true);
    checkDirectory(this.parent, true);
    this.update(r, { state: "creating" });
    // EEXIST or a crash here leaves an unknown directory. Never adopt or remove it.
    mkdirSync(dir, { mode: 0o700 });
    return this.update(r, { fingerprint: this.fingerprint(r.workspaceId), state: "draft" });
  }
  private checked(r: Allocation) {
    const [primary,,legacy]=managedRoots(this.userData);
    const roots=legacy&&this.root===primary&&r.state==="sent"?[primary,legacy]:[this.root];
    for(const root of roots)try {
      const parent=path.join(root,path.basename(this.parent));
      const file=path.join(parent,r.workspaceId);
      if(r.fingerprint&&[root,parent,file].map(p=>checkDirectory(p)).join("/")===r.fingerprint&&
        this.current(r)&&realpathSync.native(file)===file){
        assertWorkspaceAllowed(file,{userData:this.userData});
        return file;
      }
    }catch{ /* Only the original registered directory can match. */ }
    throw new Error(invalid);
  }
  validate(workspace: string, scope: ConversationScope) {
    const r = this.rows.find(x => x.workspaceId === scope.workspaceId && x.projectId === scope.projectId);
    if (!r || !uuid(scope.conversationKey) || scope.surface !== "chat" || !["sent", "starting"].includes(r.state) ||
        this.busy.has("remove:" + r.workspaceId) || this.checked(r) !== workspace) throw new Error(invalid);
  }
  existing(id: string) {
    const r = this.draft(id);
    return r.fingerprint ? this.checked(r) : undefined;
  }
  async attach(id: string, copy: (dir: string) => Promise<string[]>) {
    if (this.busy.has(id)) throw new Error("草稿正在使用中");
    this.busy.add(id);
    try {
      const r = this.allocate(this.draft(id));
      let paths: string[] = [];
      try { return paths = await copy(this.checked(r)); }
      finally {
        const listing = this.listing({ ...r,imports:[...r.imports,...paths] });
        this.update(r, { imports:listing.imports });
      }
    } finally { this.busy.delete(id); }
  }
  launch(id: string, requestId: string, start: (options: ChatLaunch) => Promise<void>, revision?:string): Promise<void> {
    const existing = this.launches.get(id);
    if (existing && requestId === existing.requestId) return existing.promise;
    if (!uuid(requestId) || this.busy.has(id)) return Promise.reject(new Error("无效或重复的发送请求"));
    this.busy.add(id);
    const promise = Promise.resolve().then(async () => {
      if (revision !== undefined) this.verify(id,revision);
      let r = this.update(this.allocate(this.draft(id)), { state: "starting", requestId });
      let sealed = false, parked = false;
      try {
        await start({ workspace: this.checked(r),
          scope: { surface: "chat", conversationKey: r.conversationKey, workspaceId: r.workspaceId, projectId: r.projectId },
          park: sessionId => {
            if (sealed) throw new Error("消息已提交");
            r = this.update(r, { pendingSession:sessionId });
            parked = true;
          },
          optOut: options => {
            if (sealed || this.drafts.memoryOff("chat:"+id)) return;
            this.drafts.savePreferences("chat:"+id,{...options,memoryOff:true});
          },
          cancel: deleting => {
            if (!parked || sealed) return;
            const current=this.rows.find(row => row.draftId===id)!;
            this.update(current,deleting?{state:current.holders.length?"sent":"discarded",pendingSession:undefined}:
              {state:current.holders.length?"sent":"draft"});
            if(deleting)sealed=true;
            parked=false;
          },
          seal: () => {
            if (sealed) throw new Error("消息已提交");
            this.checked(r);
            if (revision !== undefined && this.listing(r).revision!==revision) throw new Error("草稿文件有变化，请检查后重新发送");
            this.update(r, { state: "sent", pendingSession:undefined, holders:[...new Set([...(this.rows.find(row => row.draftId === id)?.holders ?? []),r.conversationKey])] });
            sealed = true;
          } });
      } finally {
        if (!sealed && !parked) this.update(r, { state: "draft", pendingSession:undefined });
      }
    }).finally(() => { this.busy.delete(id); this.launches.delete(id); });
    this.launches.set(id, { requestId, promise });
    return promise;
  }

  /** A derived conversation holds its own reference even if the list index is later lost. */
  retain(scope: ConversationScope,captured?:string) {
    const r = this.rows.find(row => row.workspaceId === scope.workspaceId);
    if (!r || !uuid(scope.conversationKey) || !["sent","starting"].includes(r.state)) throw new Error(invalid);
    if(captured!==undefined) {
      // An existing holder may finish its local transcript even if the SSH alias now points elsewhere.
      if(digest(captured)!==r.endpoint)throw new Error(invalid);
      if(r.holders.includes(scope.conversationKey))return;
    }
    if(!this.current(r))throw new Error(invalid);
    if (!r.holders.includes(scope.conversationKey)) this.update(r, { holders:[...r.holders,scope.conversationKey] });
  }
  release(scope: ConversationScope) {
    const r = this.rows.find(row => row.workspaceId === scope.workspaceId);
    if (r && uuid(scope.conversationKey) && r.holders.includes(scope.conversationKey)) {
      this.update(r, { holders:r.holders.filter(k => k !== scope.conversationKey) });
    }
  }

  retained(references: () => readonly string[]): RetainedWorkspace[] {
    const refs = references();
    const result: RetainedWorkspace[] = [];
    for (const r of this.rows) {
      if (r.state === "draft" || r.state === "starting" || this.busy.has(r.draftId)) continue;
      const entry = { id: r.workspaceId, updatedAt: r.updatedAt, imports: r.imports.length };
      let dir: string;
      try { dir = this.checked(r); } catch { result.push({ ...entry, state: "unavailable" }); continue; }
      if (!r.holders.length && !refs.some(p => isPathWithin(p, dir) || isPathWithin(dir, p))) result.push({ ...entry, state: "unused" });
    }
    if (existsSync(this.parent)) {
      checkDirectory(this.root); checkDirectory(this.parent);
      for (const name of readdirSync(this.parent)) {
        if (uuid(name) && !this.rows.some(r => r.workspaceId === name)) result.push({ id: name, updatedAt: 0, imports: 0, state: "unregistered" });
      }
    }
    return result;
  }
  unused(id: string, references: () => readonly string[]) {
    if (!uuid(id) || !this.retained(references).some(w => w.id === id && w.state === "unused")) throw new Error("目录仍在使用或身份不明，不能清理。");
    return this.checked(this.rows.find(r => r.workspaceId === id)!);
  }
  async trash(id: string, references: () => readonly string[], move: (dir: string) => Promise<void>) {
    const token = "remove:" + id;
    if (this.busy.has(token)) throw new Error("正在清理");
    this.busy.add(token);
    try {
      const dir = this.unused(id, references);
      await move(dir);
      this.write(rows => rows.filter(r => r.workspaceId !== id));
    } finally { this.busy.delete(token); }
  }
}

export function assertExternalSource(file: string, roots: readonly string[]) {
  if (typeof file !== "string" || !path.isAbsolute(file) || roots.some(root =>
    isPathWithin(file, root) || isPathWithin(root, file))) throw new Error("请从独立目录以外选择文件。");
}
