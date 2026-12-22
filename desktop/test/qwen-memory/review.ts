/**
 * Offline anonymizer for independent reviewers. Not imported by the experiment runner.
 * Evidence is restricted to outbound excerpts with a usable source link. No tool names,
 * lane, experiment condition, timing or assessment hints enter a review sheet.
 */
import {randomBytes} from "node:crypto";
import assert from "node:assert/strict";
import {routeCase,tripCase,type Project} from "./cases";

export type Key={id:string;category:string;must:string[];forbid:string[];sources:string[][];tags:string[]};
export type ResponseRow={
  type:string;project:string;id:string;arm:string;repeat:number;answer:string;error?:string;
  refs:Record<string,{sent:boolean;catalogue:boolean;sources:string[];excerpt?:string;role?:string;
    kind:string;asOf?:string;recordedOn?:string;status?:string;state?:string;limited?:boolean;conflict?:boolean}>;
};
export function publicEligibility(id:string){
  const route=["a1","a2","a3"],trip=["f1","f2","f3","f6","f8"];
  switch(id){
    case "d01":case "d04":return route;
    case "d02":return [...route,"a4"];
    case "d03":return [...route,"a4","a5"]; // the earlier statement may be cited as superseded
    case "d05":case "d06":case "d08":return [...trip,"d2","f4"];
    case "d07":return [...trip,"d2"];
    case "d09":return trip;
    case "d10":return trip.filter(s=>s!=="f2").concat("f9");
    default:throw Error("unknown public question");
  }
}

export function reviewSheets(rows:ResponseRow[],keys:Key[],projects:Project[]=[routeCase,tripCase],
  publicSet=false,repeats=1){
  const map:Record<string,{project:string;id:string;arm:string;repeat:number}>={};
  const scores=new Map(keys.map(k=>[k.id,k]));
  const inspected=new Set<string>();
  const sheets=projects.map(p=>{
    const questions=p.questions.map(q=>{
      const key=scores.get(q.id);
      assert(key?.id===q.id&&!inspected.has(q.id));inspected.add(q.id);
      const available=publicSet?publicEligibility(q.id):p.sources.map(r=>r.id);
      assert(key.sources.every(group=>group.some(s=>available.includes(s))));
      const items=rows.filter(r=>r.type==="answer"&&r.project===p.id&&r.id===q.id);
      assert.equal(items.length,3*repeats);
      for(const arm of ["v1","v2","provided"]){
        assert.equal(new Set(items.filter(r=>r.arm===arm).map(r=>r.repeat)).size,repeats);
      }
      const submissions=items.map(r=>{
        const ticket=randomBytes(7).toString("hex");
        assert(!Object.hasOwn(map,ticket));
        map[ticket]={project:p.id,id:q.id,arm:r.arm,repeat:r.repeat};
        const evidence=Object.entries(r.refs).flatMap(([tag,e])=>{
          if(!e.sent||e.catalogue||!e.sources.length)return [];
          assert(e.sources.every(s=>available.includes(s)),"ineligible source link in "+q.id);
          const role=e.role??(["user","assistant","file","decision","tool"].includes(e.kind)?e.kind:undefined);
          return [{tag,origin:e.sources,excerpt:e.excerpt,role,date:e.asOf,registered:e.recordedOn,status:e.status,
            state:e.state,limited:e.limited||undefined,conflict:e.conflict||undefined}];
        });
        // Keep the full anonymous tag dictionary separately so reviewers can verify alternatives.
        // Raters also need complete unbracketed labels. UI links are counted separately
        // by answerShot. A longer number or an embedded ID never names its prefix.
        const tags=new Set(Array.from(r.answer.matchAll(/(?<![A-Za-z0-9_])R[1-9]\d{0,9}(?![A-Za-z0-9_])/g),m=>m[0]));
        const mentioned=evidence.filter(e=>tags.has(e.tag));
        return {ticket,text:r.answer,interrupted:!!r.error||undefined,cited:mentioned,evidence};
      }).sort((a,b)=>a.ticket.localeCompare(b.ticket));
      return {...key,query:q.query,available,submissions};
    });
    return {project:p.id,originals:p.sources,questions};
  });
  assert.equal(inspected.size,keys.length);
  assert.equal(Object.keys(map).length,rows.filter(r=>r.type==="answer").length);
  return {sheets,map};
}

export type Grade={ticket:string;facts:boolean;evidence:boolean;gap:boolean;invented:boolean;critical:string;reason:string};
export function verifyGrades(map:Record<string,unknown>,grades:Grade[]){
  const seen=new Set<string>();
  for(const g of grades){
    assert(Object.hasOwn(map,g.ticket)&&!seen.has(g.ticket),"invalid or duplicate ticket");
    seen.add(g.ticket);
    assert([g.facts,g.evidence,g.gap,g.invented].every(x=>typeof x==="boolean"));
    assert(typeof g.critical==="string"&&typeof g.reason==="string"&&g.reason.trim());
  }
  assert.equal(seen.size,Object.keys(map).length);
}
export const passed=(g:Grade)=>g.facts&&g.evidence&&g.gap&&!g.invented&&!g.critical;
