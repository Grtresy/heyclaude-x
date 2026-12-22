import test from "node:test";
import assert from "node:assert/strict";
import { SessionReader, historyPages } from "../src/main/session-reader";
import { sessionLink, sessionLinks, parseSessionLink } from "../src/shared/session-links";
import type { ChatItem, SessionMeta } from "../src/shared/types";

const link = sessionLink("source-id", "local");
const items: ChatItem[] = [
  { kind:"user", id:"1", text:"first" },
  { kind:"assistant", id:"2", text:"answer" },
  { kind:"thinking", id:"3", text:"private" },
  { kind:"user", id:"4", text:"second", delivery:"delivered" },
  { kind:"user", id:"5", text:"cancelled", delivery:"cancelled" },
];
const meta: SessionMeta = { id:"source-id", connectionId:"local", title:"fixture", workspace:"/tmp", model:"mock", createdAt:1, updatedAt:1, archivedAt:2 };
const signal = new AbortController().signal;
function fixture(owner = "local") {
  const source = { meta: { ...meta, id:"other-id", connectionId:owner } };
  const target = { scope:"original", name:"fixture", meta:{ ...meta }, items: () => items };
  const state = { exists:true, allow:false, prompts:0, loads:0 };
  const reader = new SessionReader(() => {
    if (!state.exists) throw Error("deleted");
    return { ...target, items: () => { state.loads++; return target.items(); } };
  }, async () => { state.prompts++; return state.allow; });
  const read = async (cursor = 0) => JSON.parse(await reader.read(source, {link,cursor},signal));
  return { source, target, state, reader, read, grant: () => reader.grant(source,link,[link]) };
}
test("strict session addresses, unique standalone references only", () => {
  assert.deepEqual(parseSessionLink(link),{id:"source-id",owner:"local"});
  for (const value of [link+"#x",link+"&hostId=other",link+"/..","prefix "+link,link+"%20",null])
    assert.equal(parseSessionLink(value),undefined);
  assert.deepEqual(sessionLinks([link,link,link+"x y"].join("\n")),[link]);
  assert.deepEqual(historyPages(items),["User: second","User: first\nAssistant: answer"]);
});
test("archived history is lazy, paged, revocable and checked on every read", async () => {
  const f=fixture();
  f.reader.grant(f.source,link,[]);
  await assert.rejects(f.read(),/仅可/);
  f.grant();
  assert.equal(f.state.loads,0);
  const first = await f.read();
  assert.equal(first.next_cursor,1);
  assert.deepEqual((await f.read(1)).turns,["User: first\nAssistant: answer"]);
  assert.equal(f.state.loads,1);
  await assert.rejects(f.read(-1),/分页/);
  f.target.meta.sshTarget="changed";
  await assert.rejects(f.read(),/变化/);
  f.state.exists=false;
  await assert.rejects(f.read(),/deleted/);
  f.reader.revoke(f.source);
  await assert.rejects(f.read(),/仅可/);
});
test("cross-host read needs confirmation, cancellation and target changes win", async () => {
  const f=fixture("remote");
  f.grant();
  await assert.rejects(f.read(),/未允许/);
  assert.equal(f.state.loads,0);
  f.state.allow=true;
  const reading=f.read();
  f.reader.revoke(f.source);
  await assert.rejects(reading,/过期/);
  f.grant();
  await f.read();
  await f.read(1);
  assert.equal(f.state.prompts,3);
  f.target.scope="replaced";
  await assert.rejects(f.read(),/变化/);
  f.source.meta.taskId="task";
  await assert.rejects(f.read(),/仅可/);
});
test("long turns remain readable without breaking protocol limits", async () => {
  const f=fixture();
  f.target.items=()=>[{kind:"user",id:"long",text:"中".repeat(80000)}];
  f.grant();
  const result=await f.reader.read(f.source,{link,turn_limit:10},signal);
  assert.ok(Buffer.byteLength(result)<50*1024);
  assert.ok(JSON.parse(result).next_cursor>0);
});
