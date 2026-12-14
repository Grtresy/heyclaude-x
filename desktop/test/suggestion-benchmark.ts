/** E02. Never print source text, labels, per-turn results or evaluation paths. */
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {suggest,asksToRemember} from "../src/main/custom/memory/suggestions";

type Case={id:string;turns:{user:string;assistant:string}[];expected:number[]};
const fail=()=>{throw new Error("Check the sealed input and format before evaluating");};
const [filename,hash]=process.argv.slice(2);
const input=readFileSync(filename);
const digest=createHash("sha256").update(input).digest("hex");
if(digest!==hash)fail();
let cases:Case[]=[];
try{ cases=JSON.parse(input.toString("utf8")); }catch{ fail(); }
if(!Array.isArray(cases)||cases.length!==50||new Set(cases.map(c=>c.id)).size!==cases.length)fail();
for(const c of cases) {
  if(!c.id||!Array.isArray(c.turns)||!c.turns.length||!c.turns.every(t=>typeof t.user==="string"&&typeof t.assistant==="string")||
     !Array.isArray(c.expected)||new Set(c.expected).size!==c.expected.length||
     c.expected.some(i=>!Number.isInteger(i)||i<0||i>=c.turns.length))fail();
}
function evaluate(fn:(users:string[])=>number[]) {
  let hits=0,expected=0,predicted=0,whole=0;
  for(const c of cases) {
    const result=fn(c.turns.map(t=>t.user));
    const matched=result.filter(i=>c.expected.includes(i)).length;
    if(result.length!==new Set(result).size||result.some(i=>i<0||i>=c.turns.length))fail();
    predicted+=result.length;
    expected+=c.expected.length;
    hits+=matched;
    whole+=Number(result.length===matched&&matched===c.expected.length);
  }
  const precision=predicted?hits/predicted:null,coverage=expected?hits/expected:null;
  return {hits,predicted,expected,whole,extra:predicted-hits,missed:expected-hits,precision,coverage,
    meetsRetrievalTargets:precision!==null&&coverage!==null&&precision>=.9&&coverage>=.8};
}
console.log(JSON.stringify({
  digest,cases:cases.length,negative:cases.filter(c=>!c.expected.length).length,
  methods:{
    all:evaluate(u=>u.map((_,i)=>i)),
    explicit:evaluate(u=>u.flatMap((text,i)=>asksToRemember(text)?[i]:[])),
    local:evaluate(u=>suggest(u).map(r=>r.index)),
  },
},null,2));
