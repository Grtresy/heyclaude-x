import assert from "node:assert/strict";
import { test } from "node:test";
import type { Atom } from "../src/main/custom/memory/v2/contracts";
import { extractInput, validateExtraction } from "../src/main/custom/memory/v2/extract";
import { recallQuery } from "../src/main/custom/memory/v2/recall-query";
import { prepareRelevance } from "../src/main/custom/memory/knowledge";

const user=(text:string):Atom=>({
  id:"only-local",role:"user",text,bytes:Buffer.byteLength(text),digest:"fixture",at:1,
  origin:{kind:"session",session:"local",key:"local",turn:"local",message:"local"},
});

test("M2 format changes keep source content out of the instructions",()=>{
  const line="松树下第三张桌子留空。";
  for(const text of [line,line+"东门还在修。",line.repeat(40)]){
    const input=extractInput([user(text)]);
    const data=JSON.parse(input.material);
    assert.equal(data.sources[0].text,text);
    assert(!input.instructions.includes(line));
    assert(!input.instructions.includes("only-local"));
    assert.equal(!!data.parts,text===line+"东门还在修。");
    assert.throws(()=>validateExtraction('{"quotes":[{"id":"s2","part":0,"state":"observation"}]}',[user(text)]));
  }
});

test("M4 each lookup owns its identifiers and its relevance scores",()=>{
  const first=recallQuery("查一下 ＭＸ－４２ 的安排");
  const second=recallQuery("查一下 MX-24 的安排");
  const passage="MX-42 的安排在这里。";
  assert(first.match(passage)>0);
  assert.equal(second.match(passage),0);
  assert.equal(second.topic(passage),0);
  assert.equal(first.match("MX-420 的安排"),0);
  assert(first.topic(passage)>0);
  assert.equal(prepareRelevance(" ").score(passage),0);
  assert(prepareRelevance("归还").score("请把借来的东西还给管理员。")>0);
});

test("M4 a date or a generic handoff must not replace an explicit reference",()=>{
  assert(recallQuery("继续吧").resume);
  const specific=recallQuery("继续看看 MX-42，3月5日的记录");
  assert(!specific.resume);
  assert(!specific.day);
  assert(!specific.proposal);
  assert(recallQuery("3月5日的记录").day);
});
