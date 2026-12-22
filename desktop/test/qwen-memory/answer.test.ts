import test from "node:test";
import assert from "node:assert/strict";
import {readFailure} from "./answer";

test("synthetic read failures distinguish the limit from unavailable and changed evidence",()=>{
  for(const code of ["budget_exhausted","unavailable","source_changed"]){
    assert.equal(readFailure({isError:true,text:JSON.stringify({code,message:"合成材料"})}),code);
    assert.equal(readFailure({text:JSON.stringify({code})}),undefined);
  }
});
test("diagnostic counters never echo arbitrary error payloads",()=>{
  for(const text of ["", "合成原因", "null", '{"code":["unavailable"]}', '{"code":"budget_exhausted 细节"}']){
    assert.equal(readFailure({text,isError:true}),"other");
  }
});
