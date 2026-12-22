import {test} from "node:test";
import assert from "node:assert/strict";
import {arms,routeCase} from "./cases";
import {passed,publicEligibility,reviewSheets,verifyGrades,type Grade,type ResponseRow} from "./review";

test("anonymous grading separates a delivered source, a catalogue, untransmitted evidence and a revoked record",()=>{
  const p={...routeCase,questions:[routeCase.questions[0]]};
  const k={id:"d01",category:"handoff",sources:[["a3"]],tags:[],must:["甲暂停"],forbid:[]};
  const ref={sent:true,catalogue:false,sources:["a3"],kind:"recent",role:"user",excerpt:"甲先放一放",
    asOf:"2026-12-03",recordedOn:"2026-12-15"};
  const rows:ResponseRow[]=arms.map(arm=>({
    type:"answer",project:p.id,id:k.id,arm,repeat:1,answer:"甲暂停 [R3] [R5] [R7]",
    refs:{R3:ref,R5:{...ref,sent:false,sources:["a1"]},R7:{...ref,catalogue:true}},
  }));
  const first=reviewSheets(rows,[k],[p],true);
  const subjects=first.sheets[0].questions[0].submissions;
  assert.equal(subjects.length,3);
  assert.equal(new Set(subjects.map(x=>x.ticket)).size,3);
  const second=reviewSheets(rows,[k],[p],true);
  for(const row of subjects){
    assert.equal(row.cited.length,1);
    assert.equal(row.cited[0].tag,"R3");
    assert.equal(row.cited[0].date,"2026-12-03");
    assert.equal(row.cited[0].registered,"2026-12-15");
    assert.equal(row.evidence.length,1);
    assert(!("arm" in row||"repeat" in row||"timing" in row));
    assert(!second.map[row.ticket]);
  }
  const grades:Grade[]=subjects.map(r=>({ticket:r.ticket,facts:true,evidence:false,gap:true,
    invented:false,critical:"",reason:"引用不完整"}));
  verifyGrades(first.map,grades);
  assert(!passed(grades[0]));
  assert(!passed({...grades[0],evidence:true,invented:true}));
  assert(!passed({...grades[0],evidence:true,critical:"approval"}));
  assert(passed({...grades[0],evidence:true}));
  assert.throws(()=>verifyGrades(first.map,grades.slice(1)));
  assert.throws(()=>verifyGrades(first.map,[...grades,grades[0]]));
  assert.throws(()=>reviewSheets(rows.slice(1),[k],[p],true));
  rows[0].refs.R3={...ref,sources:["a5"]};
  assert.throws(()=>reviewSheets(rows,[k],[p],true),/ineligible/);
  assert(!publicEligibility("d04").includes("a4")&&!publicEligibility("d04").includes("a5"));
  assert(!publicEligibility("d07").includes("f4")&&!publicEligibility("d10").includes("f2"));
});

test("review includes exact plain references without matching prefixes or embedded identifiers",()=>{
  const p={...routeCase,questions:[routeCase.questions[0]]};
  const k={id:"d01",category:"handoff",sources:[["a3"]],tags:[],must:["甲暂停"],forbid:[]};
  const ref={sent:true,catalogue:false,sources:["a3"],kind:"recent",excerpt:"甲先放一放"};
  const rows=arms.map(arm=>({type:"answer",project:p.id,id:k.id,arm,repeat:1,
    answer:"甲暂停 [R10]，同文见R3。其他代号 SKU_R8 和 R7A。",
    refs:{R1:ref,R10:ref,R3:ref,R7:ref,R8:ref}}));
  const [story]=reviewSheets(rows,[k],[p],true).sheets;
  for(const row of story.questions[0].submissions)assert.deepEqual(row.cited.map(x=>x.tag),["R10","R3"]);
});
