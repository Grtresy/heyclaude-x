import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Scheduler } from "../src/main/scheduler";
import type { ScheduledTask } from "../src/shared/types";

function make(nowRef: { t: number }, running = new Set<string>()) {
  const started: Array<{ task: ScheduledTask; note?: string }> = [];
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "hc-sched-")), "schedules.json");
  const s = new Scheduler({
    file, now: () => nowRef.t,
    start: async (task, note) => { started.push({ task, note }); return `sess-${started.length}`; },
    isRunning: (id) => running.has(id),
    onChange: () => {},
  });
  return { s, started, file };
}
const T = (iso: string) => new Date(iso).getTime();
const base = { prompt: "do it", workspace: "/tmp", mode: "auto" as const, enabled: true };

test("an SSH deployment in progress reserves its scheduled run before a live session exists", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "hc-sched-start-"));
  let release!: (id: string) => void;
  let calls = 0;
  const scheduler = new Scheduler({ file: path.join(directory, "schedules.json"), now: () => 1000,
    start: async () => { calls++; return new Promise<string>((resolve) => { release = resolve; }); },
    isRunning: () => false, onChange() {} });
  try {
    const task = scheduler.save({ ...base, title: "SSH", schedule: { type: "once", at: 2000 } });
    const pending = scheduler.runNow(task.id);
    assert.equal(scheduler.hasStarting, true);
    await assert.rejects(scheduler.runNow(task.id), /上一次还没跑完/);
    assert.equal(calls, 1);
    release("managed-session");
    await pending;
    assert.equal(scheduler.hasStarting, false);
    assert.equal(scheduler.list()[0].lastSessionId, "managed-session");
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("runs when due and moves to the next time", async () => {
  const now = { t: T("2026-11-12T08:59:00") };
  const { s, started } = make(now);
  const task = s.save({ ...base, title: "daily", schedule: { type: "cron", expr: "0 9 * * *" } });
  assert.equal(task.nextRunAt, T("2026-11-12T09:00:00"));
  await s.tick();
  assert.equal(started.length, 0);
  now.t = T("2026-11-12T09:00:20");
  await s.tick();
  assert.equal(started.length, 1);
  assert.equal(started[0].note, undefined);
  assert.equal(s.list()[0].nextRunAt, T("2026-11-13T09:00:00"));
  assert.equal(s.list()[0].lastSessionId, "sess-1");
  await s.tick();
  assert.equal(started.length, 1, "does not fire twice");
});

test("missed runs are caught up once with a note", async () => {
  const now = { t: T("2026-11-09T08:00:00") };
  const { s, started, file } = make(now);
  s.save({ ...base, title: "daily", schedule: { type: "cron", expr: "0 9 * * *" } });
  // app closed for three days, then relaunched
  now.t = T("2026-11-12T10:30:00");
  const { s: s2, started: started2 } = (() => {
    const st: Array<{ task: ScheduledTask; note?: string }> = [];
    const x = new Scheduler({ file, now: () => now.t, start: async (task, note) => { st.push({ task, note }); return "x"; }, isRunning: () => false, onChange: () => {} });
    return { s: x, started: st };
  })();
  await s2.tick();
  assert.equal(started.length, 0);
  assert.equal(started2.length, 1);
  assert.match(started2[0].note!, /补跑：原定 .*期间共错过 4 次，只补跑一次/);
  assert.equal(s2.list()[0].nextRunAt, T("2026-11-13T09:00:00"));
});

test("one-off tasks disable themselves; overlapping runs are skipped", async () => {
  const now = { t: T("2026-11-12T08:00:00") };
  const running = new Set<string>();
  const { s, started } = make(now, running);
  const once = s.save({ ...base, title: "once", schedule: { type: "once", at: T("2026-11-12T08:30:00") } });
  const every = s.save({ ...base, title: "every", schedule: { type: "cron", expr: "*/10 * * * *" } });
  now.t = T("2026-11-12T08:30:05");
  running.add(every.id);
  await s.tick();
  assert.deepEqual(started.map((x) => x.task.title), ["once"]);
  const after = s.list();
  assert.equal(after.find((t) => t.id === once.id)!.enabled, false);
  assert.equal(after.find((t) => t.id === every.id)!.lastStatus, "skipped");
  assert.throws(() => s.save({ ...base, title: "past", schedule: { type: "once", at: T("2026-11-12T08:00:00") } }), /已经过去/);
});

test("scheduled tasks reject plan mode for new and saved tasks", async () => {
  const now = { t: T("2026-11-12T08:00:00") };
  const { s, file } = make(now);
  const draft = { ...base, title: "plan", mode: "plan" as const, schedule: { type: "cron" as const, expr: "0 9 * * *" } };
  assert.throws(() => s.save(draft), /定时任务不能使用计划模式/);
  writeFileSync(file, JSON.stringify({ tasks: [{ ...draft, id: "saved-plan", createdAt: now.t, nextRunAt: now.t }] }));
  let starts = 0;
  const loaded = new Scheduler({ file, now: () => now.t, start: async () => { starts++; return "session"; }, isRunning: () => false, onChange: () => {} });
  assert.equal(loaded.list()[0].enabled, false);
  assert.equal(loaded.list()[0].lastStatus, "error");
  await loaded.tick();
  await assert.rejects(loaded.runNow("saved-plan"), /定时任务不能使用计划模式/);
  assert.equal(starts, 0);
});

test("the scheduler records who wrote a task's prompt", () => {
  const now = { t: T("2026-11-12T08:00:00") };
  const { s } = make(now);
  const draft = { ...base, title: "deps", schedule: { type: "cron" as const, expr: "0 9 * * *" } };
  const byAgent = s.save(draft, "agent");
  assert.equal(byAgent.promptBy, "agent");
  assert.equal(s.save({ ...draft, id: byAgent.id, enabled: false }, "user").promptBy, "agent", "pausing keeps the author");
  assert.equal(s.save({ ...draft, id: byAgent.id, prompt: "我改过的提示词" }, "user").promptBy, "user", "a user rewrite makes it theirs");
  assert.equal(s.save({ ...draft, title: "panel" }).promptBy, "user", "the panel saves as the user");
});

test("issue #20: a task can be set to deny without waiting; an agent's later edit keeps the user's choice", async () => {
  const now = { t: T("2026-11-17T08:00:00") };
  const { s, file } = make(now);
  try {
    const task = s.save({ ...base, title: "不等", schedule: { type: "cron", expr: "0 9 * * *" }, awayAction: "deny" });
    assert.equal(task.awayAction, "deny");
    assert.throws(() => s.save({ ...base, title: "x", schedule: { type: "cron", expr: "0 9 * * *" }, awayAction: "approve" as never }), /无人值守的处理方式无效/);
    // An agent's update (schedule_task tools never pass awayAction) leaves it as the user set it.
    s.save({ id: task.id, ...base, title: "改了标题", schedule: { type: "cron", expr: "0 9 * * *" } }, "agent");
    assert.equal(s.list()[0].awayAction, "deny");
    s.save({ id: task.id, ...base, title: "改了标题", schedule: { type: "cron", expr: "0 9 * * *" }, awayAction: "wait" });
    assert.equal(s.list()[0].awayAction, "wait");
    // A bad value in the file is dropped (waits, as before), never read as anything else.
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.tasks[0].awayAction = "allow";
    writeFileSync(file, JSON.stringify(stored));
    const reread = new Scheduler({ file, now: () => now.t, start: async () => "x", isRunning: () => false, onChange() {} });
    assert.equal(reread.list()[0].awayAction, undefined);
  } finally { rmSync(path.dirname(file), { recursive: true, force: true }); }
});

// ---- issue #68 / #72: launch retries, a run that never ends, save failures, small scheduler fixes ----

function flaky(nowRef: { t: number }, file?: string) {
  const attempts: string[] = [];
  const failures: string[] = [];
  const saveErrors: unknown[] = [];
  let failing = true;
  const dir = file ? path.dirname(file) : mkdtempSync(path.join(os.tmpdir(), "hc-sched-retry-"));
  const s = new Scheduler({
    file: file ?? path.join(dir, "schedules.json"), now: () => nowRef.t,
    start: async (task) => { attempts.push(task.title); if (failing) throw new Error("本机到服务器的网络不通"); return `sess-${attempts.length}`; },
    isRunning: () => false, onChange() {},
    onLaunchFailed: (_task, message) => failures.push(message), onSaveError: (e) => saveErrors.push(e),
  });
  return { s, attempts, failures, saveErrors, dir, file: file ?? path.join(dir, "schedules.json"), heal() { failing = false; } };
}

test("issue #68: a run whose session cannot start is retried (30 s, 1 min, ...) and a one-off task stays enabled until it starts", async () => {
  const now = { t: T("2026-11-20T07:59:00") };
  const f = flaky(now);
  try {
    const daily = f.s.save({ ...base, title: "daily", schedule: { type: "cron", expr: "0 3 * * *" } });
    const once = f.s.save({ ...base, title: "once", schedule: { type: "once", at: T("2026-11-20T03:30:00") + 86400_000 } });
    // Woken at 08:00 the next day: both are caught up, and the network is not back yet.
    now.t = T("2026-11-21T08:00:00");
    await f.s.tick();
    assert.deepEqual(f.attempts, ["daily", "once"]);
    let [d, o] = [f.s.list().find(t => t.id === daily.id)!, f.s.list().find(t => t.id === once.id)!];
    assert.equal(o.enabled, true, "a one-off task whose start failed is not used up");
    assert.equal(d.retry?.at, now.t + 30_000);
    assert.equal(o.retry?.attempt, 1);
    assert.match(d.lastNote!, /没能启动：本机到服务器的网络不通；.*再试/);
    assert.deepEqual(f.failures, [], "no failure notice while retries remain");
    assert.equal(f.s.hasStarting, false);
    // Not yet due; then the first retry fails again and backs off to a minute.
    now.t += 10_000; await f.s.tick();
    assert.equal(f.attempts.length, 2);
    now.t += 20_000; await f.s.tick();
    assert.equal(f.attempts.length, 4);
    assert.equal(f.s.list().find(t => t.id === daily.id)!.retry?.at, now.t + 60_000);
    // The retry survives a restart; the network is back for the next attempt.
    const g = flaky(now, f.file);
    g.heal();
    now.t += 60_000;
    await g.s.tick();
    assert.deepEqual(g.attempts.sort(), ["daily", "once"]);
    [d, o] = [g.s.list().find(t => t.id === daily.id)!, g.s.list().find(t => t.id === once.id)!];
    assert.equal(d.retry, undefined);
    assert.equal(d.lastSessionId, "sess-1");
    assert.equal(d.nextRunAt, T("2026-11-22T03:00:00"), "the schedule itself is unchanged");
    assert.match(d.lastNote ?? "", /补跑：原定/);
    assert.equal(o.enabled, false, "a one-off task is done once its session started");
    assert.equal(o.retry, undefined);
    await g.s.tick();
    assert.equal(g.attempts.length, 2, "nothing runs twice");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("issue #68: after the retry window the run is recorded as failed and reported once; a one-off task is then disabled", async () => {
  const now = { t: T("2026-11-20T08:00:00") };
  const f = flaky(now);
  try {
    const once = f.s.save({ ...base, title: "once", schedule: { type: "once", at: now.t + 60_000 } });
    now.t += 60_000;
    await f.s.tick();
    for (let i = 0; i < 40 && f.s.list()[0].retry; i++) { now.t = f.s.list()[0].retry!.at; await f.s.tick(); }
    const task = f.s.list().find(t => t.id === once.id)!;
    assert.equal(task.retry, undefined);
    assert.equal(task.enabled, false);
    assert.equal(task.lastStatus, "error");
    assert.match(task.lastNote!, /没能启动：本机到服务器的网络不通（已重试 \d+ 次）/);
    assert.equal(f.failures.length, 1);
    assert.ok(now.t - T("2026-11-20T08:01:00") <= 30 * 60_000, "gives up within 30 minutes of the first failure");
    assert.ok(f.attempts.length >= 5 && f.attempts.length <= 12, `attempts: ${f.attempts.length}`);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("issue #68: retries of a recurring task stop at its next scheduled time", async () => {
  const now = { t: T("2026-11-20T08:59:00") };
  const f = flaky(now);
  try {
    f.s.save({ ...base, title: "every5", schedule: { type: "cron", expr: "*/5 * * * *" } });
    now.t = T("2026-11-20T09:00:00");
    await f.s.tick();
    now.t = f.s.list()[0].retry!.at; await f.s.tick(); // 09:00:30
    now.t = f.s.list()[0].retry!.at; await f.s.tick(); // 09:01:30
    now.t = f.s.list()[0].retry!.at; await f.s.tick(); // 09:03:30; the next one (09:07:30) is after 09:05
    assert.equal(f.s.list()[0].retry, undefined);
    assert.equal(f.failures.length, 1);
    assert.equal(f.s.list()[0].nextRunAt, T("2026-11-20T09:05:00"));
    assert.equal(f.s.list()[0].enabled, true);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("issue #68: a workspace that fails the policy is not retried; a manual run is not retried either", async () => {
  const now = { t: T("2026-11-20T08:00:00") };
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-sched-policy-"));
  const failures: string[] = [];
  let starts = 0;
  try {
    const s = new Scheduler({ file: path.join(dir, "schedules.json"), now: () => now.t, validateWorkspace: () => { throw new Error("工作目录不存在"); },
      start: async () => { starts++; throw new Error("网络不通"); }, isRunning: () => false, onChange() {}, onLaunchFailed: (_t, m) => failures.push(m) });
    const task = s.save({ ...base, title: "x", schedule: { type: "cron", expr: "*/10 * * * *" } });
    now.t = T("2026-11-20T08:10:00");
    await s.tick();
    assert.equal(s.list()[0].retry, undefined);
    assert.equal(failures.length, 1);
    const manual = new Scheduler({ file: path.join(dir, "manual.json"), now: () => now.t, start: async () => { starts++; throw new Error("网络不通"); }, isRunning: () => false, onChange() {}, onLaunchFailed: (_t, m) => failures.push(m) });
    const m = manual.save({ ...base, title: "m", schedule: { type: "cron", expr: "0 9 * * *" } });
    await manual.runNow(m.id);
    assert.equal(manual.list()[0].retry, undefined);
    assert.equal(manual.list()[0].lastStatus, "error");
    assert.equal(failures.length, 1, "the user saw the manual failure in the panel");
    assert.ok(task.id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("issue #68 / #72 D: a full disk when a run starts is a run that did not start; the task is not stuck as still running", async (t) => {
  const now = { t: T("2026-11-20T08:59:00") };
  const f = flaky(now);
  f.heal();
  try {
    f.s.save({ ...base, title: "daily", schedule: { type: "cron", expr: "0 9 * * *" } });
    const open = fs.openSync;
    const full = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (args[1] === "wx") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return open(...args);
    });
    now.t = T("2026-11-20T09:00:00");
    await f.s.tick().catch(() => {});
    assert.equal(f.s.hasStarting, false, "the run is not left as starting");
    assert.deepEqual(f.attempts, [], "nothing is started without a saved record");
    assert.match(f.s.list()[0].lastNote!, /定时任务没能保存到磁盘（ENOSPC）/);
    assert.ok(f.saveErrors.length >= 1);
    // A report from a session's callback does not throw either.
    assert.doesNotThrow(() => f.s.report(f.s.list()[0].id, "running", "在跑"));
    full.mock.restore();
    // The disk has room again: the retry and later scheduled runs go ahead normally.
    now.t = f.s.list()[0].retry!.at;
    await f.s.tick();
    assert.deepEqual(f.attempts, ["daily"]);
    await assert.doesNotReject(f.s.runNow(f.s.list()[0].id));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("issue #72 B: a one-off run still queued when the app quits stays enabled and runs at the next launch", async () => {
  const now = { t: T("2026-11-20T08:00:00") };
  const { s, started, file } = make(now);
  try {
    const once = s.save({ ...base, title: "once", schedule: { type: "once", at: now.t + 60_000 } });
    const every = s.save({ ...base, title: "every", schedule: { type: "cron", expr: "0 9 * * *" } });
    now.t += 60_000;
    await s.tick();
    assert.equal(started.length, 1);
    s.report(once.id, "queued");
    s.notStarted(once.id, "应用退出时还未开始", "sess-1");
    s.notStarted(every.id, "应用退出时还未开始");
    let [o, e] = [s.list().find(t => t.id === once.id)!, s.list().find(t => t.id === every.id)!];
    assert.equal(o.enabled, true);
    assert.equal(o.lastStatus, "skipped");
    assert.equal(o.lastNote, "应用退出时还未开始");
    assert.equal(e.retry, undefined, "a recurring task keeps its schedule only");
    // Next launch: it runs once more, with a note saying why.
    const st: Array<{ task: ScheduledTask; note?: string }> = [];
    now.t += 30 * 60_000;
    const again = new Scheduler({ file, now: () => now.t, start: async (task, note) => { st.push({ task, note }); return "next"; }, isRunning: () => false, onChange() {} });
    await again.tick();
    assert.deepEqual(st.map(x => x.task.title), ["once"]);
    assert.match(st[0].note!, /补跑：原定 .*上次应用退出时还未开始/);
    o = again.list().find(t => t.id === once.id)!;
    assert.equal(o.enabled, false);
    e = again.list().find(t => t.id === every.id)!;
    assert.equal(e.enabled, true);
  } finally { rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test("issue #72 D: a task deleted while an earlier one is starting in the same tick does not start", async () => {
  const now = { t: T("2026-11-20T08:59:00") };
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-sched-del-"));
  const started: string[] = [];
  let s!: Scheduler;
  let second = "";
  try {
    s = new Scheduler({ file: path.join(dir, "schedules.json"), now: () => now.t, isRunning: () => false, onChange() {},
      start: async (task) => { started.push(task.title); if (task.title === "first") s.delete(second); return "x"; } });
    s.save({ ...base, title: "first", schedule: { type: "cron", expr: "0 9 * * *" } });
    second = s.save({ ...base, title: "second", schedule: { type: "cron", expr: "0 9 * * *" } }).id;
    now.t = T("2026-11-20T09:00:00");
    await s.tick();
    assert.deepEqual(started, ["first"]);
    assert.deepEqual(s.list().map(t => t.title), ["first"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("issue #72 D: a broken cron expression in the file disables that task only; the tasks after it still fire", async () => {
  const now = { t: T("2026-11-20T08:59:00") };
  const { s, file } = make(now);
  try {
    s.save({ ...base, title: "broken", schedule: { type: "cron", expr: "0 9 * * *" } });
    s.save({ ...base, title: "fine", schedule: { type: "cron", expr: "0 9 * * *" } });
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.tasks[0].schedule.expr = "99 * * * *";
    writeFileSync(file, JSON.stringify(stored));
    const st: string[] = [];
    const loaded = new Scheduler({ file, now: () => now.t, start: async (task) => { st.push(task.title); return "x"; }, isRunning: () => false, onChange() {} });
    assert.equal(loaded.list()[0].enabled, false);
    assert.match(loaded.list()[0].lastNote!, /时间表无效/);
    now.t = T("2026-11-20T09:00:00");
    await loaded.tick();
    assert.deepEqual(st, ["fine"]);
  } finally { rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test("issue #72 D: after the time zone changes, a recurring task runs at the new local time", async () => {
  const previous = process.env.TZ;
  process.env.TZ = "UTC";
  const now = { t: Date.parse("2026-11-11T23:30:00Z") };
  const { s, started, file } = make(now);
  try {
    const task = s.save({ ...base, title: "nine", schedule: { type: "cron", expr: "0 9 * * *" } });
    assert.equal(task.nextRunAt, Date.parse("2026-11-12T09:00:00Z"));
    await s.tick();
    process.env.TZ = "Asia/Tokyo"; // 09:00 there is 00:00 UTC
    now.t = Date.parse("2026-11-12T00:01:00Z");
    await s.tick();
    assert.equal(started.length, 1, "09:00 in the new zone came between the two ticks");
    assert.equal(s.list()[0].nextRunAt, Date.parse("2026-11-13T00:00:00Z"));
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("an unchanged profile id cannot deliver the old prompt to another target, even after a restart",async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),"hc-bound-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"tasks.json"),sent:string[]=[];
  let target="A",now=1_000;
  const open=()=>new Scheduler({file,now:()=>now,destination:()=>target,
    start:async task=>{assert(!("destination" in task));sent.push(target);return "session";},
    isRunning:()=>false,onChange:()=>{}});
  const s=open();
  const task=s.save({...base,title:"A only",schedule:{type:"once",at:2_000}},"user","same");
  assert(!("destination" in task));
  assert(!("destination" in s.list()[0]));
  target="B";
  now=2_001;
  await s.tick();
  const next=open();
  assert.equal(next.hasEnabled(),false);
  assert(next.list()[0].reviewDestination);
  await assert.rejects(next.runNow(task.id),/连接已变化/);
  const replacement={...task,schedule:{type:"once" as const,at:3000}};
  assert.throws(()=>next.save(replacement,"user","same"),/连接已变化/);
  assert.throws(()=>next.save(replacement,"agent","same","B"),/连接已变化/);
  assert.throws(()=>next.save(replacement,"user","same","C"),/连接已变化/);
  assert.deepEqual(sent,[]);
  next.save(replacement,"user","same","B");
  assert(!next.list()[0].reviewDestination);
  const ready=open();
  now=3000;await ready.tick();
  assert.deepEqual(sent,["B"]);
});

test("legacy scheduler pinning is one-time and changing destination drops retries, including a missed run",async t=>{
  const directory=mkdtempSync(path.join(os.tmpdir(),"hc-bound-old-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,"tasks.json"),sent:string[]=[];
  let target="A",now=1_000;
  const deps={file,now:()=>now,start:async()=>{sent.push(target);throw Error("test");},
    isRunning:()=>false,onChange:()=>{}};
  const task=new Scheduler(deps).save({...base,title:"legacy",schedule:{type:"once",at:2_000}},"user","same");
  const open=(migrateOwner?:string)=>new Scheduler({...deps,migrateOwner,destination:()=>target});
  const s=open("same");
  assert.equal(JSON.parse(readFileSync(file,"utf8")).tasks[0].destination,"A");
  now=2_001;
  await s.tick();
  assert(s.list()[0].retry);
  target="B";s.destinationChanged();
  assert(!s.list()[0].enabled&&!s.list()[0].retry);
  now+=90_000;
  const next=open("same");
  await next.tick();
  assert(next.list()[0].reviewDestination);
  await assert.rejects(next.runNow(task.id));
  assert.deepEqual(sent,["A"]);
  const {destination,...old}=JSON.parse(readFileSync(file,"utf8")).tasks[0];
  writeFileSync(file,JSON.stringify({tasks:[old]}));
  assert(open().list()[0].reviewDestination);
});

test("a delayed handshake cannot disable tomorrow's schedule or retry its prompt today",async t=>{
  for(const mode of ["ok","failed","queued"]){
    const dir=mkdtempSync(path.join(os.tmpdir(),"hc-day-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    let now=1000;
    const sent:string[]=[];
    let finish!:(result:string)=>void,fail!:(e:Error)=>void;
    const file=path.join(dir,"schedules.json");
    const deps={file,now:()=>now,isRunning:()=>false,onChange(){},
      start:async(task:ScheduledTask)=>{
        sent.push(task.prompt);
        if(sent.length>1)return "next";
        return new Promise<string>((resolve,reject)=>{finish=resolve;fail=reject;});
      }};
    const s=new Scheduler(deps);
    const first=s.save({...base,title:"once",schedule:{type:"once",at:2000}});
    const next=s.preview({...first,schedule:{type:"once",at:86_402_000},prompt:"tomorrow"});
    now=2000;
    const run=s.tick();
    assert.equal(s.hasStarting,true);
    assert.throws(()=>s.save(next),/启动/);
    assert.throws(()=>s.preview({...next,enabled:false}),/启动/);
    assert.throws(()=>s.save(next,"agent"),/启动/);
    assert.throws(()=>s.delete(first.id),/启动/);
    if(mode==="failed")fail(Error("offline"));
    else finish("today");
    await run;
    if(mode==="queued"){
      s.report(first.id,"queued");
      assert.throws(()=>s.save(next),/排队/);
      s.notStarted(first.id,"exit","today");
    }
    s.save(next);
    const fresh=new Scheduler(deps);
    now=32_001;
    await fresh.tick();
    assert.deepEqual(sent,[first.prompt]);
    assert.equal(fresh.list()[0].nextRunAt,86_402_000);
    now=86_402_000;
    await fresh.tick();
    assert.deepEqual(sent,[first.prompt,"tomorrow"]);
  }
});

test("a modified recurring prompt does not inherit a pending retry for the old prompt",async t=>{
  const now={t:T("2026-11-20T08:59:00")};
  const f=flaky(now);
  t.after(()=>rmSync(f.dir,{recursive:true,force:true}));
  const task=f.s.save({...base,title:"recurring",schedule:{type:"cron",expr:"0 9 * * *"}});
  now.t+=60_000;
  await f.s.tick();
  assert(f.s.list()[0].retry);
  f.s.save({...task,prompt:"new prompt"});
  assert(!f.s.list()[0].retry);
  now.t+=30_000;
  await f.s.tick();
  assert.deepEqual(f.attempts,["recurring"]);
});

test("a queued first instruction cannot be edited or deleted after overlapping cron ticks",async t=>{
  for(const end of ["running","skipped","closed"] as const){
    const start=T("2026-12-14T12:00:00");
    const now={t:start},running=new Set<string>();
    const {s,started,file}=make(now,running);
    t.after(()=>rmSync(path.dirname(file),{recursive:true,force:true}));
    const job=s.save({...base,title:"every",schedule:{type:"cron",expr:"* * * * *"}});
    now.t=start+60_000;
    await s.tick();
    running.add(job.id);
    s.report(job.id,"queued",undefined,"sess-1");
    const edit={...job,enabled:false,prompt:"later"};
    for(let i=1;i<=4;i++){
      now.t=start+i*60_000;
      if(i===4)running.clear(); // a lagging session registry cannot open a second run
      await s.tick();
      const current=s.list()[0];
      assert.equal(current.lastStatus,"queued");
      assert.equal(current.lastRunAt,start+60_000);
      assert.equal(current.lastSessionId,"sess-1");
      assert.equal(current.nextRunAt,now.t+60_000);
      if(i>1)assert.match(current.lastNote!,/排队/);
      assert.throws(()=>s.preview(edit),/排队/);
      assert.throws(()=>s.save(edit,"agent"),/排队/);
      assert.throws(()=>s.delete(job.id),/排队/);
      await assert.rejects(s.runNow(job.id),/还没跑完/);
    }
    assert.equal(started.length,1);
    if(end==="closed")s.notStarted(job.id,"closed");
    else s.report(job.id,end);
    assert.equal(s.save(edit).prompt,"later");
    s.delete(job.id);
    assert.equal(s.list().length,0);
  }
});

test("manually queued one-offs never cause an automatic replay or lose their next date on close or crash",async t=>{
  for(const enabled of [false,true])for(const close of [false,true]){
    const dir=mkdtempSync(path.join(os.tmpdir(),"hc-manual-queue-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    let now=1000,starts=0;
    const file=path.join(dir,"tasks.json");
    const deps={file,now:()=>now,start:async()=>String(++starts),isRunning:()=>false,onChange(){}};
    const s=new Scheduler(deps);
    const task=s.save({...base,title:"手动排队",enabled,schedule:{type:"once",at:3_601_000}});
    await s.runNow(task.id);
    s.report(task.id,"queued",undefined,"1");
    if(close)s.notStarted(task.id,"退出","1");
    const again=new Scheduler(deps);
    now+=5000;await again.tick();
    const restored=again.list()[0];
    assert.equal(starts,1);
    assert.equal(restored.enabled,enabled);
    assert.equal(restored.nextRunAt,enabled?3_601_000:undefined);
    assert.equal(restored.retry,undefined);
    assert.equal("launchSource" in restored,false);
    now=3_601_000;await again.tick();
    assert.equal(starts,enabled?2:1);
  }
});

test("a retry consumed before launch cannot be repeated from a running snapshot taken before the handshake returns",async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),"hc-retry-snapshot-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"tasks.json");
  let now=1000,starts=0;
  let snapshot=Buffer.alloc(0);
  const deps={file,now:()=>now,isRunning:()=>false,onChange(){},start:async(task:ScheduledTask)=>{
    if(++starts===1)throw Error("network");
    s.report(task.id,"running",undefined,"retry");
    snapshot=readFileSync(file);
    return "retry";
  }};
  const s=new Scheduler(deps);
  s.save({...base,title:"一次",schedule:{type:"once",at:2000}});
  now=2000;await s.tick();
  now=32_000;await s.tick();
  assert.equal(starts,2);
  writeFileSync(file,snapshot);
  const next=new Scheduler(deps);
  now+=1000;await next.tick();
  assert.equal(starts,2);
  assert(!next.list()[0].enabled);
});

test("a queued scheduled prompt reaches the wire only after durably leaving the replayable state",async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),"hc-queue-commit-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"tasks.json");
  let now=1000,starts=0,errors=0;
  const deps={file,now:()=>now,isRunning:()=>false,onChange(){},onSaveError(){errors++;},start:async()=>String(++starts)};
  const s=new Scheduler(deps);
  const task=s.save({...base,title:"once",schedule:{type:"once",at:2000}});
  now=2000;await s.tick();
  s.report(task.id,"queued",undefined,"1");
  const queued=readFileSync(file);
  assert.throws(()=>s.beforeDispatch(task.id,"different"),/变化/);
  const open=fs.openSync;
  const full=t.mock.method(fs,"openSync",(...args:Parameters<typeof fs.openSync>)=>{
    if(args[1]==="wx")throw Object.assign(Error("full"),{code:"ENOSPC"});
    return open(...args);
  });
  assert.throws(()=>s.beforeDispatch(task.id,"1"),/没有发送/);
  full.mock.restore();
  assert.equal(errors,1);
  assert.equal(s.list()[0].lastStatus,"queued");
  assert.deepEqual(readFileSync(file),queued);
  s.beforeDispatch(task.id,"1");
  const dispatched=JSON.parse(readFileSync(file,"utf8"));
  assert.equal(dispatched.tasks[0].lastStatus,"running");
  await new Scheduler(deps).tick();
  assert.equal(starts,1);
  // An old 'running' snapshot with an expired retry is just as uncertain.
  Object.assign(dispatched.tasks[0],{enabled:true,retry:{due:now,at:now,attempt:1}});
  writeFileSync(file,JSON.stringify(dispatched));
  await new Scheduler(deps).tick();
  assert.equal(starts,1);
  const legacy=JSON.parse(queued.toString());
  delete legacy.tasks[0].launchSource;
  writeFileSync(file,JSON.stringify(legacy));
  const unknown=new Scheduler(deps);
  await unknown.tick();
  assert.equal(starts,1);
  assert.match(unknown.list()[0].lastNote!,/手动核对/);
  writeFileSync(file,queued);
  await new Scheduler(deps).tick();
  assert.equal(starts,2,"only a known, unsent, automatically queued occurrence can be recovered");
});
