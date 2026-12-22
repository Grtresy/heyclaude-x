import { approval, failure, uncertain } from "./claim-terms";
import { projectSurface } from "../../../../shared/memory-v2";
import { constants, lstatSync, promises as fs, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";
import type { ChatItem, SavedSession, SessionMeta, ToolItem, UserItem } from "../../../../shared/types";
import { uuid } from "../../chat-workspaces";
import { plain } from "../knowledge";
import { MAX_FILE, sha, stamp } from "../paths";
import { oneOffStyle } from "./communication";

export type ConversationRow = {
  message: string;
  role: "user" | "assistant" | "tool";
  at: number;
  digest: string;
  text: string;
  outcome?: "success" | "failure";
};
export type ConversationTurn = { id: string; at: number; rows: ConversationRow[] };
export type ConversationSnapshot = {
  turns: ConversationTurn[];
  skipped: number;
  version: string;
  current: () => boolean;
};
type Scope = { owner: string; project: string; identity: string; id?: string; key?: string };
type ReadOptions = Scope & {
  directory: string;
  id: string;
  key: string;
  /** Exclusive opt-in time. Only the separate, reviewed history import may pass "history". */
  since: number | "history";
  /** Recheck the grant generation, live destination and conversation exclusion, including for imports. */
  allowed: () => boolean;
  signal?: AbortSignal;
};
const unavailable = () => new Error("对话不可用或授权已变化，请重新核对来源");
const validId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{8,64}$/.test(v);
const validTime = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 8.64e15;

/** Apply the existing project checks to the whole value before any slicing. Drop suspect values intact. */
export function safeMemoryText(value: unknown, max: number): value is string {
  if (typeof value !== "string" || !Number.isSafeInteger(max) || max < 1 || value.length > 2 * max || !plain(value, max)) return false;
  const normalized = value.normalize("NFKC").replace(/[\u200b-\u200f\ufeff`*]/gu, "");
  if (normalized !== value && !plain(normalized, max)) return false;
  // ProjectDetails.quote pastes the passage into the composer. Its delivery is not a
  // grant to store the passage as the user's own statement or to bypass file scope.
  if (/【\s*手动引用\s*·/u.test(normalized)) return false;
  return !/(?:heyclaude:\/\/|<\/?(?:desktop_reference|thinking|analysis)\b|\b(?:bearer|basic)\s+[\w+./=-]{6,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:ssh-(?:rsa|ed25519)|ecdsa-sha2-\S+)\s+[\w+/]{12,})/iu.test(normalized)
    && !/(?:password|passwd|passphrase|api[_ -]?key|token|secret|authorization|cookie|口令|密码|私钥|密钥|令牌|验证码)[ \t"']*(?:[:=|]|是|为|\n)\s*\S/iu.test(normalized);
}

const validScope = (scope: Scope) => uuid(scope.project) &&
  typeof scope.owner === "string" && /^[\w-]{1,80}$/.test(scope.owner) && !/^_unassigned$/i.test(scope.owner) &&
  typeof scope.identity === "string" && /^[a-f0-9]{64}$/.test(scope.identity);

/** A title, workspace, archive flag or copied parent message never establishes project membership. */
export function eligibleConversation(meta: SessionMeta, scope: Scope): boolean {
  return !!meta && validScope(scope) && validId(meta.id) && uuid(meta.conversationKey) &&
    (scope.id === undefined || scope.id === meta.id) && (scope.key === undefined || scope.key === meta.conversationKey) &&
    meta.connectionId === scope.owner && meta.projectId === scope.project && meta.memoryIdentity === scope.identity &&
    projectSurface(meta.surface) && meta.taskId === undefined && meta.startedBy === undefined && meta.forkedFrom === undefined &&
    (meta.memoryOff === undefined || meta.memoryOff === false);
}

function row(item: ChatItem, text: string, role: ConversationRow["role"], outcome?: ConversationRow["outcome"]): ConversationRow {
  return { message: item.id, at: item.at!, text, role, digest: sha(text), ...(outcome && { outcome }) };
}

// A successful launch of a background command does not establish its eventual outcome. Use the
// desktop executor's own status only. Neither a printed "[exit 0]" nor a model claim can override it.
const operations = new Map([["bash", "前台命令"], ["write_file", "文件写入"], ["edit_file", "文件编辑"], ["notebook_edit", "笔记本编辑"]]);
// A filename may have come from a private tool result. Only repeat a simple relative
// name already present verbatim as a token in this same eligible user message.
function observedWork(item: ToolItem, request: string): string {
  if (item.name === "bash") {
    switch (item.workReceipt) {
      case "test": return "（测试命令）";
      case "typecheck": return "（类型检查命令）";
      case "build": return "（构建命令）";
      case "lint": return "（静态检查命令）";
      default: return "";
    }
  }
  if (item.status !== "done") return "";
  const change = item.workReceipt === "created" ? "新增文件" : item.workReceipt === "modified" ? "文件内容有变化" :
    item.workReceipt === "unchanged" ? "文件内容相同" : undefined;
  if (!change) return "";
  const name = item.changedPath;
  const named = typeof name === "string" && name.length <= 96 && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*[.][a-zA-Z0-9]+$/.test(name) &&
    !failure.test(name) && !uncertain.test(name) && !approval.test(name) &&
    safeMemoryText(name,96) && request.split(/[\s，。；、：()（）“”「」]+/u).includes(name);
  return "（"+(named ? name+"，" : "")+change+"）";
}

function receipt(item: ToolItem, from: number | undefined, request: string): ConversationRow | undefined {
  const operation = operations.get(item.name);
  if (!operation || item.parentId !== undefined || item.delivery !== undefined || item.undone || item.stoppedByUser ||
      !item.input || typeof item.input !== "object" || Array.isArray(item.input) || item.input.run_in_background ||
      !["user", "rule", "session", "native", "mode"].includes(item.decidedBy ?? "") ||
      !validTime(from) || !validTime(item.at) || item.at < from ||
      !validTime(item.startedAt) || item.startedAt < item.at || !validTime(item.endedAt) || item.endedAt < item.startedAt ||
      (item.status !== "done" && item.status !== "error")) return;
  const success = item.status === "done";
  return { ...row(item, "本机" + operation + observedWork(item, request) + (success ? "执行成功" : "执行失败") + "，仅表示该次工具状态。", "tool",
    success ? "success" : "failure"), at: item.endedAt };
}

type Answer = Extract<ChatItem, {kind: "assistant"}>;
type OpenTurn = { user: UserItem; tools: ConversationRow[]; answer?: Answer; mixed: boolean };

// A remote tool ID has a different format from our local message UUIDs. A collision makes
// both tool receipts ambiguous, but must never mask the user's own message with that ID.
function ambiguousIds(items: readonly ChatItem[]) {
  const seen = new Set<string>(), duplicates = new Set<string>();
  const local = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") throw unavailable();
    // Even a collision past the requested turns invalidates a local message.
    if (item.kind === "user" || item.kind === "assistant" || item.kind === "turn") {
      if (!validId(item.id) || local.has(item.id)) throw unavailable();
      local.add(item.id);
    }
    if (seen.has(item.id)) duplicates.add(item.id);
    seen.add(item.id);
  }
  return duplicates;
}

/** The cursor advances in whole user turns. Never take the tail of an incomplete or mixed turn. */
export function conversationTurns(items: readonly ChatItem[], since: ReadOptions["since"]) {
  return collectTurns(items, since);
}

/** Preview only. Never persist inferred authorship, assistant messages or command output. */
export function legacyCandidates(items:readonly ChatItem[]) {
  const ends=new Map<string,Extract<ChatItem,{kind:"turn"}>>();
  let current:string|undefined;
  for(const item of items){
    if(item.kind==="user")current=item.id;
    if(item.kind==="turn"&&current){ends.set(current,item);current=undefined;}
  }
  return collectTurns(items,"history",undefined,true).turns.map(t=>{
    const end=ends.get(t.id)!;
    return {id:t.id,text:t.rows[0].text,at:t.at,end:end.id,finished:end.at!};
  });
}

function collectTurns(items: readonly ChatItem[], since: ReadOptions["since"], selected?: Set<string>, legacy=false) {
  if (!Array.isArray(items) || (since !== "history" && !validTime(since))) throw unavailable();
  const turns: ConversationTurn[] = [];
  const duplicates = ambiguousIds(items);
  let open: OpenTurn | undefined, skipped = 0;
  let actions: { label: string }[] = [];
  // The SDK retains earlier context. Once it has seen excluded sources, even a later uncited
  // assistant answer may repeat them. Direct desktop input and fixed receipts stay separable.
  let privateContext = false;
  for (const item of items) {
    if (selected?.size === 0) break;
    switch (item.kind) {
      case "next_step":
        actions = Array.isArray(item.actions) ? item.actions : [];
        break;
      case "user": {
        // Older transcripts did not distinguish a button click from a typed message.
        // Skip an exact match, including a cancelled click retried with a fresh message ID.
        const button = actions.some(action => action?.label === item.text);
        if (!button || item.delivery !== "cancelled") actions = [];
        const overlapping = open?.user.delivery === "delivered";
        if (open) {
          if (open.user.delivery !== "cancelled") privateContext = true;
          skipped++;
        }
        const mixed = button || overlapping || !!item.appended || !!item.continued || !!item.legacyUnconfirmed || (legacy ? item.memorySource!==undefined || !!item.memoryReceipt : item.memorySource !== true) ||
          !!(item as UserItem & {memoryCommand?: true}).memoryCommand || item.delivery !== "delivered" ||
          !validTime(item.at) || (since !== "history" && item.at <= since) ||
          !!item.images?.length || !!item.imagesUnsent || !safeMemoryText(item.text, 4000) ||
          item.text.trimStart().startsWith("/") || oneOffStyle(item.text);
        const context = item.memoryReceipt;
        if ((mixed && item.delivery !== "cancelled") || context?.refs?.length || context?.calls ||
            context?.overview?.count || context?.memoryV2?.count || context?.preferences)
          privateContext = true;
        open = { user: item, mixed, tools: [] };
        break;
      }
      case "event":
      case "error":
        privateContext = true;
        if (open) open.mixed = true;
        break;
      case "tool": {
        // Even a successful local command could have displayed unrelated project material.
        // Do not inspect its output or accept an assistant paraphrase of it as a new source.
        privateContext = true;
        if (!open || open.mixed) break;
        open.answer = undefined;
        if (typeof item.id !== "string" || !/^[\w-]{1,128}$/.test(item.id) || duplicates.has(item.id)) break;
        const result = receipt(item, open.user.at, open.user.text);
        if (result) open.tools.push(result);
        break;
      }
      case "thinking":
        if (open) open.answer = undefined;
        break;
      case "assistant":
        // project_read calls have no ToolItem. LiveSession marks a preceding segment
        // intermediate when the private read starts, even before the receipt is updated.
        if (item.intermediate) privateContext = true;
        if (open) open.answer = item.intermediate ? undefined : item;
        break;
      case "turn": {
        if (item.sideQuestions || item.keepWarms) privateContext = true;
        if (!open) break;
        const { user, answer, tools, mixed } = open;
        open = undefined;
        if (mixed || item.subtype !== "success" || !validTime(item.at) || item.at < user.at!) {
          if (user.delivery !== "cancelled") privateContext = true;
          skipped++;
          break;
        }
        // Unselected answers can still prevent the use of a later assistant response.
        if (!privateContext && answer) {
          if (!validTime(answer.at) || answer.at < user.at! || answer.at > item.at ||
              !safeMemoryText(answer.text, 4000) || /\[R\d+\]/i.test(answer.text)) privateContext = true;
        }
        // Parallel calls can finish in a different order. Never count a late completion.
        const receipts = tools.filter(r => r.at <= item.at!).sort((a, b) => a.at - b.at);
        const reply = privateContext ? undefined : answer;
        if (selected) {
          const match = selected.has(user.id) || (reply && selected.has(reply.id)) || receipts.some(r => selected.has(r.message));
          if (!match) break;
        }
        const rows = [row(user, user.text, "user"), ...receipts];
        if (reply) rows.push(row(reply, reply.text, "assistant"));
        // This private set tracks messages, including several from the same turn.
        if (selected) for (const r of rows) selected.delete(r.message);
        turns.push({ id: user.id, at: user.at!, rows });
        break;
      }
    }
  }
  return { turns, skipped: skipped + Number(!!open) };
}

function fingerprint(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(MAX_FILE) ||
      (process.getuid && Number(stat.uid) !== process.getuid())) throw unavailable();
  return stamp(stat);
}

/** Bind a reviewed prefix to the exact migrated conversation. Never infer future consent from a workspace. */
export function reviewedPrefix(saved:SavedSession,count=saved.items.length){
  const {id,conversationKey,connectionId,projectId,memoryIdentity,workspace}=saved.meta;
  const turns=legacyCandidates(saved.items.slice(0,count));
  return {count,turns:turns.length,digest:sha(JSON.stringify([id,conversationKey,connectionId,projectId,memoryIdentity,workspace,count,turns]))};
}

/** A complete logical snapshot for history import. Renaming or archiving must not trigger a paid repeat. */
export function readConversation(options: ReadOptions): Promise<ConversationSnapshot> {
  return readTranscript(options, (items, since, legacy) => {
    const result = conversationTurns(items, since);
    if(legacy.length){
      result.turns=[...legacy,...result.turns].sort((a,b)=>a.at-b.at);
      result.skipped=Math.max(0,result.skipped-legacy.length);
    }
    return { ...result, version: sha(JSON.stringify(result.turns)) };
  });
}

/** Resolve previously enrolled evidence by message, independently of the recorded turn.
 * A projection must never serve as a version or import cursor. */
export function readEvidenceTurns(options: Omit<ReadOptions, "since">, messages: ReadonlySet<string>) {
  const selected = new Set(messages);
  return readTranscript({ ...options, since: "history" }, (items, since, legacy) => ({
    turns: [...legacy.filter(t=>selected.has(t.id)),...collectTurns(items, since, selected).turns],
  }));
}

/** Read one named, private local transcript. Do not call TranscriptStore.load: that path also repairs state. */
async function readTranscript<T>(options: ReadOptions, select: (items: ChatItem[], since: ReadOptions["since"], legacy: ConversationTurn[]) => T) {
  try {
    const { directory, id, key, since, allowed, signal, ...scope } = options;
    if (!validScope(scope) || !validId(id) || !uuid(key) || !path.isAbsolute(directory) || path.resolve(directory) !== directory ||
        (since !== "history" && !validTime(since))) throw unavailable();
    const file = path.join(directory, id + ".json");
    function check() {
      if (signal?.aborted || allowed() !== true || realpathSync.native(file) !== file) throw unavailable();
      return fingerprint(lstatSync(file, { bigint: true }));
    }
    const expected = check();
    const review=path.join(directory,"..","reviewed-history",key+".json");
    function reviewStamp(){
      if(since!=="history")return;
      const st=lstatSync(review,{bigint:true,throwIfNoEntry:false});
      if(!st)return;
      if(st.size>1024n||realpathSync.native(review)!==review)throw unavailable();
      return fingerprint(st);
    }
    const approved=reviewStamp();
    let valid = true;
    const current = () => {
      try { valid = valid && check() === expected && approved===reviewStamp(); } catch { valid = false; }
      return valid;
    };
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let saved: SavedSession;
    try {
      const stat = await handle.stat({ bigint: true });
      if (fingerprint(stat) !== expected || !current()) throw unavailable();
      const bytes = Buffer.alloc(Number(stat.size));
      for (let offset = 0; offset < bytes.length;) {
        if (signal?.aborted || allowed() !== true) throw unavailable();
        const { bytesRead } = await handle.read(bytes, offset, Math.min(128 * 1024, bytes.length - offset), offset);
        if (!bytesRead) throw unavailable();
        offset += bytesRead;
      }
      if (fingerprint(await handle.stat({ bigint: true })) !== expected || !current()) throw unavailable();
      saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } finally {
      await handle.close();
    }
    if (!current() || !eligibleConversation(saved?.meta, { ...scope, id, key }) ||
        (saved.connectionId !== undefined && saved.connectionId !== scope.owner)) throw unavailable();
    let items=saved.items;
    if(saved.legacyReview!==undefined){
      if(since!=="history"||!/^legacy-[a-f0-9]{40}$/.test(id)||saved.resume||
        !items.every((x,i)=>i%2===0?x.kind==="user"&&x.memorySource===undefined:x.kind==="turn"))throw unavailable();
      const binding={owner:scope.owner,project:scope.project,identity:scope.identity,root:saved.meta.workspace};
      if(sha(JSON.stringify([binding,id,saved.meta.title,items]))!==saved.legacyReview)throw unavailable();
      // Project/connection and exact text were confirmed for history only. No live cursor or V1 eligibility.
      items=items.map(x=>x.kind==="user"?{...x,memorySource:true}:x);
    }
    let legacy:ConversationTurn[]=[];
    if(approved && !saved.legacyReview){
      const {count,digest}=JSON.parse(await fs.readFile(review,"utf8"));
      if(!Number.isSafeInteger(count)||count<1||count>items.length||reviewedPrefix(saved,count).digest!==digest)throw unavailable();
      const permitted=new Set(legacyCandidates(items.slice(0,count)).map(t=>t.id));
      legacy=collectTurns(items,"history",undefined,true).turns.filter(t=>permitted.has(t.id))
        .map(t=>({...t,rows:t.rows.slice(0,1)}));
    }
    const result = select(items, since, legacy);
    if (!current()) throw unavailable();
    return { ...result, current };
  } catch { throw unavailable(); }
}
