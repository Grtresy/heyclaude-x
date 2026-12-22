/** Post-grading diagnostics only. These are new answers and never replace a scored response. */
import assert from "node:assert/strict";
import {answerShot} from "./answer";
import {goldPacket,type Project} from "./cases";
import {shuffle,type Work,type Write} from "./experiment";

// A question ID selects a pre-existing question. Neither the ID, a grader's
// explanation nor the choice of evidence is appended to the message.
export function directProbes(bank:Project[],ids:string[],write:Write,probe:"application"|"minimal"="application"):Work[] {
  const wanted=new Set(ids);
  assert(wanted.size>0&&wanted.size===ids.length&&!wanted.has(""));
  const jobs:Work[]=[];
  for(const p of bank){
    // Include extra material only for a single, immutable, fully authorized
    // synthetic snapshot. Never take the union of different versions or scopes.
    assert(p.sources.every(s=>s.kind==="file"||s.kind==="session"&&!s.failedTool));
    assert(new Set(p.sources.filter(s=>s.kind==="file").map(s=>s.name)).size===
      p.sources.filter(s=>s.kind==="file").length);
    for(const original of p.questions){
      if(!wanted.delete(original.id))continue;
      for(const profile of ["necessary","complete"] as const){
        const question=profile==="necessary"?original:{...original,gold:p.sources.map(s=>s.id)};
        goldPacket(p,question);
        const repeat=profile==="necessary"?1:2;
        jobs.push({tag:{project:p.id,id:question.id,arm:"provided",repeat},run:async(lane,meter)=>{
          const response=await answerShot(lane,p,question,"provided",undefined,meter,undefined,probe);
          write({type:"probe",profile,probe,repeat,...response});
          assert(!response.error&&!response.calls.length&&!response.notSent.length&&response.http===1);
        }});
      }
    }
  }
  assert.equal(wanted.size,0,"unknown diagnostic question");
  return shuffle(jobs);
}
