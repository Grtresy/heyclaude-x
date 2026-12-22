import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { LocalEvidence, EvidenceReceipt } from "../src/shared/projects";
import type { Original } from "../src/shared/memory-v2";
import type { MainEvent } from "../src/shared/types";
import type { LibraryPage } from "../src/renderer/src/custom/Projects";
import { FakeElement, FakeEvent, installFakeDom } from "./fixtures/fake-dom";

// Exercise the actual Markdown renderer and IPC call sites with synthetic replies only.
Object.assign(FakeElement.prototype, {
  showModal(this:FakeElement) { this.setAttribute("open", ""); },
  close(this:FakeElement) { this.removeAttribute("open"); },
});
const api: Record<string, unknown> = {};
const { document } = installFakeDom(api);
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Markdown } = await import("react-markdown");
const { AnswerEvidence, rowsFor } = await import("../src/renderer/src/custom/Evidence");
const { ReferenceDisplay } = await import("../src/renderer/src/custom/reference-tags");
const topic = { id:"topic-1", kind:"topic", version:3 } as const;
const row: LocalEvidence = { ref:"R77", kind:"memory", memoryV2:topic, digest:"x", observedAt:1 };
const receipt: EvidenceReceipt = { id:"m", phase:"received", calls:0, bytes:0, refs:[row],
  memoryV2:{count:1, partial:true, bytes:123} };
const citation = { id:"source", version:"file-3", part:15 };
const message: Original = { role:"user", text:"用户原文 <a> [R77]", at:1744502000000, session:"history-1", message:"m1", locator:"消息 m1" };
const file: Original = { role:"file", text:"文件中的段落", at:1744502000000, locator:"第 15 段", citation };

function Source({text}:{text:string}) {
  const ctx = React.useContext(ReferenceDisplay)!;
  return React.createElement(Markdown, { rehypePlugins:[ctx.plugin], components:ctx.components, children:text });
}

async function mount(t:TestContext, initial=receipt, answer="依据 [R77]") {
  const opened: LibraryPage[] = [], sessions: string[] = [], calls: unknown[][] = [];
  const listeners = new Set<(e:MainEvent) => void>();
  const mock = { read:async ():Promise<Original[]> => [message, file] };
  api.memoryV2Original = (...args:unknown[]) => { calls.push(args); return mock.read(); };
  api.openReference = async (link:string) => { sessions.push(link); };
  api.onEvent = (fn:(e:MainEvent)=>void) => { listeners.add(fn); return () => listeners.delete(fn); };
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const open = (page:LibraryPage) => { opened.push(page); };
  const render = (project="p", owner="A", current=initial) => React.act(async () => {
    root.render(React.createElement(AnswerEvidence, { receipt:current, owner, project, answer, open,
      children:React.createElement(Source,{text:answer}) }));
  });
  const get = (testId:string) => container.querySelector('[data-testid="' + testId + '"]');
  const click = (testId:string) => React.act(async () => {
    const element = get(testId);
    assert.ok(element, testId);
    element.dispatchEvent(new FakeEvent("click"));
  });
  const event = (e:MainEvent) => React.act(async () => { for (const fn of listeners) fn(e); });
  t.after(async () => {
    await React.act(() => root.unmount());
    assert.equal(listeners.size, 0);
    document.hidden = false;
  });
  await render();
  return { render, get, click, event, container, opened, sessions, calls, mock };
}

test("只允许已交付的单义项目引用，文档必须绑定版本，不能转为 V1 决定", async () => {
  assert.equal(rowsFor(receipt).valid.size, 0);
  for (const invalid of [{...row, memoryV2:undefined}, {...row, citation}, {...row, record:"d"}, {...row, catalogue:true},
    {...row, memoryV2:{...topic, id:"/tmp/file"}}, {...row, memoryV2:{...topic, version:0}},
    ...(["topic","overview","experience"] as const).map(kind => ({...row, memoryV2:{kind,id:"page"}}))])
    assert.equal(rowsFor({...receipt, refs:[invalid]}, "p").valid.size, 0);
  assert.equal(rowsFor({...receipt, refs:[row, {...row, kind:"file", memoryV2:undefined, citation}]}, "p").valid.size, 0);
  const parsed = rowsFor({...receipt,refs:[row,{...row,ref:"R78"},{...row,ref:"R79",memoryV2:{...topic,version:4}}]}, "p");
  assert.equal(parsed.valid.size, 2);
  assert.equal(parsed.alias.get("R78"), "R77");
  assert.equal(parsed.alias.get("R79"), "R79");
  for (const kind of ["source","event","recent","declaration"] as const) {
    assert.equal(rowsFor({...receipt,refs:[{...row,memoryV2:{kind,id:"ref"}}]}, "p").valid.size, 1);
  }
  assert.equal(rowsFor({...receipt,refs:[{...row,kind:"file",citation}]}, "p").valid.size,0);
});

test("回答显示长期记忆覆盖情况，按需核对原文并转到对应记忆纠正", async t => {
  const { get, click, container, calls, opened } = await mount(t);
  assert.equal(get("adopt-answer")?.textContent,"记下来");
  assert.match(get("show-evidence")!.textContent,/参考了 1 条记忆/);
  assert.match(container.textContent, /有些记忆没有完整带上/);
  assert.match(get("citation")!.getAttribute("title")!, /项目专题/);
  await click("show-evidence");
  assert.match(container.textContent, /整理好的记忆 1 条/);
  assert.deepEqual(calls, []);
  await click("citation");
  assert.deepEqual(calls, [["A","p","topic-1",3]]);
  assert.equal(container.querySelectorAll("pre").length, 2);
  assert(!container.querySelector("a"));
  assert.match(get("memory-originals")!.textContent,/项目专题 · 第 3 版/);
  assert.match(get("memory-original")!.textContent, /用户原话.*2025.*消息 m1.*用户原文 <a> \[R77\]/);
  assert.match(get("memory-originals")!.textContent, /项目原文.*第 15 段.*文件中的段落.*原文已不可查看/);
  await click("memory-correct");
  assert(!get("memory-originals"));
  await click("correct-answer");
  assert.deepEqual(opened, Array(2).fill({project:"p",tab:"longterm",memoryId:"topic-1",memoryVersion:3}));
});

test("旧索引不再跳转，会话回跳前重新授权，拒绝用其他版本替换旧依据", async t => {
  const { click, get, opened, sessions, calls, mock } = await mount(t);
  await click("citation");
  assert(!get("memory-open-file"));
  assert.deepEqual(opened,[]);
  await click("memory-open-session");
  assert.deepEqual(sessions, ["heyclaude://sessions/history-1?hostId=A"]);
  await click("citation");
  mock.read = async () => [{...message,message:"m2",text:"新版本"}];
  await click("memory-open-session");
  assert.equal(sessions.length, 1);
  assert.match(get("memory-originals")!.textContent, /无法核对/);
  assert.doesNotMatch(get("memory-originals")!.textContent, /文件中的段落|新版本/);
  assert.deepEqual(calls, Array(4).fill(["A","p","topic-1",3]));
});

test("变更、撤回及连接轮换及时清空来源，迟到的查询和原始错误均不能回显", async t => {
  const { click, get, event, calls, mock, container } = await mount(t);
  await click("citation");
  await event({type:"project_changed",projectId:"other"});
  assert.equal(calls.length, 1);
  let resolve!: (values:Original[]) => void;
  mock.read = () => new Promise(done => { resolve = done; });
  await event({type:"project_changed",projectId:"p"});
  assert(!get("memory-original"));
  mock.read = async () => { throw Error("私有路径"); };
  await event({type:"project_changed",projectId:""});
  await React.act(() => resolve([message]));
  assert.match(container.textContent, /无法核对/);
  assert.doesNotMatch(container.textContent, /私有路径|用户原文/);
  await event({type:"settings",settings:{selectedConnectionId:"B"}} as MainEvent);
  assert(!get("memory-originals"));
});

test("相同回执经 IPC 复制后保留打开的依据，来源变化后立即清空且不自动重开", async t => {
  const { click, render, get } = await mount(t);
  await click("citation");
  await render("p","A",structuredClone(receipt));
  assert.ok(get("memory-original"));
  await render("p","A",{...receipt,refs:[{...row,digest:"changed"}]});
  assert(!get("memory-originals"));
  await render();
  assert(!get("memory-originals"));
});

test("切换项目、连接和回执后，不允许重新展示残留原文", async t => {
  const { click, render, get } = await mount(t);
  for (const [project,owner,current] of [["q","A",receipt], ["p","B",receipt], ["p","A",{...receipt,id:"m2"}]] as const) {
    await click("citation");
    assert.ok(get("memory-original"));
    await render(project,owner,current);
    assert(!get("memory-originals"));
    await render();
    assert(!get("memory-originals"));
  }
});

test("切入后台撤下原文并取消回跳，恢复前台时重新校验", async t => {
  const { click, get, sessions, mock } = await mount(t);
  const hidden = (value:boolean) => React.act(async () => {
    document.hidden = value;
    document.dispatchEvent(new FakeEvent("visibilitychange"));
  });
  await click("citation");
  let resolve!: (values:Original[]) => void;
  mock.read = () => new Promise(done => { resolve = done; });
  await click("memory-open-session");
  await hidden(true);
  await React.act(async () => resolve([message]));
  assert(!get("memory-original"));
  assert.deepEqual(sessions, []);
  mock.read = async () => [];
  await hidden(false);
  assert.match(get("memory-originals")!.textContent, /无法核对/);
});

test("原文授权到期时主动清除，不能用新授权下的相同段落继续旧跳转", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1_000_000});
  const { mock, click, get, sessions } = await mount(t);
  const expires = Date.now()+100;
  mock.read = async () => [{...message,expires}];
  await click("citation");
  assert.ok(get("memory-original"));
  await React.act(async () => t.mock.timers.tick(100));
  assert(!get("memory-original"));
  assert.match(get("memory-originals")!.textContent,/无法核对/);
  mock.read = async () => [{...message,expires:Date.now()+100}];
  await React.act(async () => { get("memory-originals")!.querySelector(".link")!.dispatchEvent(new FakeEvent("click")); });
  mock.read = async () => [{...message,expires:Date.now()+200}];
  await click("memory-open-session");
  assert.deepEqual(sessions,[]);
  assert(!get("memory-original"));
});

test("混合引用标记失效文件，不把记忆总结确认为 V1 决定", async t => {
  const v1: LocalEvidence = {kind:"file",ref:"R11",citation,digest:"file",observedAt:1};
  const { click, get, opened, calls } = await mount(t,{...receipt,refs:[v1,row]},"依据 [R11] [R77]");
  assert.equal(get("adopt-answer")?.textContent,"记下来");
  assert.equal(get("citation-gone")?.localName,"span");
  await click("adopt-answer");
  assert.deepEqual(opened,[{project:"p",assist:"依据"}]);
  assert.deepEqual(calls, []);
  await click("citation");
  assert.deepEqual(calls,[["A","p","topic-1",3]]);
});

test("原文引用进入管理页时保留来源类型，避免将同一 ID 误读成项目文档", async t => {
  const id = "a".repeat(64);
  const {click,opened} = await mount(t,{...receipt,refs:[{...row,memoryV2:{id,kind:"source"}}]});
  await click("correct-answer");
  await click("citation");
  await click("memory-correct");
  assert.deepEqual(opened,Array(2).fill({project:"p",tab:"longterm",memoryId:id,memoryVersion:undefined,memorySource:true}));
});
