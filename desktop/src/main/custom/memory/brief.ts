import {packBrief} from "./brief-page";
import type { OverviewPreview } from "../../../shared/knowledge";
import { BRIEF_SECTIONS } from "../../../../../src/project-context";
import { projectLabel } from "../../../../../src/project-label";
import { plain, type Knowledge, type BriefRecord, type BriefScope } from "./knowledge";
import type { Projects } from "./service";
import { sha } from "./paths";
import { legacyLineKey,lineKey,phaseValue,projectPhase,statesProjectPhase } from "./outline";
import { normalize } from "./lexical";

// Compare a complete task, including its identifiers, dates and qualifiers. Never use fuzzy similarity.
const task=(r:BriefRecord)=>normalize(r.item.excerpt)
  .replace(/^(?:[-*+]\s*)?(?:\[[ x]\]\s*)?/,"")
  .replace(/^(?:已完成|已交付|已办|完成项|下一步|后续安排|接下来|待办|done|completed|next steps?|to do|todo)\s*:\s*/,"")
  .replace(/[。.]\s*$/,"").replace(/\s+/g," ").trim();

// All these objects are local projections. Never write derived disagreements back to the decision ledger.
function comparePhases(rows:BriefRecord[]) {
  const phases=rows.filter(r=>r.dispute===projectPhase&&r.item.status!=="proposal");
  if(new Set(phases.map(r=>phaseValue(r.item.excerpt))).size<2)return;
  for(const row of phases)row.item.conflict=true;
  const first=phases[0];
  const other=phases.find(r=>phaseValue(r.item.excerpt)!==phaseValue(first.item.excerpt))!;
  return [first,other,...rows.filter(r=>r!==first&&r!==other)];
}

type Store=Pick<Projects,"outline"|"authorize"|"validate">;

/** Purely local projection. Callers must bind a remote projection to the live checked authorization. */
export async function projectBrief(db:Store,book:Knowledge,scope:BriefScope,recent=false) {
  const project="local" in scope?scope.local:scope.projectId;
  const folder="local" in scope?undefined:scope.folder?.rel;
  if(!("local" in scope))db.authorize(scope);
  const [known,files]=await Promise.all([book.overview(scope,recent),db.outline(project,folder)]);
  known.verify();
  const c=files.coverage;
  let partial=!!(known.partial||files.truncated||c.pending||c.partial||c.skipped||c.failed||c.scanning||c.clipped||c.error||(!c.unindexed&&!c.lastScan));
  const automatic:BriefRecord[]=[];
  for(const hit of files.matches) {
    const {source,text,section}=hit;
    if(recent&&section!=="change")continue;
    const keys=[lineKey(source.id,text,section),legacyLineKey(source.id,text)];
    if(keys.some(key=>known.hidden.has(key)||book.suppressed(project,key))||known.uncertain.has(source.id+":"+section)) {
      partial=true;
      continue;
    }
    if(folder&&!source.name.startsWith(folder+"/"))continue;
    const name=projectLabel(source.name.split("/").at(-1)!,80);
    const title=hit.heading?projectLabel(hit.heading,76):"";
    const locator=title?hit.locator+" · "+title:hit.locator;
    if(!source.version||!plain(text,300)||!plain(name,160)||!plain(locator,192)) {partial=true;continue;}
    const citation={id:source.id,version:source.version,part:hit.part};
    const dispute=section==="stage"&&statesProjectPhase(text,hit.heading)?projectPhase:undefined;
    automatic.push({section,dispute,item:{kind:"file",excerpt:text,name,locator,version:source.version.slice(0,12)},
      local:{kind:"file",name,locator:hit.locator,citation,digest:sha(text),observedAt:source.observedAt}});
  }
  const records:BriefRecord[]=[];
  if(recent)records.push(...known.records,...automatic);
  else {
    const other:BriefRecord[]=[];
    for(const section of BRIEF_SECTIONS) {
      const choices=known.records.filter(r=>r.section===section);
      for(const row of automatic.filter(r=>r.section===section)) {
        if(!choices.some(r=>r.item.status==="confirmed"&&task(r)===task(row)))choices.push(row);
      }
      if(!choices.length)continue;
      const [first,...rest]=section==="stage"?comparePhases(choices)??choices:choices;
      records.push(first);
      const opposing=first.item.conflict?rest.find(r=>r.item.conflict&&r.dispute===first.dispute&&r.item.excerpt!==first.item.excerpt):undefined;
      if(opposing)records.push(opposing);
      other.push(...rest.filter(r=>r!==opposing));
    }
    records.push(...other);
  }
  const done=records.filter(r=>r.section==="done"&&!r.item.conflict&&r.item.status!=="proposal");
  const current=records.filter(r=>r.section!=="next"||r.item.conflict||!done.some(d=>
    task(d)===task(r)&&(d.item.status==="confirmed"&&
      (r.item.status!=="confirmed"||d.local.observedAt>=r.local.observedAt)||
      d.item.kind==="file"&&r.item.kind==="file"&&d.local.citation?.id===r.local.citation?.id)));
  // Another phase can explain the warning even if the packet has no space left to quote it.
  const opposing=current.flatMap(r=>r.item.kind==="file"&&r.item.conflict&&r.local.citation?[r.local.citation]:[]);
  return {records:current,partial,changed:known.changed,dependencies:[...known.dependencies,...opposing],verify:known.verify};
}

/** A local inspection never grants access. With an active connection, never fall back to a broader scope. */
export async function previewBrief(db:Store,book:Knowledge,scope:BriefScope):Promise<OverviewPreview> {
  const data=await projectBrief(db,book,scope);
  let next=100_000_000;
  const {items,refs,partial}=packBrief(data,()=>"R"+(++next));
  const citations=refs.flatMap(r=>r.citation?[r.citation]:[]);
  const project="local" in scope?scope.local:scope.projectId;
  const folder="local" in scope?undefined:scope.folder?.rel;
  await db.validate(project,[...citations,...data.dependencies],folder);
  data.verify();
  return {partial,rows:items.map(({kind,section,excerpt,status,conflict,asOf,name,locator},i)=>{
    if(kind==="user"||kind==="assistant"||section==="history")throw new Error("请重新核对资料范围");
    return {kind,section,statement:excerpt,status,conflict,asOf,name,locator,record:refs[i].record,citation:refs[i].citation};
  })};
}
