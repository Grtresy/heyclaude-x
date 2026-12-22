import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { FakeElement, FakeEvent, installFakeDom } from "./fixtures/fake-dom";
import type { HistoryPreview, MemoryAction, MemoryLine, MemoryView, Original } from "../src/shared/memory-v2";
import type { MainEvent } from "../src/shared/types";

Object.assign(FakeElement.prototype, {
  showModal(this:FakeElement) { this.setAttribute("open", ""); },
  show(this:FakeElement) { this.setAttribute("open", ""); },
  close(this:FakeElement) { this.removeAttribute("open"); },
});
const api: Record<string,unknown> = {};
const {document} = installFakeDom(api);
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { OPUS } = await import("../src/renderer/src/custom/MemorySettings");
const { ProjectMemory } = await import("../src/renderer/src/custom/ProjectMemory");
const { useLongTermMemory } = await import("../src/renderer/src/custom/LongTermMemory");
const { ProjectLibrary } = await import("../src/renderer/src/custom/Projects");

const topic:MemoryLine = {id:"topic",kind:"topic",title:"里程碑",text:"仅第一个样例通过 <script>demo</script>",state:"success",at:10,version:3};
const row:MemoryLine = {id:"event",kind:"event",title:"工作事件",text:"仍需批准",state:"unverified",at:14,version:0,review:true};
const view:MemoryView = {
  active:true, authorized:true, revision:7, destination:"测试出口", level:"full", master:true,
  preferencesEnabled:true, overviewEnabled:true,
  policy:{read:true, contribute:true, background:true, share:true, dailyCalls:12, model:"test/isolated:2", paused:false},
  rows:[topic,row], versions:[{id:topic.id,title:"旧里程碑",version:2,at:5,text:"准备第一轮样例"}],
  preferences:[{id:"global",text:"偏好简短中文回答",at:1}],
  batches:[{id:"batch",created:1,total:8,processed:5}],
  status:{lastSuccess:1744400000000,pending:5,failed:1,running:0,calls:4,retries:1,input:2500,output:450,costUSD:0.02,
    pendingSources:14,pendingEvents:9,missingCosts:2,lastDurationMs:2500,lastWaitMs:150,corrections:3},
};
const preview:HistoryPreview = {
  ticket:"private-ticket", unclassified:1, skipped:2, estimatedCalls:6, estimatedInputTokens:1234,
  sessions:[{id:"s1",title:"旧对话一",at:3,turns:5,messages:10,newMessages:3},
    {id:"s2",title:"旧对话二",at:4,turns:3,messages:6,newMessages:6}],
};

function deferred<T>() {
  let resolve!:(r:T)=>void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise,resolve};
}

// Unlike HTMLTextAreaElement, FakeElement does not initialize .value from .defaultValue.
const fieldText = (el:FakeElement) => el.value ?? el.defaultValue ?? el.textContent;

async function mount(t:TestContext, initial=view, link?:{id:string; version?:number; memorySource?:true}) {
  const requests:unknown[][] = [], originals:unknown[][] = [], previews:unknown[][] = [], pages:unknown[] = [];
  const changes:{owner:string; project:string; revision:number; action:MemoryAction}[] = [];
  const listeners = new Set<(e:MainEvent)=>void>();
  const mock = {
    data:initial,
    async get():Promise<MemoryView> { return this.data; },
    async change(action:MemoryAction):Promise<MemoryView> {
      let policy = this.data.policy;
      if (action.op === "settings") policy = action.value;
      if (action.op === "pause" || action.op === "resume") policy = {...policy, paused:action.op === "pause"};
      if (action.op === "stop") policy = {...policy, paused:false, background:false};
      this.data = {...this.data, policy, revision:this.data.revision + 1, active:true};
      return this.data;
    },
    async preview():Promise<HistoryPreview> { return preview; },
  };
  api.memoryV2 = async (...args:unknown[]) => { requests.push(args); return mock.get(); };
  api.memoryV2Change = async (owner:string,project:string,revision:number,action:MemoryAction) => {
    changes.push({owner,project,revision,action});
    return mock.change(action);
  };
  api.memoryV2Preview = async (...args:unknown[]) => { previews.push(args); return mock.preview(); };
  api.memoryV2Original = async (...args:unknown[]):Promise<Original[]> => {
    originals.push(args);
    return [{role:"user",text:"核对过的消息",at:1,locator:"消息 m1",session:"history-1",message:"m1"}];
  };
  api.openReference = async (url:string) => { pages.push(url); };
  api.onEvent = (fn:(e:MainEvent)=>void) => { listeners.add(fn); return () => listeners.delete(fn); };
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const enabled:unknown[][] = [];
  api.enableProjectMemory = async (...args:unknown[]) => {
    enabled.push(args);
    return mock.data = {...view,revision:mock.data.revision+1};
  };
  const settings = {enabled:true,preferences:{},history:false,extract:false,background:false,revision:1,projectPreferences:true};
  api.memorySettings = async () => settings;
  api.memoryHistory = async () => ({entries:[],enabled:false});
  api.projectDecisions = async () => ({records:[],revision:1});
  function Panel({owner,project}:{owner:string;project:string}) {
    const mem=useLongTermMemory(owner,project,link?.id);
    const [mode,setMode]=React.useState<"list"|"settings">("list");
    const [segment,setSegment]=React.useState<React.ComponentProps<typeof ProjectMemory>["segment"]>("records");
    return React.createElement(ProjectMemory,{
      p:{id:project,name:"项目",root:"/test",enabled:true,formats:["md"],access:mem.view?.level??"full",excluded:[]},
      owner:{id:owner,name:"测试连接"} as React.ComponentProps<typeof ProjectMemory>["owner"],
      mem,settings:{...settings,enabled:mem.view?.master!==false},reloadSettings:mem.reload,
      mode,setMode,segment,setSegment,candidates:0,tick:0,busy:mem.busy,act:async fn=>{await fn();},edit:()=>{},
      focus:{memoryId:link?.id,memoryVersion:link?.version,memorySource:link?.memorySource},
      assist:()=>pages.push("assist"),onSessionOpen:()=>pages.push("close"),notice:"",note:()=>{},
    });
  }
  const render = (project="P",owner="A") => React.act(async () => root.render(
    React.createElement(Panel,{key:JSON.stringify([project,owner]),owner,project})));
  const all = (id:string) => container.querySelectorAll('[data-testid="' + id + '"]');
  const get = (id:string) => all(id)[0];
  const click = (id:string, index=0) => React.act(async () => {
    const el = all(id)[index]; assert.ok(el,id); assert(!el.hasAttribute("disabled"),id + " disabled");
    el.dispatchEvent(new FakeEvent("click"));
  });
  const input = (id:string, value:string|boolean, index=0) => React.act(async () => {
    const el = all(id)[index]; assert.ok(el,id); assert(!el.hasAttribute("disabled"),id + " disabled");
    el.type ||= el.getAttribute("type") ?? "text";
    if (typeof value === "string") el.value = value;
    else el.checked = value;
    el.dispatchEvent(new FakeEvent(typeof value === "boolean" ? "click" : el.localName === "select" ? "change" : "input"));
  });
  const event = (e:MainEvent) => React.act(async () => { for (const fn of [...listeners]) fn(e); });
  const last = () => changes.at(-1)?.action;
  t.after(async () => {
    await React.act(() => root.unmount());
    assert.equal(listeners.size,0);
    document.hidden = false;
  });
  await render();
  return {enabled,refresh:()=>event({type:"project_changed",projectId:""}),mock,root,container,render,get,all,click,input,event,requests,changes,last,originals,previews,pages};
}

test("未授权、关闭总开关和未绑定都隐藏旧记录，仅用户确认后提交新授权", async t => {
  const {mock,refresh,requests,click,get,changes,input,enabled} = await mount(t,{...view, authorized:false});
  assert(get("memory-setup"));
  assert(!get("lt-row"));
  mock.data = {...view,master:false};
  await refresh();
  assert(!get("lt-row"));
  assert(get("enable-memory").hasAttribute("disabled"));
  mock.data = {...view,active:false};
  await refresh();
  assert(!get("lt-row"));
  assert.equal(requests.length,3);
  assert.deepEqual(changes,[]);
  assert.deepEqual(enabled,[]);
  await click("enable-memory");
  assert.deepEqual(enabled,[["A","P",{level:"full",persistent:false,policy:{...view.policy,share:false}}]]);
  assert(get("lt-row"));
  await click("memory-settings-open");
  await input("lt-read",false);
  await input("lt-contribute",false);
  assert(!get("lt-background").checked);
  assert(get("lt-background").hasAttribute("disabled"));
  await input("lt-share",false);
  await input("lt-contribute",true);
  await input("lt-background",true);
  await input("lt-quota","1001");
  assert(get("lt-save").hasAttribute("disabled"));
  await input("lt-quota","7");
  // A malformed value must not be saved even if it gets past the select.
  await input("lt-model","bad name");
  assert(get("lt-save").hasAttribute("disabled"));
  await input("lt-model",OPUS);
  await click("lt-save");
  assert.deepEqual(changes,[{owner:"A",project:"P",revision:8,action:{op:"settings",value:{
    ...view.policy,read:false,share:false,dailyCalls:7,model:OPUS,
  }}}]);
});

test("状态显示真实计量口径，按最新版本运行、暂停、恢复和停止",async t => {
  const {refresh,get,click,changes,mock} = await mount(t);
  assert.match(get("lt-status").textContent,/今日 4 \/ 12/);
  await click("lt-run");
  await click("lt-pause");
  assert(get("lt-run").hasAttribute("disabled"));
  assert.match(get("lt-pause").textContent,/继续/);
  await click("lt-pause");
  await click("memory-settings-open");
  assert.match(get("lt-usage").textContent,/待提取 14 条来源 · 待整理 9 条事件/);
  assert.match(get("lt-usage").textContent,/2500.*450.*重试 1 次.*0.02 美元.*150 毫秒.*2.5 秒.*3 次/);
  assert.match(get("lt-usage").textContent,/SDK 估算.*2 次暂无费用数据/);
  assert.match(get("lt-cache").textContent,/暂无缓存明细/);
  await click("lt-stop");
  assert.deepEqual(changes.map(c=>[c.revision,c.action.op]),[[7,"run"],[8,"pause"],[9,"resume"],[10,"stop"]]);
  assert(!get("lt-stop"));
  mock.data = {...view,status:{...view.status,costUSD:undefined,reason:"quota",cache:{
    total:{calls:4,reports:2,input:1000,read:720,write:100},
    extract:{calls:2,reports:1,input:900,read:720,write:100},
    consolidate:{calls:2,reports:1,input:100,read:0,write:0}
  }}};
  await refresh();
  assert.match(get("lt-usage").textContent,/未报告费用/);
  assert.match(get("lt-cache").textContent,/合计72.0%.*普通输入 180.*缓存读 720 \/ 写 100.*2\/4 次.*记忆提取80.0%.*跨会话整理0.0%/);
  await React.act(async()=>get("memory-settings").querySelector(".ms-back")!.dispatchEvent(new FakeEvent("click")));
  assert(get("lt-run").hasAttribute("disabled"));
});

test("纯文本展示事件、动态专题和冲突，可复核、登记、更正及遗忘",async t => {
  const {input,click,last,get,container,originals,pages} = await mount(t,{...view,rows:[
    topic,{...row,conflict:true},{...topic,id:"summary",kind:"overview"},{...topic,id:"lesson",kind:"experience"},
  ]});
  assert.equal(container.querySelector("script"),null);

  assert.match(container.textContent,/概览.*经验/);
  await click("memory-review");
  assert.match(container.textContent,/有冲突/);
  assert.match(get("lt-row").textContent,/工作事件/);
  await click("lt-original");
  assert.deepEqual(originals,[["A","P","event",undefined]]);
  await React.act(async()=>{get("memory-originals").querySelector("button")!.dispatchEvent(new FakeEvent("click"));});
  await click("lt-accept");
  assert.deepEqual(last(),{op:"accept",id:"event"});
  await click("memory-add");
  assert.deepEqual(last(),{op:"accept",id:"event"},"打开记一条不能直接写入");
  assert.deepEqual(pages,["assist"]);
  await click("memory-records");
  await input("lt-filter","topic");
  await click("lt-correct");
  assert.equal(fieldText(get("lt-statement")),"");
  await input("lt-statement","仅通过一个");
  await click("lt-save-statement");
  assert.deepEqual(last(),{op:"correct",id:"topic",text:"仅通过一个"});
  await input("lt-filter","topic");
  await click("lt-forget");
  assert.deepEqual(last(),{op:"forget",id:"topic"});
});

test("资料时间与整理时间分开标明，时间线区分未整理、已处理和待审",async t=>{
  const day=86_400_000;
  const {all,click}=await mount(t,{...view,rows:[
    {...topic,basisTime:{kind:"recorded",first:day,last:day*3}},
    {...row,id:"one",review:false,organization:"pending",basisTime:{kind:"observed",first:day,last:day}},
    {...row,id:"two",review:false,organization:"timeline"},row,
  ]});
  const rows=all("lt-row").map(r=>r.textContent);
  assert(rows.some(text=>/整理于.*依据记录.*至/.test(text)));
  assert(rows.some(text=>/待整理.*文件观察/.test(text)));
  assert(rows.some(text=>/仅时间线/.test(text)));
  assert(!rows.some(text=>/待复核/.test(text)));
  await click("memory-review");
  assert.equal(all("lt-row").filter(el=>/待复核/.test(el.textContent)).length,1);
  assert(rows.every(text=>!/项目截止|事实发生/.test(text)));
});

test("有修订待复核的在用版本继续显示原文和版本号，不能直接通过",async t=>{
  const {get,container,input}=await mount(t,{...view,rows:[{...topic,pendingRevision:true}]});
  assert.match(container.textContent,/有修订待复核.*第 3 版.*第一个样例通过/);
  assert(!get("lt-accept"));
  await input("lt-filter","versions");
  assert.match(container.textContent,/待复核修订将失效/);
  assert(!get("lt-restore").hasAttribute("disabled"));
});

test("失效修订保留可见的依据但不再提供通过按钮",async t=>{
  const {get,container,click}=await mount(t,{...view,rows:[{...topic,review:true,staleRevision:true}]});
  await click("memory-review");
  assert.match(container.textContent,/原版本已变，修订失效/);
  assert(get("lt-original")&&!get("lt-accept"));
});

test("当前页核对关联记录时只读取所选事件原文，保留提议状态与依据时间",async t=>{
  const {get,input,click,originals,changes}=await mount(t,{...view,rows:[
    {...topic,pendingRevision:true,revisionEvents:["event"]},
    {...row,review:false,state:"proposal",text:"考虑先试第二个样例。",basisTime:{kind:"recorded",first:10,last:10}},
  ]});
  await input("lt-filter","topic");
  assert.match(get("lt-row").textContent,/有修订待复核.*关联记录.*提议.*依据记录.*先试第二个/);
  assert(!get("lt-accept"));
  assert.deepEqual(originals,[]);
  await click("lt-revision-original");
  assert.deepEqual(originals,[["A","P","event",undefined]]);
  assert.match(get("memory-originals").textContent,/用户原话.*核对过的消息/);
  assert.deepEqual(changes,[]);
});

test("关联入口不能带出子目录外的声明、缺失、待审或已被替代的事件",async t=>{
  const {get,input}=await mount(t,{...view,folder:"资料",rows:[
    {...topic,pendingRevision:true,revisionEvents:["hidden","missing","event","retired"]},
    {...row,kind:"declaration",id:"hidden",review:false,text:"不可查看的声明"},
    row,{...row,id:"retired",review:false,replaced:true},
  ]});
  await input("lt-filter","topic");
  assert.doesNotMatch(get("lt-row").textContent,/关联记录|不可查看|仍需批准/);
  assert(!get("lt-revision-original"));
});

test("多条关联记录分别核对，文件观察时间不标成记录或生效时间",async t=>{
  const {get,all,input,click,originals}=await mount(t,{...view,rows:[
    {...topic,pendingRevision:true,revisionEvents:["file","statement"]},
    {...row,id:"statement",kind:"declaration",title:"用户声明",state:"requirement",review:false},
    {...row,id:"file",review:false,state:"observation",basisTime:{kind:"observed",first:20,last:20}},
  ]});
  await input("lt-filter","topic");
  assert.match(get("lt-row").textContent,/2 条关联记录.*观察.*文件观察.*用户要求/);
  assert.doesNotMatch(get("lt-row").textContent,/生效|依据记录/);
  assert.equal(all("lt-revision-original").length,2);
  await click("lt-revision-original",1);
  assert.deepEqual(originals,[["A","P","statement",undefined]]);
});

test("引用只自动打开指定版本，旧版本能对照、重查来源及恢复",async t => {
  const {refresh,input,click,get,originals,last,pages} = await mount(t,view,{id:"topic",version:2});
  assert.deepEqual(originals,[["A","P","topic",2]]);
  assert.match(get("memory-originals").textContent,/第 2 版/);
  await click("memory-open-session");
  assert.deepEqual(pages,["heyclaude://sessions/history-1?hostId=A","close"]);
  await refresh();
  assert.equal(originals.length,2,"刷新不应再次自动弹窗");
  await input("lt-filter","versions");
  assert.match(get("lt-version").textContent,/准备第一轮样例.*当前第 3 版.*第一个样例通过/);
  await click("lt-version-source");
  assert.deepEqual(originals.at(-1),["A","P","topic",2]);
  await React.act(async()=>{get("memory-originals").querySelector("button")!.dispatchEvent(new FakeEvent("click"));});
  await click("lt-restore");
  assert.deepEqual(last(),{op:"restore",id:"topic",version:2});
});

test("指定版本已失效时不拿新版代替，没有唯一目标时仍显示全部可见记录",async t => {
  const {originals,all,container,click} = await mount(t,view,{id:"topic",version:1});
  assert.deepEqual(originals,[]);
  assert.equal(all("lt-row").length,1);
  assert.match(all("lt-row")[0].textContent,/里程碑/);
  assert.match(container.textContent,/无法唯一定位/);
  await click("memory-review");
  assert.equal(all("lt-row").length,1);
  assert.match(all("lt-row")[0].textContent,/工作事件/);
});

test("明确的原文引用在近期记录归档后仍重新核对，连接与出口不重复显示",async t => {
  const id = "a".repeat(64);
  const {originals,container,get,click} = await mount(t,{...view,destination:"测试连接 · 测试出口"},{id,memorySource:true});
  assert.deepEqual(originals,[["A","P",id,undefined]]);
  assert.match(get("memory-originals").textContent,/记忆来源.*核对过的消息/);
  await click("memory-settings-open");
  assert.equal(container.querySelector(".ms-head")!.textContent.match(/测试连接/g)?.length,1);
  assert.doesNotMatch(container.textContent,/测试连接 · 测试连接/);
});

test("原文标记无法将文档 ID 解释为不带版本的来源",async t => {
  const {originals} = await mount(t,view,{id:"topic",memorySource:true});
  assert.deepEqual(originals,[]);
});

test("个人偏好只发送人工独立表述，编辑后必须重新确认，移除按对应 ID 操作",async t => {
  const candidate:MemoryLine = {...topic,id:"candidate",kind:"preference",review:true,text:"包含敏感项目内容的候选"};
  const {input,click,last,get,container} = await mount(t,{...view,rows:[candidate]});
  await click("memory-review");
  assert(!get("lt-accept"));
  assert.equal(fieldText(get("lt-preference-text")),"");
  await input("lt-preference-text","偏好中文");
  await input("lt-consent",true);
  await input("lt-preference-text","偏好中文分点回复");
  assert(get("lt-promote").hasAttribute("disabled"));
  await input("lt-consent",true);
  await click("lt-promote");
  assert.deepEqual(last(),{op:"promote",id:"candidate",text:"偏好中文分点回复"});
  await click("memory-settings-open");
  assert.doesNotMatch(container.textContent,/包含敏感项目/);
  assert.equal(fieldText(get("lt-preference-text")),"");
  await input("lt-preference-text","通常简要回答");
  await input("lt-consent",true);
  await click("lt-promote");
  assert.deepEqual(last(),{op:"promote",text:"通常简要回答"});
  await click("lt-remove-preference");
  assert.deepEqual(last(),{op:"removePreference",id:"global"});
});

test("历史预览不会自动启动或全选，仅登记选中的新消息，后台关闭时允许本机排队与撤回",async t => {
  const {click,input,container,get,previews,last} = await mount(t,{...view,policy:{...view.policy,background:false}});
  await click("memory-settings-open");
  await click("lt-history");
  assert.match(container.textContent,/只在本机排队/);
  assert.deepEqual(previews,[]);
  await click("lt-preview");
  assert.deepEqual(previews,[["A","P"]]);
  assert.match(get("lt-history-preview").textContent,/无法确认来源 1 个.*已跳过 2 个.*预计调用模型 6 次.*1234/);
  assert.doesNotMatch(container.textContent,/private-ticket/);
  assert(get("lt-import").hasAttribute("disabled"));
  await input("lt-history-session",true,1);
  assert.match(container.textContent,/已选 1 个对话，新增 6 条/);
  await click("lt-import");
  assert.deepEqual(last(),{op:"import",ticket:"private-ticket",sessions:["s2"]});
  assert(!get("lt-history-preview"));
  await click("lt-history");
  assert.match(get("lt-batch").textContent,/已处理 5 \/ 8/);
  await click("lt-undo-batch");
  assert.deepEqual(last(),{op:"undoBatch",id:"batch"});
});

test("关闭项目表达偏好时不能新增或提升，仍可移除已有全局偏好",async t => {
  const {refresh,click,last,get,mock} = await mount(t,{...view,preferencesEnabled:false,
    rows:[{...topic,id:"candidate",kind:"preference",review:true}]});
  await click("memory-review");
  assert(!get("lt-promote"));
  await click("memory-settings-open");
  assert(!get("lt-promote"));
  await click("lt-remove-preference");
  assert.deepEqual(last(),{op:"removePreference",id:"global"});
  mock.data = {...view, policy:{...view.policy,share:false}};
  await refresh();
  assert(!get("lt-preference"));
  assert(!get("lt-remove-preference"));
});

test("预览票据和项目授权分别到期时自动清空，暂停时只登记入队",async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1_000_000});
  const {container,mock,click,input,get,changes} = await mount(t,{
    ...view,expires:Date.now()+1000,policy:{...view.policy,paused:true},
  });
  mock.preview = async () => ({...preview,expires:Date.now()+100});
  await click("memory-settings-open");
  await click("lt-history");
  assert.match(container.textContent,/只在本机排队/);
  await click("lt-preview");
  await input("lt-history-session",true,0);
  await React.act(async () => t.mock.timers.tick(100));
  assert(!get("lt-import"));
  assert.doesNotMatch(container.textContent,/旧对话一/);
  assert.match(container.textContent,/预览已过期/);
  await React.act(async () => t.mock.timers.tick(900));
  assert(!get("lt-batch"));
  assert.match(container.textContent,/发送授权已过期/);
  assert.deepEqual(changes,[]);
});

test("撤权优先于未完成的确认，密集的项目变更只重查一次",async t => {
  const {click,event,requests,get,mock,container} = await mount(t);
  const stale = deferred<MemoryView>();
  mock.change = () => stale.promise;
  await click("lt-pause");
  mock.data = {...view,authorized:false,active:false};
  await event({type:"project_changed",projectId:"P"});
  assert(!get("lt-row"));
  await React.act(async () => stale.resolve(view));
  assert(!get("lt-row"));
  assert.match(container.textContent,/继续使用项目记忆/);
  const pending = deferred<MemoryView>();
  mock.get = () => pending.promise;
  const calls = requests.length;
  for (let i=0;i<8;i++) await event({type:"project_changed",projectId:"P"});
  assert.equal(requests.length,calls+1);
  mock.get = async () => mock.data;
  await React.act(async () => pending.resolve(view));
  assert.equal(requests.length,calls+2);
  assert(!get("lt-row"));
});

test("子目录不显示或登记历史、独立声明和个人偏好，摘录授权禁用后台",async t => {
  const {click,get,container,previews} = await mount(t,{...view,folder:"目录",level:"excerpts",
    rows:[{...row,kind:"declaration",text:"不可查看的声明"}]});
  await click("memory-review");
  assert(!get("lt-row"));
  assert(!get("lt-accept"));
  assert.doesNotMatch(container.textContent,/不可查看的声明/);
  await click("memory-settings-open");
  assert(get("lt-history").hasAttribute("disabled"));
  assert(!get("lt-preview"));
  assert(!get("lt-batch"));
  assert.deepEqual(previews,[]);
  assert(!get("lt-preference"));
  assert(!get("lt-remove-preference"));
  assert(!get("lt-promote"));
  assert(get("lt-share").hasAttribute("disabled"));
  assert(get("lt-background").hasAttribute("disabled"));
  assert(!get("lt-background").checked);
});

test("项目、连接及授权切换会清空内容，迟到的预览、IPC 结果和错误不会泄漏",async t => {
  const {refresh,click,container,mock,render,get,event} = await mount(t);
  const late = deferred<HistoryPreview>();
  mock.preview = () => late.promise;
  await click("memory-settings-open");
  await click("lt-history");
  await click("lt-preview");
  mock.data = {...view,rows:[],preferences:[],batches:[],versions:[]};
  await render("Q","B");
  await React.act(async () => late.resolve(preview));
  assert.doesNotMatch(container.textContent,/旧对话|仅第一个样例/);
  const stale = deferred<MemoryView>();
  mock.get = () => stale.promise;
  await refresh();
  mock.get = async () => { throw Error("私人路径"); };
  await event({type:"project_changed",projectId:"Q"});
  await React.act(async () => stale.resolve(view));
  assert.doesNotMatch(container.textContent,/私人路径|仅第一个样例/);
  assert.match(container.textContent,/暂时无法核对/);
  mock.get = async () => view;
  await refresh();
  assert.ok(get("lt-row"));
  await event({type:"settings", settings:{selectedConnectionId:"A"}} as MainEvent);
  assert(!get("lt-row"));
});

test("过期快照无法展示，提交失败后必须重新读取且不暴露原始错误",async t => {
  const {refresh,click,container,mock,get,requests} = await mount(t);
  mock.change = async () => { throw Error("旧记录正文"); };
  await click("lt-pause");
  assert.equal(requests.length,2);
  assert.match(container.textContent,/操作未完成/);
  assert.doesNotMatch(container.textContent,/旧记录正文/);
  mock.data = {...view,expires:Date.now()-1};
  await refresh();
  assert(!get("lt-row"));
  assert.match(container.textContent,/发送授权已过期/);
});

test("从项目页的带版本链接直接核对记忆原文",async t => {
  const {root,requests,click,originals,get} = await mount(t);
  requests.length = 0;
  const props:React.ComponentProps<typeof ProjectLibrary> = {
    owner:{id:"A",name:"测试连接"} as React.ComponentProps<typeof ProjectLibrary>["owner"],
    start:()=>{},
    library:{page:{project:"P",tab:"longterm",memoryId:"topic",memoryVersion:3},open:()=>{},load:async()=>{},error:"",tick:()=>0,memoryEnabled:true,
      records:[{id:"P",name:"项目",root:"/test",enabled:true,formats:["md"],access:"full",excluded:[]}]},
  };
  await React.act(async () => root.render(React.createElement(ProjectLibrary,props)));

  assert.deepEqual(requests,[["A","P"]]);
  assert.deepEqual(originals,[["A","P","topic",3]]);
  await React.act(async()=>get("memory-originals").querySelector("button")!.dispatchEvent(new FakeEvent("click")));
  await click("brief-tab");
  await click("longterm-tab");
  assert(!get("memory-originals"),"切回记忆时不能重复打开已关闭的原文");
  assert.equal(originals.length,1);
});

test("长期记忆搜索仅向本机请求当前项目和连接的数据，清除后回到原列表",async t=>{
  const {click,get,input,requests,changes}=await mount(t);
  const n=requests.length;
  await input("lt-query"," HX-3700 ");
  assert.equal(requests.length,n);
  await click("lt-search");
  assert.deepEqual(requests.at(-1),["A","P",{query:"HX-3700"}]);
  assert.equal(get("lt-query").value,"HX-3700");
  await click("lt-clear-search");
  assert.deepEqual(requests.at(-1),["A","P"]);
  assert.equal(changes.length,0);
});

test("整理中的计量只更新同一授权与版本，保留未提交的设置输入",async t=>{
  const expires=Date.now()+600_000;
  const {click,get,input,event,requests}=await mount(t,{...view,expires});
  await click("memory-settings-open");await input("lt-model",OPUS);
  const n=requests.length;
  const progress={type:"memory_progress" as const,owner:"A",projectId:"P",expires,revision:7,
    status:{...view.status,calls:5,running:1}};
  for(const patch of [{owner:"B"},{projectId:"Q"},{expires:expires-1},{revision:6}]){
    await event({...progress,...patch});
    assert.match(get("memory-settings").textContent,/今日调用 4/);
  }
  await event(progress);
  assert.match(get("memory-settings").textContent,/今日调用 5.*运行中 1/);
  assert.equal(get("lt-model").value,OPUS);
  assert.equal(requests.length,n);
});
