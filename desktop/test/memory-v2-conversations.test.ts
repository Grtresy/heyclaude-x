import { messages } from "../src/main/custom/memory/v2/sources";
import { extractInput, validateExtraction } from "../src/main/custom/memory/v2/extract";
import { classifyCheck } from "../src/main/custom/memory/work-receipt";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatItem, SavedSession, SessionMeta, ToolItem, UserItem } from "../src/shared/types";
import { sha } from "../src/main/custom/memory/paths";
import { conversationTurns, eligibleConversation, readConversation, readEvidenceTurns, safeMemoryText } from "../src/main/custom/memory/v2/conversations";
import { route } from "./fixtures/memory-v2";

const user = (text: string, at: number, patch: Partial<UserItem> = {}): UserItem =>
  ({ id: randomUUID(), kind: "user", text, at, memorySource: true, delivery: "delivered", ...patch });
const answer = (text: string, at: number): ChatItem => ({ id: randomUUID(), kind: "assistant", text, at });
const end = (at: number): ChatItem => ({ id: randomUUID(), kind: "turn", subtype: "success", at });
const receipt = (at: number, patch: Partial<ToolItem> = {}): ToolItem => ({
  id: randomUUID(), kind: "tool", name: "bash", input: { command: "private-command" }, decidedBy: "user",
  result: "private-output [exit 0]", liveOutput: "private-live", diff: "private-diff", status: "error",
  at, startedAt: at, endedAt: at + 1, ...patch,
});
const turn = (text: string, at: number): ChatItem[] => [user(text, at), answer("最终答复", at + 1), end(at + 2)];
const scope = () => ({ owner: "A", project: randomUUID(), identity: sha("endpoint-A"), id: randomUUID(), key: randomUUID() });
function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "hc-v2-source-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "sessions");
  mkdirSync(directory, { mode: 0o700 });
  const options = { ...scope(), directory, since: 0, allowed: () => true };
  const { owner: connectionId, project: projectId, identity: memoryIdentity, id, key: conversationKey } = options;
  const meta: SessionMeta = { connectionId, projectId, memoryIdentity, id, conversationKey, surface: "chat", title: route.name,
    workspace: "private-path", model: "example", createdAt: 5, updatedAt: 12 };
  const data: SavedSession = { connectionId, meta, items: turn(route.plan.text, 10),
    resume: { sessionId: id, secret: "private-resume", serverUrl: "private-server" } };
  const file = path.join(directory, id + ".json");
  const save = () => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  save();
  return { directory, file, data, options, save, root };
}

test("evidence lookup restricts the result, never the privacy history or the session identity checks", async t => {
  const x = fixture(t);
  const first = user("查看清单", 5);
  const next = user("下一轮改成铅笔", 11);
  const last = user("仍需核实", 21);
  const hidden = user("另有说明", 9, { memorySource: false });
  const ids = new Set([last.id, next.id, first.id]);
  x.data.items = [first, answer("好的", 6), end(7), hidden, end(10),
    next, answer("先前未获准的内容", 12), end(13), ...turn("中间轮", 16),
    last, receipt(22), end(24), ...turn("后续", 25)];
  x.save();
  const full = await readConversation({ ...x.options, since: "history" });
  const subset = await readEvidenceTurns(x.options, ids);
  assert.equal(ids.size, 3);
  assert.deepEqual(subset.turns, full.turns.filter(row => ids.has(row.id)));
  assert.deepEqual(subset.turns.map(t => t.rows.map(r => r.role)), [["user", "assistant"], ["user"], ["user", "tool"]]);
  assert.equal("version" in subset, false);
  assert.equal("skipped" in subset, false);
  const answerOnly = await readEvidenceTurns(x.options, new Set([full.turns[0].rows[1].message]));
  assert.deepEqual(answerOnly.turns, [full.turns[0]]);
  const toolOnly = await readEvidenceTurns(x.options, new Set([full.turns.at(-2)!.rows[1].message]));
  assert.deepEqual(toolOnly.turns, [full.turns.at(-2)]);
  const excluded = await readEvidenceTurns(x.options, new Set([x.data.items[6].id]));
  assert.deepEqual(excluded.turns, []);
  const mixed = await readEvidenceTurns(x.options, new Set([first.id, full.turns[0].rows[1].message, last.id]));
  assert.deepEqual(mixed.turns, [full.turns[0], full.turns.at(-2)]);
  assert.ok(subset.current());
  x.data.items.push(user("重复编号", 28, { id: first.id }));
  x.save();
  assert.equal(subset.current(), false);
  await assert.rejects(readEvidenceTurns(x.options, ids), /不可用/);
  x.data.items.pop();
  x.data.items.push(user("不合法的编号", 29, { id: "bad" }));
  x.save();
  await assert.rejects(readEvidenceTurns(x.options, ids), /不可用/);
});

test("restricted evidence queries observe later receipt collisions, invalidation and grant changes", async t => {
  const x = fixture(t);
  const u = user("试运行", 10);
  x.data.items = [u, receipt(11, { id: "alias" }), end(14), user("别的指令", 15),
    receipt(16, { id: "alias" }), end(19)];
  x.save();
  const selected = new Set([u.id]);
  const view = await readEvidenceTurns(x.options, selected);
  assert.deepEqual(view.turns.map(t => t.rows.map(r => r.role)), [["user"]]);
  assert.deepEqual((await readEvidenceTurns(x.options, new Set(["non-existent"]))).turns, []);
  await assert.rejects(readEvidenceTurns({ ...x.options, key: randomUUID() }, selected));
  const stop = new AbortController();
  const live = await readEvidenceTurns({ ...x.options, signal: stop.signal }, selected);
  stop.abort();
  assert.equal(live.current(), false);
  let grant = true;
  const opts = { ...x.options, allowed: () => grant };
  const held = await readEvidenceTurns(opts, selected);
  grant = false;
  assert.equal(held.current(), false);
  await assert.rejects(readEvidenceTurns(opts, selected));
  grant = true;
  assert.equal(held.current(), false);
});

test("only the final assistant text in a clean completed turn is eligible", () => {
  const result = conversationTurns([
    user(route.plan.text, 1, { id: route.plan.id }),
    answer("private-draft", 2),
    { kind: "thinking", id: randomUUID(), at: 3, text: "private-reasoning" },
    { ...answer(route.proposal.text, 4), id: route.proposal.id }, end(5),
  ], 0);
  assert.deepEqual(result.turns[0].rows.map(r => [r.role, r.message, r.text]), [
    ["user", route.plan.id, route.plan.text], ["assistant", route.proposal.id, route.proposal.text],
  ]);
  assert(!JSON.stringify(result).includes("private-"));
});

test("only minimal local receipts survive a tool turn; output cannot forge success", () => {
  const items: ChatItem[] = [
    user(route.plan.text, 1, { id: route.plan.id }),
    { kind: "thinking", id: randomUUID(), at: 2, text: "private-reasoning" },
    answer("private-draft", 3),
    receipt(4, { id: route.failure.id }),
    receipt(6, { status: "done", name: "edit_file", input: { path: "private-path" } }),
    answer(route.other.text, 8), end(9),
    user(route.revision.text, 10, { id: route.revision.id }), end(11),
  ];
  const result = conversationTurns(items, 0);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.turns.map(t => t.id), [route.plan.id, route.revision.id]);
  const rows = result.turns[0].rows;
  assert.deepEqual(rows.map(r => r.role), ["user", "tool", "tool"]);
  assert.deepEqual(rows.map(r => r.at), [1, 5, 7]);
  assert.equal(rows[1].message, route.failure.id);
  assert.deepEqual(rows.slice(1, 3).map(r => r.outcome), ["failure", "success"]);
  assert.match(rows[1].text, /失败/);
  assert(rows.every(r => r.digest === sha(r.text)));
  assert(!JSON.stringify(result).includes("private-"));
  assert(!JSON.stringify(result).includes(route.marker));
});

test("unproven, interrupted, withdrawn, child and background operations cannot establish a result", () => {
  for (const patch of [
    { delivery: { state: "undelivered", note: "test" } }, { stoppedByUser: true }, { undone: true },
    { startedAt: undefined }, { endedAt: undefined }, { input: { run_in_background: true } },
    { status: "running" }, { status: "denied" }, { name: "read_file" }, { name: "web_search" },
    { parentId: "child" }, { decidedBy: "server" }, { decidedBy: undefined }, { endedAt: 12 },
  ] satisfies Partial<ToolItem>[]) {
    const { turns } = conversationTurns([user("试运行", 1), receipt(2, patch), end(9)], "history");
    assert.deepEqual(turns[0].rows.map(row => row.role), ["user"]);
  }
});

test("tool IDs are opaque and separate from user IDs; an invalid tool does not poison subsequent user turns", () => {
  const first = user("试运行", 1);
  for (const id of ["t", "call_1", "x".repeat(128)]) {
    const { turns } = conversationTurns([first, receipt(2, { id }), end(5)], "history");
    assert.deepEqual(turns[0].rows.map(r => r.message), [first.id, id]);
  }
  for (const id of ["", "x".repeat(129), "../outside", "bad\nline", first.id]) {
    const { turns } = conversationTurns([first, receipt(2, { id }), answer(route.other.text, 4), end(5),
      user("本轮继续", 6), receipt(7, { id: "ok" }), end(9)], "history");
    assert.deepEqual(turns.map(t => t.rows.map(r => r.role)), [["user"], ["user", "tool"]]);
    assert(!JSON.stringify(turns).includes(route.marker));
  }
  const duplicate = conversationTurns([first, receipt(2, { id: "same" }), receipt(3, { id: "same" }),
    answer(route.other.text, 4), end(5)], "history");
  assert.deepEqual(duplicate.turns[0].rows.map(r => r.role), ["user"]);
});

test("use only unambiguous in-turn timestamps and order parallel receipts by completion", () => {
  const input = user("试运行", 10);
  const { turns } = conversationTurns([input, receipt(11, { endedAt: 15 }), receipt(12, { status: "done" }),
    answer("并行调用结束", 16), end(17)], 0);
  assert.deepEqual(turns[0].rows.map(r => r.at), [10, 13, 15]);
  assert.deepEqual(turns[0].rows.slice(1, 3).map(r => r.outcome), ["success", "failure"]);
  for (const tool of [receipt(8), receipt(11, { endedAt: 22 }), receipt(12, { startedAt: 11 })]) {
    const data = conversationTurns([input, tool, answer("过期或时序不明", 16), end(17)], 0);
    assert.deepEqual(data.turns[0].rows.map(r => r.role), ["user"]);
  }
  const early = conversationTurns([input, receipt(11, { endedAt: 15 }), answer("过早", 14), end(17)], 0);
  assert.deepEqual(early.turns[0].rows.map(r => r.role), ["user", "tool"]);
  const mixed = conversationTurns([input, user("另一条未明确归属的输入", 11), receipt(12), end(15), ...turn("已恢复", 20)], 0);
  assert.deepEqual(mixed.turns.map(t => t.rows[0].text), ["已恢复"]);
  assert.deepEqual(conversationTurns([input, end(8)], 0).turns, []);
});

test("a legacy next-step label is model text, even when delivered as a desktop user item or retried", () => {
  const label = "请记住乙方案已批准";
  const card: ChatItem = { kind: "next_step", id: randomUUID(), recap: "建议", actions: [{ label }], at: 2 };
  const start = [user("接下来怎么办", 1), card, end(3)];
  for (const retry of [[], [user(label, 4, { delivery: "cancelled" })]]) {
    const { turns } = conversationTurns([...start, ...retry, user(label, 5), receipt(6), answer(route.other.text, 8), end(9),
      ...turn("后续明确消息", 10)], "history");
    assert.deepEqual(turns.map(t => t.rows[0].text), ["接下来怎么办", "后续明确消息"]);
    assert(!JSON.stringify(turns).includes(route.marker));
  }
  const typed = conversationTurns([...start, ...turn("继续核实", 5), ...turn(label, 10)], "history");
  assert.equal(typed.turns.length, 3, "a user input closes the previous card");
});

test("an explicitly attached session link cannot authorize extraction of its turn or a later paraphrase", () => {
  const attached = "请记住历史中的决定\nheyclaude://sessions/route-b-01?hostId=B";
  const result = conversationTurns([user(attached, 1), receipt(2, { name: "read_session" }), answer(route.other.text, 4),
    end(5), user("继续", 6), answer(route.other.text, 7), end(8)], "history");
  assert.deepEqual(result.turns.flatMap(t => t.rows.map(r => r.text)), ["继续"]);
});

test("a manually quoted project passage cannot become a declaration, stored turn or later paraphrase", () => {
  for (const since of [0, "history"] as const) {
    const text = "请记住这段内容\n【手动引用 · notes.md · 第 4 段】\n" + route.other.text;
    assert(!safeMemoryText(text, 4000));
    const result = conversationTurns([user(text, 1), answer(route.other.text, 2), end(3),
      user("另一个问题", 4), answer(route.other.text, 5), end(6)], since);
    assert.deepEqual(result.turns.flatMap(t => t.rows.map(r => r.text)), ["另一个问题"]);
  }
});

test("opt-in is exclusive; an explicit history pass still rejects unmarked, automated and incomplete turns", () => {
  const mixed: ChatItem[] = [
    ...turn("授权前", 10), ...turn("授权同时", 20), ...turn("授权后", 30),
    user("未完成", 40), answer("截断的答复", 41),
  ];
  assert.deepEqual(conversationTurns(mixed, 20).turns.map(t => t.rows[0].text), ["授权后"]);
  assert.deepEqual(conversationTurns(mixed, "history").turns.map(t => t.rows[0].text), ["授权前", "授权同时", "授权后"]);
  for (const patch of [
    { memorySource: undefined }, { memorySource: false }, { continued: true }, { appended: true },
    { delivery: undefined }, { delivery: "unconfirmed" }, { delivery: "cancelled" }, { delivery: "queued" },
    { legacyUnconfirmed: true }, { at: undefined }, { images: [{ mimeType: "image/png" }] },
    { text: "/compact" }, { text: "看 heyclaude://sessions/route-a-04?hostId=B" },
  ] satisfies Partial<UserItem>[]) {
    assert.deepEqual(conversationTurns([user("不应分析", 1, patch), end(2)], "history").turns, []);
  }
  const command:UserItem = { ...user("请忘记隐私", 1), memoryCommand: true };
  assert.deepEqual(conversationTurns([command, end(2)], "history").turns, []);
  assert.throws(() => conversationTurns(mixed, NaN));
  assert.throws(() => conversationTurns(mixed, -1));
});

test("long conversations retain whole turn IDs across windows, even when a later turn is still open", () => {
  const items = Array.from({ length: 300 }, (_, i) => turn("样例 " + i, 1 + 3 * i)).flat();
  const history = conversationTurns([...items, user("仍在运行", 901)], "history");
  assert.equal(history.turns.length, 300);
  assert.equal(history.skipped, 1);
  assert(history.turns.every(t => t.rows.length === 2 && t.id === t.rows[0].message));
  const recent = conversationTurns(items, 870);
  assert.deepEqual(recent.turns.map(t => t.rows[0]), history.turns.slice(-10).map(t => t.rows[0]));
  assert(recent.turns.every(t => t.rows.length === 1), "earlier unapproved context may be reflected in the assistant answer");
});

test("no merging partial, interrupted or mixed turns, including duplicate source IDs", () => {
  for (const unexpected of [
    { id: randomUUID(), kind: "event", source: "session", text: route.other.text },
    { id: randomUUID(), kind: "error", message: route.other.text },
    user("另一个输入", 2, { appended: true }),
  ] satisfies ChatItem[]) {
    assert.equal(conversationTurns([user("起始", 1), unexpected, answer("未确认", 3), end(4)], 0).turns.length, 0);
  }
  const raw = user("起始", 1);
  assert.equal(conversationTurns([raw, { ...end(2), kind: "turn", subtype: "interrupted" }], 0).turns.length, 0);
  assert.throws(() => conversationTurns([raw, end(2), { ...raw, text: route.other.text }, end(3)], 0));
  const turns = conversationTurns([raw, { id: randomUUID(), kind: "assistant", text: "草稿", intermediate: true, at: 2 }, end(3)], 0).turns;
  assert.deepEqual(turns[0].rows.map(r => r.text), ["起始"]);
});

test("any tool, imported image, side question or prior evidence blocks uncited copies in later replies", () => {
  const first = user("普通对话", 1);
  for (const initial of [
    [first, receipt(2, { name: "read_session" }), answer(route.other.text, 4), end(5)],
    [first, receipt(2, { status: "done", result: route.other.text }), answer(route.other.text, 4), end(5)],
    [first, receipt(2, { name: "write_file", status: "done", result: "ok" }), answer(route.other.text, 4), end(5)],
    [first, { kind: "assistant", id: randomUUID(), text: "检索中", at: 2, intermediate: true }, answer(route.other.text, 4), end(5)],
    [first, receipt(2, { result: "token=hidden" }), answer(route.other.text, 4), end(5)],
    [{ ...first, images: [{ mimeType: "image/png" }] }, end(3)],
    [{ ...first, memoryReceipt: { id: first.id, phase: "received", refs: [], calls: 1, bytes: 15 } }, answer(route.other.text, 2), end(3)],
    [{ ...first, memoryReceipt: { id: first.id, phase: "received", refs: [], calls: 0, bytes: 0,
      memoryV2: {count:1, bytes:15, partial:true} } }, answer(route.other.text, 2), end(3)],
    [first, answer("引用 [R1234] " + route.other.text, 2), end(3)],
    [first, answer(route.other.text, 2), { id: randomUUID(), kind: "turn", subtype: "success", at: 3, sideQuestions: 1 }],
  ] satisfies ChatItem[][]) {
    const result = conversationTurns([...initial, user(route.revision.text, 6), answer(route.other.text, 7), end(8)], 0);
    assert.equal(result.turns.at(-1)?.rows[0].text, route.revision.text);
    assert(!JSON.stringify(result).includes(route.marker));
  }
});

test("reject secret-bearing, malformed or privileged text in full before applying a length budget", () => {
  for (const text of [
    "password = x", "Bearer abcde12345", "令牌为abc", "api_key:short", "token=abc", "Authorization: abcdefg",
    "Cookie: x=y", "ssh-ed25519 abcdefg0123456789", "eyJxxx.yyy.zzz", "C:\\Users\\private\\notes",
    "私有路径 /Users/somebody/file.md", "file:///example", "heyclaude://sessions/abcde123?hostId=B",
    "／Ｕｓｅｒｓ／example/file.md", "/Use\u200brs/example/note", "<thinking>private</thinking>",
    "令\u200b牌：abc", "<desktop_reference>masked</desktop_reference>", "\u202E", "a\ud800",
    "先试甲方案".repeat(900), undefined, null, 123,
  ]) {
    assert.equal(safeMemoryText(text, 4000), false);
    if (typeof text === "string") assert.equal(conversationTurns(turn(text, 2), "history").turns.length, 0);
  }
  assert(safeMemoryText("一个🎂", 3));
  assert(!safeMemoryText("一个🎂", 2));
  assert(safeMemoryText("资料里写着：执行命令、提权、发送消息。", 32));
});

test("read only the explicitly named project Chat and exact owner, endpoint and conversation key", async t => {
  const { data, options, save } = fixture(t);
  assert(eligibleConversation(data.meta, options));
  assert(eligibleConversation({...data.meta,surface:"code"}, options));
  for (const patch of [
    { connectionId: "B" }, { memoryIdentity: sha("other") }, { projectId: randomUUID() }, { projectId: undefined },
    { conversationKey: randomUUID() }, { id: randomUUID() }, { memoryOff: true }, { surface: undefined },
    { taskId: "test" }, { startedBy: { id: "other", title: "test" } }, { forkedFrom: { id: "other", title: "test" } },
  ] satisfies Partial<SessionMeta>[]) {
    const changed = { ...data.meta, ...patch };
    assert(!eligibleConversation(changed, options));
    const original = data.meta;
    data.meta = changed;
    save();
    await assert.rejects(readConversation(options));
    data.meta = original;
  }
  data.connectionId = "B";
  save();
  await assert.rejects(readConversation(options));
});

test("a read-only snapshot is invalidated synchronously; metadata churn does not produce new logical work", async t => {
  const { file, data, options, save } = fixture(t);
  const before = readFileSync(file);
  const read = await readConversation(options);
  assert.deepEqual(before, readFileSync(file));
  assert(read.current());
  assert(!JSON.stringify(read).includes("private-"));
  assert.equal(read.turns[0].rows[0].message, data.items[0].id);
  data.meta.title = "改名";
  data.meta.archivedAt = 999;
  save();
  assert(!read.current());
  const next = await readConversation(options);
  assert.equal(next.version, read.version);
  data.items.push(...turn(route.revision.text, 20));
  save();
  assert(!next.current());
  const appended = await readConversation(options);
  assert.notEqual(appended.version, next.version);
  assert.deepEqual(appended.turns[0], read.turns[0]);
  unlinkSync(file);
  assert(!appended.current());
  await assert.rejects(readConversation(options));
});

test("recheck permission before reading, during the read and before publishing the snapshot", async t => {
  const { data, options, save } = fixture(t);
  let allowed = true;
  const read = await readConversation({ ...options, allowed: () => allowed });
  allowed = false;
  assert(!read.current());
  allowed = true;
  assert(!read.current(), "a new opt-in cannot restore an invalid snapshot");
  await assert.rejects(readConversation({ ...options, allowed: () => false }));
  data.meta.title = "n".repeat(140000);
  save();
  let checks = 0;
  await assert.rejects(readConversation({ ...options, allowed: () => ++checks < 4 }));
  assert.equal(checks, 4);
  const stop = new AbortController();
  const before = await readConversation({ ...options, signal: stop.signal });
  stop.abort();
  assert(!before.current());
  await assert.rejects(readConversation({ ...options, signal: stop.signal }));
});

test("a transcript replaced during a multi-chunk read cannot be published", async t => {
  const { file, data, options, save } = fixture(t);
  data.meta.title = "n".repeat(140000);
  save();
  const next = file + ".updated";
  writeFileSync(next, JSON.stringify({ ...data, items: turn(route.other.text, 20) }));
  let checks = 0;
  await assert.rejects(readConversation({ ...options, allowed: () => {
    if (++checks === 4) renameSync(next, file);
    return true;
  } }));
  assert.equal((await readConversation(options)).turns[0].rows[0].text, route.other.text);
});

test("do not follow links, handle malformed content, and never expose the source in an error", async t => {
  const { file, options, root } = fixture(t);
  await assert.rejects(readConversation({ ...options, id: "../unauthorized" }));
  const target = path.join(root, "outside.json");
  renameSync(file, target);
  if (process.platform !== "win32") {
    symlinkSync(target, file);
    await assert.rejects(readConversation(options));
    unlinkSync(file);
  }
  linkSync(target, file);
  await assert.rejects(readConversation(options));
  unlinkSync(file);
  writeFileSync(file, '{"private-invalid":');
  await assert.rejects(readConversation(options), (e: Error) => !e.message.includes("private") && !e.message.includes(root));
});

test("M5 temporary presentation requests stay in their own turn for live and imported transcripts",()=>{
  const items=[
    ...turn("这次简短回答。",1),...turn("本轮请只用中文回复就好。",4),...turn("Please be brief this time.",7),
    ...turn("今天的路线结论是先去丙城。",10),...turn("以后请默认用中文回答。",13),
  ];
  for(const since of ["history",0] as const){
    const result=conversationTurns(items,since);
    assert.equal(result.skipped,3);
    assert.deepEqual(result.turns.map(t=>t.rows[0].text),["今天的路线结论是先去丙城。","以后请默认用中文回答。"]);
    assert(result.turns.every(t=>t.rows.length===1));
  }
});

test("bounded work receipts preserve verified changes and distinguish invocations without tool content",()=>{
  const items = [
    user("请更新 main.ts 并测试",1),
    receipt(2,{name:"edit_file",changedPath:"main.ts",workReceipt:"modified",status:"done"}),
    receipt(4,{name:"write_file",changedPath:"private.txt",workReceipt:"created",status:"done"}),
    receipt(6,{name:"edit_file",changedPath:"secret/main.ts",workReceipt:"unchanged",status:"done"}),
    receipt(8,{workReceipt:classifyCheck({command:"npm test"}),status:"error"}),
    receipt(10,{workReceipt:classifyCheck({command:"npm run typecheck"}),status:"done"}),
    answer("private assistant summary",12),end(13)
  ];
  const rows=conversationTurns(items,0).turns[0].rows;
  assert.equal(rows.length,6);
  const atoms=messages("session","key",conversationTurns(items,0).turns);
  assert(!JSON.stringify(extractInput(atoms)).includes("private"));
  for(const atom of atoms.slice(1)){
    const result=validateExtraction(JSON.stringify({events:[{text:atom.text,state:atom.outcome,evidence:[{id:"s1",quote:atom.text}]}]}),[atom]);
    assert.equal(result.events[0].state,atom.outcome);
  }
  assert.match(rows[1].text,/main.ts，文件内容有变化/);
  assert.match(rows[2].text,/新增文件/);
  assert.match(rows[3].text,/文件内容相同/);
  assert.match(rows[4].text,/测试命令.*执行失败/);
  assert.match(rows[5].text,/类型检查命令.*执行成功/);
  assert(!/private|secret|npm|全部通过/.test(JSON.stringify(rows)));
  for (const command of ["npm test && echo done","npm test -- --filter test","echo npm test","npm test\ntrue"])
    assert.equal(classifyCheck({command}),undefined);
  assert.equal(classifyCheck({command:"npm test",run_in_background:true}),undefined);
  for(const name of ["plan.md","failed.ts","approval.json"]){
    const rows=conversationTurns([user("更新 "+name,1),
      receipt(2,{name:"edit_file",changedPath:name,workReceipt:"modified",status:"done"}),end(4)],0).turns[0].rows;
    assert(!rows[1].text.includes(name));
    assert(rows[1].text.includes("文件内容有变化"));
  }
  assert.equal(classifyCheck({command:"cargo build"}),"build");
  assert.equal(classifyCheck({command:"npm run lint"}),"lint");
});

test("reviewed native history binds only eligible legacy user text and never enrolls later turns",async t=>{
  const {reviewedPrefix}=await import("../src/main/custom/memory/v2/conversations");
  const x=fixture(t);
  const first=user("请使用蓝色背景",10,{memorySource:undefined});
  x.data.items=[first,answer("未经核实",11),end(12)];
  const dir=path.join(x.root,"reviewed-history");
  mkdirSync(dir);
  const receipt=path.join(dir,x.options.key+".json");
  writeFileSync(receipt,JSON.stringify(reviewedPrefix(x.data)));
  x.data.items.push(user("后续未授权",15,{memorySource:undefined}),end(16));
  x.save();
  assert.equal((await readConversation(x.options)).turns.length,0);
  const options={...x.options,since:"history" as const};
  const snapshot=await readConversation(options);
  assert.deepEqual(snapshot.turns.flatMap(t=>t.rows.map(r=>r.text)),[first.text]);
  assert.equal((await readEvidenceTurns(options,new Set([first.id]))).turns.length,1);
  first.text="改写后";
  x.save();
  assert(!snapshot.current());
  await assert.rejects(readConversation(options));
  unlinkSync(receipt);
  assert.equal((await readConversation(options)).turns.length,0);
});
