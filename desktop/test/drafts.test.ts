// Issue #20: per-session composer drafts, kept in one owner-only file on this computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { DRAFT_MAX_CHARS, DRAFT_MAX_SESSIONS, DraftStore } from "../src/main/drafts";

async function folder() { return mkdtemp(path.join(os.tmpdir(), "heyclaude-drafts-")); }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("drafts are written once per burst of typing, owner-only, and read back after a restart", async () => {
  const dir = await folder();
  try {
    const file = path.join(dir, "drafts.json");
    const store = new DraftStore({ file, delayMs: 30 });
    store.set("session-a", "第一");
    store.set("session-a", "第一句");
    store.set("session-b", "另一个会话");
    assert.equal(store.get("session-a"), "第一句");
    await assert.rejects(stat(file), /ENOENT/, "nothing is written before the delay");
    await wait(80);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    const again = new DraftStore({ file });
    assert.equal(again.get("session-a"), "第一句");
    assert.equal(again.get("session-b"), "另一个会话");
    assert.equal(again.get("missing"), "");
    // No temporary files are left beside it (atomic replace).
    assert.deepEqual((await readdir(dir)).sort(), ["drafts.json"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sending (an empty draft), deleting and flushing; a new session's draft follows its server ID", async () => {
  const writes: string[] = [];
  const dir = await folder();
  try {
    const store = new DraftStore({ file: path.join(dir, "drafts.json"), delayMs: 10_000, write: (_file, data) => { writes.push(data); } });
    store.set("local-1", "还没连上时输入的");
    store.rename("local-1", "server-1");
    assert.equal(store.get("local-1"), "");
    assert.equal(store.get("server-1"), "还没连上时输入的");
    store.flush();
    assert.equal(writes.length, 1, "flush writes at once (window hidden or closed, quitting)");
    store.flush();
    assert.equal(writes.length, 1, "nothing changed, nothing written");
    store.set("server-1", "   ");
    assert.equal(store.get("server-1"), "", "a blank box removes the draft");
    store.set("other", "保留");
    store.delete("other");
    store.flush();
    assert.deepEqual(JSON.parse(writes.at(-1)!), { drafts: {} });
    store.set("", "ignored"); store.set("x", 42 as unknown as string);
    store.flush();
    assert.equal(writes.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("draft size and count are capped; a failed write keeps the drafts and tries again", async () => {
  const dir = await folder();
  try {
    let fail = true;
    const writes: string[] = [];
    const store = new DraftStore({ file: path.join(dir, "drafts.json"), delayMs: 10_000, write: (_f, data) => { if (fail) throw new Error("ENOSPC"); writes.push(data); } });
    store.set("big", "字".repeat(DRAFT_MAX_CHARS));
    assert.throws(()=>store.set("big","大".repeat(DRAFT_MAX_CHARS+1)),/过长/);
    assert.equal(store.get("big")[0],"字");
    assert.equal(store.get("big").length, DRAFT_MAX_CHARS);
    for (let i = 0; i < DRAFT_MAX_SESSIONS + 5; i++) store.set(`s${i}`, `草稿 ${i}`);
    assert.equal(store.get("s0"), "", "the oldest are dropped");
    assert.equal(store.get(`s${DRAFT_MAX_SESSIONS + 4}`), `草稿 ${DRAFT_MAX_SESSIONS + 4}`);
    store.flush();
    assert.equal(writes.length, 0);
    fail = false;
    store.flush();
    assert.equal(writes.length, 1, "retried after the failure");
    assert.equal(Object.keys(JSON.parse(writes[0]).drafts).length, DRAFT_MAX_SESSIONS);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an unreadable drafts file is set aside, not overwritten silently", async () => {
  const dir = await folder();
  try {
    const file = path.join(dir, "drafts.json");
    await writeFile(file, "{ not json", { mode: 0o600 });
    const store = new DraftStore({ file, delayMs: 10 });
    assert.equal(store.get("any"), "");
    const names = await readdir(dir);
    assert.ok(names.some((n) => n.startsWith("drafts.json.corrupt-")), names.join(","));
    store.set("a", "新草稿");
    store.flush();
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).drafts.a.text, "新草稿");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("issue #83: a draft keeps its images in an owner-only file; sending or removing them deletes it; the oldest sets go first", async () => {
  const dir = await folder();
  try {
    const file = path.join(dir, "drafts.json");
    const store = new DraftStore({ file, delayMs: 10_000 });
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    store.setImages("start", [png]);
    assert.equal(store.get("start"), "", "images alone make a draft");
    store.set("start", "看这张图");
    store.flush();
    const images = path.join(dir, "draft-images");
    const [name] = await readdir(images);
    assert.equal((await stat(path.join(images, name))).mode & 0o777, 0o600);
    const again = new DraftStore({ file });
    assert.equal(again.get("start"), "看这张图");
    assert.deepEqual(again.getImages("start").map(b => [...b]), [[...png]]);
    // Clearing the text keeps the images; removing them then removes the draft and the file.
    again.set("start", "");
    assert.equal(again.getImages("start").length, 1);
    again.setImages("start", []);
    again.flush();
    assert.deepEqual(await readdir(images), []);
    assert.equal(new DraftStore({ file }).getImages("start").length, 0);
    // A new session's draft moves to its server ID with its images.
    again.setImages("local-1", [png]);
    again.rename("local-1", "server-1");
    assert.equal(again.getImages("server-1").length, 1);
    assert.throws(() => again.setImages("x", [png, png, png, png, png]), /上限/);
    // Only the latest sets of images are kept.
    for (let i = 0; i < 25; i++) again.setImages(`s-${i}`, [png]);
    assert.equal(again.getImages("server-1").length, 0);
    assert.equal(again.getImages("s-24").length, 1);
    assert.equal((await readdir(images)).length, 20);
    // A file the list never recorded is removed on the next start.
    await writeFile(path.join(images, "0".repeat(32) + ".json"), "{}");
    again.flush();
    new DraftStore({ file });
    assert.equal((await readdir(images)).length, 20);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Code memory opt-out follows its draft across edits, attachments, move and restart",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  store.memoryOff("project-code:xyz",true);
  store.set("project-code:xyz","私人备忘");
  store.setImages("project-code:xyz",[Uint8Array.of(1,2)]);
  store.rename("project-code:xyz","project-code:other");
  store.flush();
  const again=new DraftStore({file});
  assert(again.memoryOff("project-code:other"));
  assert(!again.memoryOff("project-code:xyz"));
  assert.equal(again.get("project-code:other"),"私人备忘");
  again.memoryOff("project-code:other",false);
  assert(!new DraftStore({file}).memoryOff("project-code:other"));
});

test("an interrupted replacement never pairs the previous text with a different image",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json");
  const original=new DraftStore({file});
  original.set("id","初稿");
  original.setImages("id",[Uint8Array.of(1)]);
  original.flushChecked();
  for(const next of [[Uint8Array.of(2)],[]]) {
    const broken=new DraftStore({file,write(){throw Error("磁盘已满");}});
    broken.setImages("id",next);
    broken.set("id","改稿");
    assert.throws(()=>broken.flushChecked());
    const recovered=new DraftStore({file});
    assert.equal(recovered.get("id"),"初稿");
    assert.deepEqual(recovered.getImages("id").map(b=>[...b]),[[1]]);
  }
  const saved=new DraftStore({file});
  saved.setImages("id",[Uint8Array.of(3)]);
  saved.set("id","第三稿");
  saved.flushChecked();
  const recovered=new DraftStore({file});
  assert.equal(recovered.get("id"),"第三稿");
  assert.deepEqual(recovered.getImages("id").map(b=>[...b]),[[3]]);
  assert.equal((await readdir(path.join(dir,"draft-images"))).length,1);
});

test("resume admission, cancellation, cycling a concurrent picture draft, scoped restart and deletion",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  const id="s",scope="A",image=Uint8Array.of(1);
  const fail=store.reserveReply(id,scope,"发出时的输入",[image]);
  assert.equal(store.openReply(id,scope,true).images.length,0);
  store.set(id,"后来写的正文");
  store.setImages(id,[Uint8Array.of(2)]);
  assert(fail(false));
  assert(!fail(true));
  store.flushChecked();
  const again=new DraftStore({file});
  assert(!again.openReply(id,"B").additional);
  const current=again.openReply(id,scope);
  assert.equal(current.text,"后来写的正文");
  assert(current.additional&&!current.recovered);
  const other=again.openReply(id,scope,true);
  assert.equal(other.text,"发出时的输入");
  assert.deepEqual(other.images,[image]);
  assert.deepEqual(again.openReply(id,scope,true).images,[Uint8Array.of(2)]);
  const accepted=again.reserveReply(id,scope,"后来写的正文",[Uint8Array.of(2)]);
  accepted(true);
  const recovered=new DraftStore({file}).openReply(id,scope);
  assert(recovered.recovered&&!recovered.additional);
  assert.equal(recovered.text,"发出时的输入");
  const last=new DraftStore({file});
  const late=last.reserveReply(id,scope,"待取消",[image]);
  last.forgetReplies(id);
  last.flushChecked();
  assert(!late(false));
  assert.deepEqual(new DraftStore({file}).openReply(id,scope).images,[]);
});

test("at the picture cap a pending reply cannot lose its bytes to a later draft",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new DraftStore({file:path.join(dir,"drafts.json")});
  const finish=store.reserveReply("s","A","先写的",[Uint8Array.of(9)]);
  for(let i=0;i<24;i++)store.setImages("doc"+i,[Uint8Array.of(i)]);
  finish(false);
  assert.deepEqual(store.openReply("s","A").images,[Uint8Array.of(9)]);
});

test("Code holds only a summary in the sidebar until opened; endpoint changes, drafts and restart keep their boundaries",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  const scope="A/server/one",id="code-draft",image=Uint8Array.of(1,2);
  const start={workspace:dir,options:{model:"",effort:null,mode:"bypass" as const,memoryOff:true}};
  store.set(id,"代码问题");
  store.setImages(id,[image]);
  const key=store.reserveCode(scope,start,"代码问题",[image],id);
  assert(!store.get(id));
  assert(!store.listCode(scope).length);
  assert.throws(()=>store.openCode(key,id));
  const disk=await readFile(file,"utf8");
  assert(!disk.includes(scope));
  assert(!disk.includes("bypass"));
  const next=new DraftStore({file});
  assert.equal(next.listCode(scope)[0].options.mode,"ask");
  assert.equal(next.listCode(scope)[0].title,"代码问题");
  assert(!next.listCode("A/server/two").length);
  next.set(id,"后写的任务");next.setImages(id,[Uint8Array.of(3)]);
  next.openCode(key,id);
  assert.deepEqual(next.snapshot(id),{text:"代码问题",images:[image]});
  assert(next.memoryOff(id));
  const again=new DraftStore({file});
  const [later]=again.listCode(scope);
  assert.equal(later.title,"后写的任务");
  assert.deepEqual(again.snapshot(later.key).images,[Uint8Array.of(3)]);
  again.finishCode(later.key);
  assert(!new DraftStore({file}).listCode(scope).length);
});
test("a queued Code start preserves an independently typed follow-up after restart",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  const key=store.reserveCode("A",{workspace:dir,options:{model:"",mode:"plan",effort:null}},"排队中",[]);
  store.parkCode(key,"session");
  store.set("session","我还在写");
  store.setImages("session",[Uint8Array.of(2)]);
  store.flushChecked();
  const loaded=new DraftStore({file});
  assert.deepEqual(loaded.listCode("A").map(d=>d.title).sort(),["我还在写","排队中"].sort());
  assert.equal(loaded.get("session"),"");
  assert.equal(new DraftStore({file}).listCode("A").length,2);
});

test("an interrupted Code launch opens readably on a full disk, then retries the manifest",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {writePrivateAtomic,takeStateWarnings}=await import("../src/main/state-files");
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  const first=store.reserveCode("A",{workspace:dir,options:{model:"",mode:"plan",effort:null}},"first",[]);
  store.parkCode(first,"queued");
  store.set("queued","follow");
  store.setImages("queued",[Uint8Array.of(3)]);
  store.flushChecked();
  let fail=true;
  const before=await readFile(file,"utf8");
  const restored=new DraftStore({file,write:(name,text)=>{
    if(fail)throw Error("ENOSPC");writePrivateAtomic(name,text);
  }});
  assert(takeStateWarnings().some(w=>w.includes("草稿")&&w.includes("内存")));
  assert.equal(restored.listCode("A").length,2);
  assert.equal(await readFile(file,"utf8"),before);
  assert.throws(()=>restored.flushChecked(),/磁盘/);
  fail=false;
  restored.flushChecked();
  const next=new DraftStore({file});
  assert.equal(next.listCode("A").length,2);
  assert.deepEqual(next.snapshot(next.listCode("A").find(d=>d.title==="follow")!.key).images,[Uint8Array.of(3)]);
});
test("a full set of protected drafts never silently evicts the newly edited image or text",async t=>{
  const {DRAFT_MAX_IMAGE_SETS}=await import("../src/main/drafts");
  for(const pictures of [true,false]){
    const dir=await folder();
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
    const images=pictures?[Uint8Array.of(9)]:[];
    const limit=pictures?DRAFT_MAX_IMAGE_SETS:DRAFT_MAX_SESSIONS;
    for(let i=0;i<limit-2;i++)store.reserveReply("draft"+i,"A","kept"+i,images)(false);
    const first=store.reserveCode("A",{workspace:dir,options:{model:"",mode:"ask",effort:null}},"first",images);
    store.parkCode(first,"queued");
    store.set("queued","follow");
    store.setImages("queued",images);
    store.unparkCode(first);
    if(pictures){
      store.set("new","original");
      assert.throws(()=>store.setImages("new",images),/待取回|已满/);
      assert.equal((await readdir(path.join(dir,"draft-images"))).length,limit);
      assert.equal(store.get("new"),"original");
    }else assert.throws(()=>store.set("new","not saved"),/待取回|已满/);
    store.finishCode(first);
    store.set("new","ready");
    store.setImages("new",images);
    store.flushChecked();
    assert.deepEqual(new DraftStore({file}).snapshot("new"),{text:"ready",images});
  }
});

test("editor identity follows rename and cancelled Code, never resurrecting a consumed or deleted draft",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json");
  for(const prefilled of [true,false]){
    const store=new DraftStore({file});
    const image=Uint8Array.of(7);
    const key=store.reserveCode("A",{workspace:dir,options:{mode:"plan",model:"",effort:null}},"first",[]);
    const writer=store.edit("opening");
    store.followEditors("opening","server");
    store.parkCode(key,"server");
    if(prefilled)store.writeEditor(writer,"old",[image]);
    store.unparkCode(key);
    store.writeEditor(writer,"latest",prefilled?undefined:[image]);
    assert(!store.hasContent("server"));
    const [follow]=store.listCode("A").filter(e=>e.title==="latest");
    assert.deepEqual(new DraftStore({file}).snapshot(follow.key),{text:"latest",images:[image]});
    store.openCode(follow.key,"destination");
    store.writeEditor(writer,"too late");
    assert(!store.hasContent(follow.key));
    store.finishCode(key);
    store.delete("destination");
    const deleted=store.edit("session");
    store.dropEditors("session");
    store.writeEditor(deleted,"late",[image]);
    assert(!store.hasContent("session"));
    store.flushChecked();
  }
});

test("an unreadable first attachment does not block a later valid reply or destroy the original",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  store.reserveReply("s","A","first",[Uint8Array.of(2)])(false);
  const [name]=await readdir(path.join(dir,"draft-images"));
  const image=path.join(dir,"draft-images",name);
  const original=await readFile(image);
  store.reserveReply("s","A","second",[Uint8Array.of(4)])(false);
  await writeFile(image,"broken");
  const restored=store.openReply("s","A");
  assert.equal(restored.text,"second");
  assert(restored.additional&&restored.recovered);
  assert.throws(()=>store.openReply("s","A",true),/图片/);
  assert.equal(store.snapshot("s").text,"second");
  await writeFile(image,original);
  const first=store.openReply("s","A",true);
  assert.equal(first.text,"first");
  assert.deepEqual(first.images,[Uint8Array.of(2)]);
});

test("a pre-saved Code follow-up and existing stored side copies keep their opt-out after opening and restarting",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const old of [true,false]){
    const file=path.join(dir,String(old)+".json");
    const store=new DraftStore({file});
    const first=store.reserveCode("A",{workspace:dir,options:{model:"",mode:"ask",effort:null,memoryOff:true}},"original",[]);
    store.parkCode(first,"early");
    store.set("early","follow");
    store.setImages("early",[Uint8Array.of(2)]);
    store.flushChecked();
    store.unparkCode(first);
    const key=store.listCode("A").find(x=>x.title==="follow")!.key;
    if(old){
      const data=JSON.parse(await readFile(file,"utf8"));
      delete data.drafts[key].memoryOff;
      await writeFile(file,JSON.stringify(data));
    }else assert(store.memoryOff(key));
    const reopen=new DraftStore({file});
    reopen.openCode(key,"destination");
    assert(reopen.memoryOff("destination"));
    const next=new DraftStore({file});
    assert(next.memoryOff("destination"));
    assert.equal(next.get("destination"),"follow");
    assert.equal(next.getImages("destination").length,1);
  }
});

test("an unreadable image-only Code target can never be overwritten as an empty folder",async t=>{
  const {rename}=await import("node:fs/promises");
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
  store.update("folder","",[Uint8Array.of(9)]);
  store.update("unbound","new");
  const images=path.join(dir,"draft-images"),[image]=await readdir(images);
  const original=path.join(images,image);
  await rename(original,original+".missing");
  assert.throws(()=>store.snapshot("folder"));
  assert.equal(store.moveIntoEmpty("unbound","folder"),"conflict");
  await rename(original+".missing",original);
  const failing=new DraftStore({file,write(){throw Error("ENOSPC");}});
  assert.throws(()=>failing.moveIntoEmpty("unbound","other"));
  assert.equal(failing.get("unbound"),"new");
  const fresh=new DraftStore({file});
  assert.deepEqual(fresh.snapshot("folder"),{text:"",images:[Uint8Array.of(9)]});
  assert.equal(fresh.get("unbound"),"new");
});

test("a full queue protects Chat's first image and text, even before any transcript exists",async t=>{
  const {DRAFT_MAX_IMAGE_SETS}=await import("../src/main/drafts");
  for(const [images,room] of [[true,1],[true,0],[false,0]] as const){
    const dir=await folder();
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const file=path.join(dir,"drafts.json"),s=new DraftStore({file});
    const held=(images?DRAFT_MAX_IMAGE_SETS:DRAFT_MAX_SESSIONS)-room-1;
    const pics=images?[Buffer.from([1,2,3])]:[];
    for(let i=0;i<held;i++)s.reserveReply("x"+i,"A","reserved"+i,pics)(false);
    const text=images?"":"do not lose";
    s.reserveChat("a",text,pics);
    assert.throws(()=>s.reserveChat("a","x".repeat(DRAFT_MAX_CHARS+1),[]),/完整/);
    const save=()=>s.update("later","next",pics);
    if(room)save();else assert.throws(save,/已满/);
    const reopened=new DraftStore({file});
    assert.equal(reopened.get("chat:a"),text);
    assert.deepEqual(reopened.getImages("chat:a",true),pics);
    assert.equal(reopened.get("later"),room?"next":"");
    reopened.reserveChat("a","revised",pics);
    reopened.delete("chat:a");
    reopened.confirmDeletion();
    reopened.update("later","next",pics);
    assert.equal(new DraftStore({file}).get("later"),"next");
  }
});

test("an explicit discarded Code start reports failed persistence and a later retry is durable",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {writePrivateAtomic}=await import("../src/main/state-files");
  const file=path.join(dir,"drafts.json");
  let full=false;
  const store=new DraftStore({file,write:(name,text)=>{
    if(full)throw Error("ENOSPC");writePrivateAtomic(name,text);
  }});
  const key=store.reserveCode("A",{workspace:dir,options:{model:"",mode:"ask",effort:null}},"test",[]);
  full=true;
  store.finishCode(key);
  assert.throws(()=>store.confirmDeletion(),/重启/);
  assert.equal(store.listCode("A").length,0);
  assert.equal(new DraftStore({file}).listCode("A").length,1);
  full=false;
  store.confirmDeletion();
  assert.equal(new DraftStore({file}).listCode("A").length,0);
});

test("one unreadable composer can be preserved, edited beside, and recovered after repair or restart",async t=>{
  for(const welcome of [true,false]){
    const dir=await folder();
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const file=path.join(dir,"drafts.json"),store=new DraftStore({file});
    const id=welcome?"code:workspace":"session",image=Uint8Array.of(1,2);
    store.update(id,"damaged",[image]);
    if(welcome)store.memoryOff(id,true);
    const [name]=await readdir(path.join(dir,"draft-images"));
    const source=path.join(dir,"draft-images",name),saved=await readFile(source);
    await writeFile(source,"fault");
    assert.throws(()=>store.openReply(id,"A",false,welcome),/图片/);
    const empty=store.openReply(id,"A","fresh",welcome);
    assert(empty.additional&&!empty.text&&!empty.images.length);
    assert.equal(!!empty.memoryOff,welcome);
    assert(!store.openReply(id,"B",false,welcome).additional);
    store.update(id,"independent",[Uint8Array.of(3)]);
    const restart=new DraftStore({file});
    assert.equal(restart.openReply(id,"A",false,welcome).text,"independent");
    await writeFile(source,saved);
    const old=restart.openReply(id,"A",true,welcome);
    assert.equal(old.text,"damaged");
    assert.deepEqual(old.images,[image]);
    assert.equal(restart.openReply(id,"A",true,welcome).text,"independent");
  }
});

test("a transient read failure must leave the draft manifest and every image available to the next startup",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),images=path.join(dir,"draft-images");
  const original=new DraftStore({file});
  original.update("chat:new","文本",[Uint8Array.of(8,9)]);
  const before=await readFile(file),names=await readdir(images);
  const read=fs.readFileSync;
  const failing=t.mock.method(fs,"readFileSync",((p:fs.PathOrFileDescriptor,...args:unknown[])=>{
    if(p===file)throw Object.assign(Error("EIO"),{code:"EIO"});
    return Reflect.apply(read,fs,[p,...args]);
  }) as typeof read);
  const broken=new DraftStore({file});
  assert.throws(()=>broken.update("other","新输入"),/未能确认/);
  failing.mock.restore();
  assert.deepEqual(await readFile(file),before);
  assert.deepEqual(await readdir(images),names);
  assert.deepEqual(new DraftStore({file}).snapshot("chat:new"),{text:"文本",images:[Uint8Array.of(8,9)]});
});

test("a backup with unknown contents still protects its images after a new manifest, independent of current deletes",async t=>{
  for(const kind of ["corrupt","unreadable"]){
    const dir=await folder();
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const file=path.join(dir,"drafts.json"),images=path.join(dir,"draft-images");
    new DraftStore({file}).update("chat:first","初稿",[Uint8Array.of(6)]);
    const names=await readdir(images),read=fs.readFileSync;
    if(kind==="corrupt")await writeFile(file,"{broken");
    const failing=t.mock.method(fs,"readFileSync",((p:fs.PathOrFileDescriptor,...args:unknown[])=>{
      if(kind==="unreadable"&&p===file)throw Object.assign(Error("EACCES"),{code:"EACCES"});
      return Reflect.apply(read,fs,[p,...args]);
    }) as typeof read);
    const replacement=new DraftStore({file});
    failing.mock.restore();
    assert((await readdir(dir)).some(n=>n.startsWith("drafts.json."+kind+"-")));
    replacement.update("other","新稿",[Uint8Array.of(7)]);
    const again=new DraftStore({file});
    assert.equal(again.snapshot("other").images.length,1);
    again.delete("other");again.flushChecked();
    new DraftStore({file});
    assert.deepEqual(await readdir(images),names);
  }
});

test("a malformed row cannot authorize cleanup of its image or hide other intact drafts",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),images=path.join(dir,"draft-images");
  const first=new DraftStore({file});
  first.update("one","完整");
  first.update("two","另一份",[Uint8Array.of(4)]);
  const names=await readdir(images);
  const data=JSON.parse(await readFile(file,"utf8"));
  data.drafts.two.at=null;
  await writeFile(file,JSON.stringify(data));
  const partial=new DraftStore({file});
  assert.equal(partial.get("one"),"完整");
  assert.deepEqual(partial.snapshot("two"),{text:"",images:[]});
  partial.update("new","补充");
  const retained=[{id:"two",entry:data.drafts.two}];
  assert.deepEqual(JSON.parse(await readFile(file,"utf8")).unreadable,retained);
  new DraftStore({file}).update("two","新内容");
  assert.deepEqual(JSON.parse(await readFile(file,"utf8")).unreadable,retained);
  new DraftStore({file});
  assert.deepEqual(await readdir(images),names);
});

test("one over-limit edit cannot publish an incomplete character or a different attachment",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),s=new DraftStore({file});
  const images=[Uint8Array.of(9)],edit=s.edit("chat:a");
  const text="好".repeat(DRAFT_MAX_CHARS-2)+"🌍";
  s.writeEditor(edit,text,images);
  const before=await readFile(file),next="好".repeat(DRAFT_MAX_CHARS-1)+"🌍尾";
  assert.throws(()=>s.writeEditor(edit,next,[Uint8Array.of(4)]),/过长/);
  assert.throws(()=>s.update("chat:a",next,[]),/过长/);
  assert.deepEqual(s.snapshot("chat:a"),{text,images});
  s.flushChecked();
  assert.deepEqual(await readFile(file),before);
  assert.deepEqual(new DraftStore({file}).snapshot("chat:a"),{text,images});
});

test("next replies are durable even before a close callback, scoped to the stable ID and destination",async t=>{
  const dir=await folder(),file=path.join(dir,"drafts.json");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new DraftStore({file});
  const image=Uint8Array.of(5,9);
  store.update("server","  编辑中  ",[image]);
  const first=store.reserveNext("server","local","A","  编辑中  ",[image]);
  first.optOut();
  const second=store.reserveNext("server","local","A","后来的",[]);
  assert(!store.openReply("server","A",false,false,"local").additional);
  assert(!store.hasContent("server"));
  assert.equal((await readdir(path.join(dir,"draft-images"))).length,1);
  // Simulate the process dying before the close handler can unpark either item.
  const again=new DraftStore({file});
  assert(!again.openReply("renamed","B",false,false,"local").recovered);
  assert(!again.openReply("renamed","A",false,false,"another").recovered);
  const recovered=again.openReply("renamed","A",false,false,"local");
  assert.deepEqual([recovered.text,recovered.images,recovered.memoryOff,recovered.additional],["  编辑中  ",[image],true,true]);
  const other=again.openReply("renamed","A",true,false,"local");
  assert.equal(other.text,"后来的");
  assert(other.additional);
  again.forgetReplies("local");
  again.forgetReplies("renamed");
  again.delete("renamed");
  again.confirmDeletion();
  assert(!new DraftStore({file}).openReply("renamed","A",false,false,"local").recovered);
  assert.notEqual(first.key,second.key);
});

test("the last editor slot survives pressure from both Code recoveries and queued replies",async t=>{
  const dir=await folder(),file=path.join(dir,"drafts.json");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new DraftStore({file});
  for(let i=0;i<18;i++)store.update("project-code:"+i,"",[Uint8Array.of(i)]);
  store.update("server","",[Uint8Array.of(18)]);
  const first=store.reserveNext("server","local","A","",[Uint8Array.of(18)]);
  store.update("server","仍在编辑",[Uint8Array.of(19)]);
  assert.throws(()=>store.reserveNext("server","local","A","仍在编辑",[Uint8Array.of(19)]),/先处理/);
  assert(first.keep());
  const again=new DraftStore({file});
  assert.deepEqual(again.snapshot("server"),{text:"仍在编辑",images:[Uint8Array.of(19)]});
  assert.deepEqual(again.openReply("server","A",true,false,"local").images,[Uint8Array.of(18)]);
  for(let i=0;i<18;i++)assert.deepEqual(again.getImages("project-code:"+i),[Buffer.from([i])]);
});

test("next admission rolls the same editor back on a manifest write error",async t=>{
  const dir=await folder(),file=path.join(dir,"drafts.json");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let fail=false;
  const store=new DraftStore({file,write:(name,data)=>{if(fail)throw Error("EIO");fs.writeFileSync(name,data);}});
  const image=Uint8Array.of(7);
  store.update("s","未发",[image]);
  fail=true;
  assert.throws(()=>store.reserveNext("s","local","A","未发",[image]),/磁盘/);
  assert.deepEqual(store.snapshot("s"),{text:"未发",images:[image]});
  fail=false;
  store.flushChecked();
  const again=new DraftStore({file});
  assert.deepEqual(again.snapshot("s"),store.snapshot("s"));
  assert(!again.openReply("s","A",false,false,"local").additional);
  const copy=again.reserveNext("s","local","A","未发",[image]);
  copy.drop();
  assert(!copy.keep());
  assert(!new DraftStore({file}).openReply("s","A",false,false,"local").recovered);
});

test("a continuation preserves the destination draft and its attachments across restart",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json"),key="code:target";
  const store=new DraftStore({file});
  store.update("chat:source","原有草稿",[Uint8Array.of(5)]);
  store.savePreferences("chat:source",{mode:"plan",model:"chosen",effort:"high",memoryOff:true});
  assert.equal(store.moveIntoEmpty("chat:source",key,dir),"moved");
  const link="heyclaude://sessions/old-session?hostId=local";
  store.beginContinuation(key,link,false,dir);
  const again=new DraftStore({file});
  assert.deepEqual(again.folderDrafts(()=>"code:other"),[]);
  assert.deepEqual(again.folderDrafts(()=>key),[dir]);
  const current=again.openReply(key,"welcome",false,true);
  assert(current.additional&&current.memoryOff);
  assert.equal(current.text,link);
  assert.deepEqual(current.images,[]);
  const original=again.openReply(key,"welcome",true,true);
  assert.equal(original.text,"原有草稿");
  assert.deepEqual(original.images,[Uint8Array.of(5)]);
  assert.deepEqual(again.preferences(key),{mode:"plan",model:"chosen",effort:"high",memoryOff:true});
  assert.equal(again.openReply(key,"welcome",true,true).text,link);
});

test("a failed continuation cannot replace or detach the destination draft",async t=>{
  const dir=await folder();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"drafts.json");
  const key="project-code:destination";
  const original=new DraftStore({file});
  original.update(key,"目标草稿",[Uint8Array.of(9)]);
  const store=new DraftStore({file,write(){throw Error("full");}});
  assert.throws(()=>store.beginContinuation(key,"link",true));
  assert.deepEqual(store.snapshot(key),original.snapshot(key));
  assert.equal(store.openReply(key,"welcome",false,true).additional,false);
  assert.deepEqual(new DraftStore({file}).snapshot(key),original.snapshot(key));
});
