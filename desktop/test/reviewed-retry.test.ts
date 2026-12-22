import test from "node:test";
import assert from "node:assert/strict";
import {retryInput} from "../scripts/reviewed-retry";
test("a retry can select only present whole user quotes with an explicit state and review flag",()=>{
  const text="请在下周三之前整理材料。";
  const input={instructions:"original",role:"extract" as const,material:JSON.stringify({sources:[{role:"user",text,id:"s1"}]})};
  const r=retryInput(input);
  const pick={n:1,state:"requirement",review:true};
  const decode=(...picks:unknown[])=>r.decode(JSON.stringify({picks}));
  const event=JSON.parse(decode(pick)).events[0];
  assert.deepEqual(event,{text,state:"requirement",review:true,evidence:[{id:"s1",quote:text}]});
  assert.throws(()=>decode({...pick,n:2}));
  assert.throws(()=>decode({...pick,text:"伪造"}));
  assert.throws(()=>decode({...pick,state:"success"}));
  assert.throws(()=>decode(pick,pick));
  assert.equal(retryInput({...input,material:input.material.replace("user","assistant")}).input.instructions,"original");
});
