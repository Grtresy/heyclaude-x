import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {DraftStore} from "../src/main/drafts";
import { ChatWorkspaces, assertExternalSource, managedRoots, type ChatLaunch } from "../src/main/custom/chat-workspaces";
import { Workspace } from "../../src/client/tools";
import { assertWorkspaceAllowed, canonicalPath } from "../../src/client/workspace-safety";
import { importIntoWorkspace } from "../src/main/workspace-import";
import { WorkspaceFiles } from "../src/main/workspace-files";

function setup(t: TestContext) {
  const base = canonicalPath(mkdtempSync(path.join(tmpdir(), "hc-chat-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = path.join(base, "profile");
  const roots = managedRoots(data);
  let endpoint = "first";
  const open = (owner = "s", store = new DraftStore({file:path.join(data,owner,"drafts.json")})) => new ChatWorkspaces(owner, path.join(data, owner, "registry.json"), roots[1], data, () => endpoint,store);
  const drafts = new DraftStore({file:path.join(data,"s","drafts.json")});
  return { base, data, roots, open, drafts, registry: open("s",drafts), change: (next="other") => { endpoint = next; } };
}
async function started(registry: ChatWorkspaces, id = registry.prepare().draftId) {
  let launch!: ChatLaunch;
  await registry.launch(id, randomUUID(), async req => { launch = req; req.seal(); });
  return launch;
}

test("Chat is lazy, keeps draft and unique imports across restart, never reuses Code or another chat", async t => {
  const { registry, open, base, roots, data } = setup(t);
  const draft = registry.prepare();
  assert.deepEqual(registry.prepare(), draft);
  assert(!existsSync(roots[1]));
  const original = path.join(base, "notes.csv");
  writeFileSync(original, "a,b");
  const copy = (dir: string) => importIntoWorkspace([original], new WorkspaceFiles(new Workspace(dir)).importTarget(), { userData: data });
  assert.deepEqual(await registry.attach(draft.draftId, copy), ["notes.csv"]);
  assert.deepEqual(await registry.attach(draft.draftId, copy), ["notes 2.csv"]);
  const dir = registry.existing(draft.draftId)!;
  const next = open();
  assert.deepEqual(next.prepare().imports, ["notes.csv", "notes 2.csv"]);
  assert.equal(next.existing(draft.draftId), dir);
  const first = await started(next);
  const second = await started(next);
  assert.notEqual(first.workspace, second.workspace);
  assert.equal(first.workspace, dir);
  const a = new Workspace(first.workspace);
  const b = new Workspace(second.workspace);
  writeFileSync(a.assertWritablePath("report.txt"), "first");
  writeFileSync(b.assertWritablePath("report.txt"), "second");
  assert.equal(readFileSync(a.resolve("report.txt"), "utf8"), "first");
  assert.throws(() => a.resolve(b.resolve("report.txt")));
  assert.throws(() => a.resolve(original));
  assert.equal(readFileSync(original, "utf8"), "a,b");
  open().validate(dir, first.scope);
  assert.throws(() => open("s2").validate(dir, first.scope));
  assert.throws(() => next.validate(second.workspace, first.scope));
  await Promise.all([a.close(), b.close()]);
});

test("a failed launch can retry once, duplicate request shares the launch and a sealed send is never replayed", async t => {
  const { registry, open, change } = setup(t);
  const id = registry.prepare().draftId;
  const request = randomUUID();
  let calls = 0;
  const fail = registry.launch(id, request, async () => { calls++; throw new Error("offline"); });
  assert.equal(registry.launch(id, request, async () => {}), fail);
  await assert.rejects(registry.launch(id, randomUUID(), async () => {}), /重复/);
  await assert.rejects(fail, /offline/);
  assert.equal(calls, 1);
  const dir = registry.existing(id)!;
  const next = open();
  await assert.rejects(next.launch(id, randomUUID(), async r => {
    assert.equal(r.workspace, dir);
    next.validate(dir, r.scope);
    r.seal();
    assert.throws(r.seal);
    throw new Error("delivery unknown");
  }), /delivery unknown/);
  const reopened = open();
  await assert.rejects(reopened.launch(id, request, async () => { calls++; }), /草稿/);
  assert.equal(calls, 1);
  const scoped = await started(reopened);
  change();
  assert.throws(() => reopened.validate(scoped.workspace, scoped.scope));
});

test("import and launch are mutually exclusive and project drafts are distinct", async t => {
  const { registry } = setup(t);
  const id = registry.prepare().draftId;
  const project = randomUUID();
  assert.notEqual(id, registry.prepare(project).draftId);
  const copy = registry.attach(id, async () => {
    await assert.rejects(registry.launch(id, randomUUID(), async () => {}));
    assert.throws(() => registry.discard(id));
    throw new Error("cancel");
  });
  await assert.rejects(copy, /cancel/);
  assert.deepEqual(registry.info(id).imports, []);
  registry.discard(id);
  assert.notEqual(registry.prepare().draftId, id);
  assert.equal(registry.retained(() => [])[0].state, "unused");
});

test("both roots, aliases, parents and children are protected, missing or replaced directories fail closed", async t => {
  const { base, registry, roots } = setup(t);
  const chat = await started(registry);
  const alias = path.join(base, "link");
  symlinkSync(roots[1], alias, "junction");
  for (const dir of [base, ...roots, alias, chat.workspace, path.join(roots[0], "child")]) {
    assert.throws(() => assertWorkspaceAllowed(dir, { allowBroadWorkspace: true, managedRoots: roots }));
    assert.throws(() => assertExternalSource(dir, roots));
  }
  renameSync(chat.workspace, chat.workspace + "-moved");
  assert.throws(() => registry.validate(chat.workspace, chat.scope));
  mkdirSync(chat.workspace, { mode: 0o700 });
  assert.throws(() => registry.validate(chat.workspace, chat.scope));
  assert.equal(registry.retained(() => [])[0].state, "unavailable");
  await assert.rejects(registry.trash(chat.scope.workspaceId!, () => [], async () => assert.fail()), /不能清理/);
});

test("reject linked managed root, and never take ownership of its target", async t => {
  const { base, registry, roots } = setup(t);
  const other = path.join(base, "other");
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(other, roots[1], "junction");
  await assert.rejects(started(registry), /独立目录/);
});

test("fork references, unknown directories, failures and successful move to trash", async t => {
  const { registry } = setup(t);
  const chat = await started(registry);
  const id = chat.scope.workspaceId!;
  const refs = [chat.workspace, chat.workspace];
  const extra = randomUUID();
  mkdirSync(path.join(path.dirname(chat.workspace), extra));
  const fork = { ...chat.scope, conversationKey:randomUUID() };
  registry.retain(fork);
  assert.throws(() => registry.unused(id, () => [])); // a lost transcript index cannot transfer ownership
  registry.release(chat.scope);
  assert.throws(() => registry.unused(id, () => []));
  registry.release(fork);
  refs.pop();
  assert.equal(registry.retained(() => refs).length, 1);
  assert.equal(registry.retained(() => refs)[0].state, "unregistered");
  await assert.rejects(registry.trash(id, () => refs, async () => assert.fail()), /不能清理/);
  await assert.rejects(registry.trash(extra, () => [], async () => assert.fail()), /不能清理/);
  refs.pop();
  await assert.rejects(registry.trash(id, () => refs, async () => { throw new Error("failed"); }), /failed/);
  assert.equal(registry.unused(id, () => refs), chat.workspace);
  await registry.trash(id, () => refs, async dir => {
    assert.throws(() => registry.validate(dir, chat.scope));
    renameSync(dir, dir + ".trash");
  });
  assert.throws(() => registry.validate(chat.workspace, chat.scope));
  assert(!existsSync(chat.workspace));
});

test("parked request is retained and never auto-sent after an unclean shutdown", async t => {
  const { registry, open } = setup(t);
  const id = registry.prepare().draftId;
  let launch!: ChatLaunch;
  await registry.launch(id, randomUUID(), async req => { launch = req; req.park("session-local"); });
  assert(!registry.writable(id));
  assert.deepEqual(registry.retained(() => []), []);
  const recovered = open();
  assert.equal(recovered.prepare().draftId, id);
  assert.equal(recovered.existing(id), launch.workspace);
  launch.seal();
  assert.throws(() => open().info(id));
});

test("actual draft matches partial copies, detachable by name, rejects stale or unsafe files",async t => {
  const {registry,open,base} = setup(t);
  const {draftId:id} = registry.prepare();
  const old = registry.info(id);
  await assert.rejects(registry.attach(id,async dir => {
    writeFileSync(path.join(dir,"one.txt"),"first");
    throw new Error("partial");
  }),/partial/);
  assert.throws(() => registry.verify(id,old.revision),/变化/);
  const current = registry.info(id);
  assert.deepEqual(current.files,[{name:"one.txt",bytes:5}]);
  assert.throws(()=>registry.detach(id,"../one.txt",current.revision));
  registry.detach(id,"one.txt",current.revision);
  assert.deepEqual(registry.info(id).files,[]);
  const kept = registry.retained(()=>[]);
  assert.equal(kept.length,1);
  assert.equal(readFileSync(path.join(registry.unused(kept[0].id,()=>[]),"one.txt"),"utf8"),"first");
  const other = registry.prepare(undefined,new Set([id]));
  assert.notEqual(other.draftId,id);
  registry.setOptions(id,{mode:"plan",model:"",effort:"medium"});
  assert.equal(open().info(id).options?.mode,"plan");
  assert.deepEqual(registry.info(id).others,[]);
  symlinkSync(base,path.join(registry.existing(id)!,"link"),"junction");
  assert(registry.info(id).unavailable);
  await assert.rejects(registry.launch(id,randomUUID(),async () => assert.fail(),old.revision));
});

test("save a copy without overwriting or crossing protected locations",async t => {
  const {saveCopy} = await import("../src/main/custom/save-copy");
  const {base,roots,data,registry} = setup(t);
  const start = await started(registry);
  const file = path.join(start.workspace,"file");
  const copy = path.join(base,"copy");
  const bytes = Buffer.alloc(300000,172);
  writeFileSync(file,bytes);
  await saveCopy(file,copy,data,roots);
  assert.deepEqual(readFileSync(copy),bytes);
  for (const dst of [copy,path.join(data,"protected"),path.join(start.workspace,"other")]) {
    await assert.rejects(saveCopy(file,dst,data,roots));
  }
  const alias = path.join(base,"alias");
  symlinkSync(file,alias);
  await assert.rejects(saveCopy(alias,copy+".new",data,roots));
  assert(!existsSync(copy+".new"));
});

test("parked nested files rechecked at release; preserve two unsent drafts, never reuse a held directory",async t=>{
  const {registry,open,drafts} = setup(t);
  const id=registry.prepare().draftId;
  await registry.attach(id,async dir=>{
    mkdirSync(path.join(dir,"folder"));
    writeFileSync(path.join(dir,"folder","test.md"),"original");
    return ["folder"];
  });
  const {revision}=registry.info(id);
  let launch!:ChatLaunch;
  await registry.launch(id,randomUUID(),async req=>{launch=req;req.park("first");},revision);
  writeFileSync(path.join(launch.workspace,"folder","test.md"),"changed version");
  assert.throws(launch.seal,/文件有变化/);
  launch.cancel();
  registry.recoverInterrupted((session,key)=>{ assert.equal(session,"first"); assert.match(key,/^chat:/); drafts.update(key,"follow up"); return true; });
  assert.equal(registry.info(id).others?.[0].preview,"follow up");
  await registry.launch(id,randomUUID(),async req=>{ req.park("second");registry.retain(req.scope); });
  assert(!open().writable(id));
});

test("deleting a queued first turn releases only the draft and leaves its original files",async t=>{
  const {registry,open}=setup(t);
  const id=registry.prepare().draftId;
  let launch!:ChatLaunch;
  await registry.launch(id,randomUUID(),async req=>{launch=req;req.park("session");});
  const source=path.join(launch.workspace,"copy.txt");
  writeFileSync(source,"kept");
  launch.cancel(true);
  const fresh=open();
  fresh.recoverInterrupted(()=>assert.fail("deletion must not recover the draft"));
  assert(!fresh.writable(id));
  assert(fresh.retained(()=>[]).some(e=>e.id===launch.scope.workspaceId));
  assert.equal(readFileSync(source,"utf8"),"kept");
});

test("recovery after an endpoint round trip binds both parked editors to the original opt-out",async t=>{
  const {open,registry,change}=setup(t);
  const project=randomUUID(),first=registry.prepare(project);
  await registry.launch(first.draftId,randomUUID(),async req=>{
    req.park("session");
    req.optOut({model:"",mode:"bypass",effort:null});
  });
  change();
  const reopened=open();
  reopened.recoverInterrupted(()=>assert.fail("wrong endpoint"));
  assert.throws(()=>reopened.info(first.draftId));
  const other=reopened.prepare(project);
  change("first");
  let parked="";
  reopened.recoverInterrupted((from,to)=>{
    assert.equal(from,"session");
    parked=to.slice(5);
    return true;
  });
  for(const id of [first.draftId,parked]){
    assert.equal(reopened.info(id).options?.mode,"ask");
    assert.equal(open().info(id).options?.memoryOff,true);
  }
  reopened.recoverInterrupted(()=>assert.fail("recovered twice"));
  change();
  assert.equal(reopened.info(other.draftId).options,undefined);
});

test("a captured target may finish saving its own transcript without granting access to the new target",async t=>{
  const {registry,change}=setup(t);
  const {scope}=await started(registry);
  change();
  assert.throws(()=>registry.retain(scope));
  assert.throws(()=>registry.retain(scope,"other"));
  assert.doesNotThrow(()=>registry.retain(scope,"first"));
  assert.throws(()=>registry.retain({...scope,conversationKey:randomUUID()},"first"));
});

test("production can reopen a registered trial workspace without allocating new drafts there",async t=>{
  const {base}=setup(t),data=path.join(base,"heyClaude X");
  const [primary,,old]=managedRoots(data);
  const open=(root:string)=>new ChatWorkspaces("owner",path.join(data,"registry.json"),root,data,()=>"endpoint",new DraftStore({file:path.join(data,"drafts.json")}));
  const sent=await started(open(old));
  open(primary).validate(sent.workspace,sent.scope);
  const fresh=await started(open(primary));
  assert(fresh.workspace.startsWith(primary+path.sep));
  renameSync(sent.workspace,sent.workspace+".moved");
  mkdirSync(sent.workspace,{mode:0o700});
  assert.throws(()=>open(primary).validate(sent.workspace,sent.scope));
});

test("legacy options migrate once, retain opt-out and never restore bypass", t=>{
  const {registry,data,open}=setup(t);
  const {draftId}=registry.prepare();
  const file=path.join(data,"s","registry.json");
  const legacy=JSON.parse(readFileSync(file,"utf8"));
  legacy.rows[0].options={model:"old-model",mode:"bypass",effort:"medium",memoryOff:true};
  writeFileSync(file,JSON.stringify(legacy));
  const migrated=open();
  assert.deepEqual(migrated.info(draftId).options,{model:"old-model",mode:"ask",effort:"medium",memoryOff:true});
  assert(!JSON.parse(readFileSync(file,"utf8")).rows[0].options);
  migrated.setOptions(draftId,{model:"new-model",mode:"plan",effort:null});
  writeFileSync(file,JSON.stringify(legacy));
  assert.equal(open().info(draftId).options?.model,"new-model");
});

test("draft menu groups only matching plain text and rejects stale deletes",async t=>{
  const {registry,drafts,open}=setup(t);
  const fresh=()=>registry.prepare(undefined,new Set(),true).draftId;
  const a=fresh(), b=fresh(), active=fresh();
  drafts.update("chat:"+a,"hello\nworld");
  drafts.update("chat:"+b,"hello\nworld");
  drafts.update("chat:"+active,"keep");
  const list=()=>registry.info(active).others!;
  assert.equal(list().length,1);
  const [group]=list();
  assert.equal(group.copies,2);
  assert.deepEqual(registry.info(group.id).others?.map(d=>d.id),[active]);
  assert.equal(group.preview,"hello world");
  assert.throws(()=>registry.discardOther(active,group,new Set([a])),/变化/);
  drafts.memoryOff("chat:"+b,true);
  assert.equal(list().length,2);
  drafts.memoryOff("chat:"+b,false);
  drafts.update("chat:"+a,"changed");
  assert.throws(()=>registry.discardOther(active,group,new Set()),/变化/);
  drafts.update("chat:"+a,"hello\nworld");
  registry.discardOther(active,list()[0],new Set());
  assert.deepEqual(open().info(active).others,[]);
  assert.equal(drafts.get("chat:"+active),"keep");
  assert(!drafts.hasContent("chat:"+b));
  assert(!drafts.hasContent("chat:"+a));
});

test("empty and settings-only drafts stay hidden, image and file drafts remain accessible",async t=>{
  const {registry,drafts}=setup(t);
  const fresh=()=>registry.prepare(undefined,new Set(),true).draftId;
  const active=fresh();
  fresh();
  registry.setOptions(fresh(),{mode:"plan",model:"",effort:"medium"});
  assert.deepEqual(registry.info(active).others,[]);
  for (const n of [1,2]) {
    drafts.update("chat:"+fresh(),"",[Uint8Array.of(n)]);
    await registry.attach(fresh(),async dir=>{writeFileSync(path.join(dir,"notes"),String(n));return ["notes"];});
  }
  assert.deepEqual(registry.info(active).others!.map(d=>d.preview).sort(),["notes","notes","图片","图片"]);
});
