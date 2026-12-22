import test from "node:test";
import assert from "node:assert/strict";
import {dateCases,datePacket} from "./dates";

test("M4 merged messages keep separate dates in the originals and no single timestamp on the summary",async()=>{
  for(const [i,row] of dateCases.entries()){
    for(const full of [false,true]){
      const {contextV1:{memoryV2},expected}=await datePacket(i,full);
      assert.equal(memoryV2.items[0].kind,"topic");
      assert.equal(memoryV2.partial,true);
      assert.equal(expected,full?row[5]:"unknown");
      assert.equal(memoryV2.items.filter(r=>r.kind==="source"&&r.asOf).length,full?2:0);
    }
  }
});
