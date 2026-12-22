import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bodySnippet, searchQuery, searchRows, type SearchJob } from "../src/main/session-search";

test("literal body matches use the newest message and preserve Unicode around the hit", () => {
  assert.equal(searchQuery("   \n "), "");
  assert.equal(searchQuery(42), "");
  assert.equal(searchQuery("a".repeat(129)), "");
  assert.deepEqual(bodySnippet([
    {id:"a",kind:"user",text:"旧 A+B 正文"},
    {id:"b",kind:"assistant",text:"新 a+b\n  正文"},
    {id:"c",kind:"thinking",text:"隐藏 A+B 正文"},
    {id:"",kind:"user",text:"缺少 ID A+B 正文"},
  ], searchQuery(" A+B  正文 ")), {messageId:"b",snippet:"新 a+b 正文"});
  assert.equal(bodySnippet([{id:"a",kind:"assistant",text:"aaaaab"}], "a+b"), null);
  const text = "开头😀" + "前".repeat(41) + "命中" + "后".repeat(53) + "😀结尾";
  const excerpt = bodySnippet([{id:"a",kind:"user",text}], "命中");
  assert.equal(excerpt?.snippet, "…" + text.slice(2,-2) + "…");
});

test("disk search checks ownership, ignores corrupt files and never falls back on live misses", t => {
  const directory = mkdtempSync(path.join(tmpdir(), "hcx-search-"));
  t.after(() => rmSync(directory, {recursive:true,force:true}));
  const job: SearchJob = {directory,owner:"local",identity:"ws://localhost",query:"正文",rows:[]};
  for (const id of ["bad-file","other-id","new-host","live-row","tool-row","valid-id"]) {
    job.rows.push({id,title:"标题",live:id==="live-row"?null:undefined});
    const file = path.join(directory, id+".json");
    writeFileSync(file,id==="bad-file"?"{":JSON.stringify({
      meta:{id,connectionId:id==="other-id"?"other":"local"},
      resume:{serverUrl:id==="new-host"?"ws://other":job.identity,secret:"正文"},
      items:[id==="tool-row"?{kind:"tool",result:"正文"}:{kind:"user",id:"user-1",text:"匹配正文"}],
    }));
  }
  assert.deepEqual(searchRows(job),[{id:"valid-id",title:"标题",messageId:"user-1",snippet:"匹配正文"}]);
  job.rows = Array.from({length:50},(_,i)=>({id:String(i),title:"标题",live:{messageId:"test",snippet:"正文"}}));
  assert.deepEqual(searchRows(job).map(h=>h.id),job.rows.slice(0,30).map(r=>r.id));
});
