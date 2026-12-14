import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { assertWorkspaceAllowed, isPathWithin } from "../../../../src/client/workspace-safety";
import { serverKey } from "../../../../src/client/server-key";
import type { ChatDraft, ConversationScope, RetainedWorkspace } from "../../shared/types";
import { writePrivateAtomic } from "../state-files";

export const uuid = (s: unknown): s is string =>
  typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);

export function managedRoots(userData: string, testing = false): [string, string] {
  // Never use a real profile or another test's root in isolated desktop tests.
  const base = testing ? userData + "-Chat" : path.join(path.dirname(userData), "HeyWorkspace");
  return [base, base + "-dev"];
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
};

export type ChatLaunch = { workspace: string; scope: ConversationScope; seal: () => void };
const invalid = "独立目录不存在或身份已改变，保留原对话。请恢复原目录或新建 Chat。";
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
    private readonly userData: string, private readonly endpoint: () => string) {
    this.parent = path.join(root, digest(serverKey(owner)).slice(0, 32));
    const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, rows: [] };
    if (data.version !== 1 || !Array.isArray(data.rows) || !data.rows.every((r: Allocation) =>
      r && uuid(r.draftId) && uuid(r.workspaceId) && uuid(r.conversationKey) && (!r.projectId || uuid(r.projectId))
      && typeof r.endpoint === "string" && ["draft", "creating", "starting", "sent", "discarded"].includes(r.state)
      && Array.isArray(r.imports) && r.imports.every(i => typeof i === "string") && Number.isFinite(r.updatedAt))) {
      throw new Error("独立目录登记损坏，已停止分配，请检查备份。");
    }
    this.rows = data.rows;
    // A send is impossible before seal() has durably changed 'starting' to 'sent'.
    for (const row of this.rows) if (row.state === "starting") row.state = "draft";
  }

  private write(change: (rows: Allocation[]) => Allocation[]) {
    const next = change(this.rows);
    writePrivateAtomic(this.file, JSON.stringify({ version: 1, rows: next }));
    this.rows = next;
  }
  private update(r: Allocation, patch: Partial<Allocation>) {
    const next = { ...r, ...patch, updatedAt: Date.now() };
    this.write(rows => rows.map(entry => entry.draftId === r.draftId ? next : entry));
    return next;
  }
  private current(r: Allocation) { return r.endpoint === digest(this.endpoint()); }
  private draft(id: string) {
    const row = this.rows.find(r => r.draftId === id);
    if (!row || row.state !== "draft" || !this.current(row)) throw new Error("草稿已关闭、正在发送或连接身份已变化，请重新打开。");
    return row;
  }
  prepare(projectId?: string): ChatDraft {
    if (projectId !== undefined && !uuid(projectId)) throw new Error("项目编号无效");
    let row = this.rows.find(r => r.state === "draft" && this.current(r) && r.projectId === projectId);
    if (!row) {
      row = { draftId: randomUUID(), workspaceId: randomUUID(), conversationKey: randomUUID(), projectId,
        endpoint: digest(this.endpoint()), updatedAt: Date.now(), state: "draft", imports: [] };
      this.write(rows => [...rows, row!]);
    }
    return this.info(row.draftId);
  }
  writable(id: string) {
    return this.rows.some(r => r.draftId === id && r.state === "draft" && this.current(r));
  }
  info(id: string): ChatDraft {
    const r = this.draft(id);
    return { draftId: id, connectionId: this.owner, projectId: r.projectId, imports: [...r.imports] };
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
    try {
      const file = this.directory(r.workspaceId);
      if (r.fingerprint && this.fingerprint(r.workspaceId) === r.fingerprint && this.current(r)) {
        assertWorkspaceAllowed(file, { userData: this.userData });
        return realpathSync.native(file);
      }
    } catch { /* generic error, including a removed directory */ }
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
      const paths = await copy(this.checked(r));
      this.checked(r);
      this.update(r, { imports: [...r.imports, ...paths] });
      return paths;
    } finally { this.busy.delete(id); }
  }
  launch(id: string, requestId: string, start: (options: ChatLaunch) => Promise<void>): Promise<void> {
    const existing = this.launches.get(id);
    if (existing && requestId === existing.requestId) return existing.promise;
    if (!uuid(requestId) || this.busy.has(id)) return Promise.reject(new Error("无效或重复的发送请求"));
    this.busy.add(id);
    const promise = Promise.resolve().then(async () => {
      const r = this.update(this.allocate(this.draft(id)), { state: "starting" });
      let sealed = false;
      try {
        await start({ workspace: this.checked(r),
          scope: { surface: "chat", conversationKey: r.conversationKey, workspaceId: r.workspaceId, projectId: r.projectId },
          seal: () => {
            if (sealed) throw new Error("消息已提交");
            this.checked(r);
            this.update(r, { state: "sent" });
            sealed = true;
          } });
      } finally {
        if (!sealed) this.update(r, { state: "draft" });
      }
    }).finally(() => { this.busy.delete(id); this.launches.delete(id); });
    this.launches.set(id, { requestId, promise });
    return promise;
  }

  retained(references: () => readonly string[]): RetainedWorkspace[] {
    const refs = references();
    const result: RetainedWorkspace[] = [];
    for (const r of this.rows) {
      if (r.state === "draft" || r.state === "starting" || this.busy.has(r.draftId)) continue;
      const entry = { id: r.workspaceId, updatedAt: r.updatedAt, imports: r.imports.length };
      let dir: string;
      try { dir = this.checked(r); } catch { result.push({ ...entry, state: "unavailable" }); continue; }
      if (!refs.some(p => isPathWithin(p, dir) || isPathWithin(dir, p))) result.push({ ...entry, state: "unused" });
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
