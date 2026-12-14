import {packBrief} from "./brief-page";
import type { OverviewPreview } from "../../../shared/knowledge";
import { BRIEF_SECTIONS } from "../../../../../src/project-context";
import { projectLabel } from "../../../../../src/project-label";
import { plain, type Knowledge, type BriefRecord, type BriefScope } from "./knowledge";
import type { Projects } from "./service";
import { sha } from "./paths";

type Store=Pick<Projects,"outline"|"authorize"|"validate">;

/** Purely local projection. Callers must bind a remote projection to the live checked authorization. */
export async function projectBrief(db:Store,book:Knowledge,scope:BriefScope,recent=false) {
  const project="local" in scope?scope.local:scope.projectId;
  const folder="local" in scope?undefined:scope.folder?.rel;
  if(!("local" in scope))db.authorize(scope);
  const [known,files]=await Promise.all([book.overview(scope,recent),db.outline(project,folder)]);
  known.verify();
  const c=files.coverage;
  let partial=!!(known.partial||files.truncated||c.pending||c.partial||c.skipped||c.failed||c.scanning||c.clipped||c.error||!c.lastScan);
  const automatic:BriefRecord[]=[];
  for(const hit of files.matches) {
    const {source,text,section}=hit;
    if(recent&&section!=="change"||known.hidden.has(hit.quoteHash)||book.suppressed(project,hit.quoteHash))continue;
    if(folder&&!source.name.startsWith(folder+"/"))continue;
    const name=projectLabel(source.name.split("/").at(-1)!,80);
    const title=hit.heading?projectLabel(hit.heading,76):"";
    const locator=title?hit.locator+" · "+title:hit.locator;
    if(!source.version||!plain(text,300)||!plain(name,160)||!plain(locator,192)) {partial=true;continue;}
    const citation={id:source.id,version:source.version,part:hit.part};
    automatic.push({section,item:{kind:"file",excerpt:text,name,locator,version:source.version.slice(0,12)},
      local:{kind:"file",name,locator,citation,digest:sha(text),observedAt:source.observedAt}});
  }
  const records:BriefRecord[]=[];
  if(recent)records.push(...known.records,...automatic);
  else {
    const other:BriefRecord[]=[];
    for(const section of BRIEF_SECTIONS) {
      const choices=known.records.filter(r=>r.section===section);
      if(!choices.length)choices.push(...automatic.filter(r=>r.section===section));
      if(!choices.length)continue;
      const [first,...rest]=choices;
      records.push(first);
      const opposing=first.item.conflict?rest.find(r=>r.item.conflict&&r.item.excerpt!==first.item.excerpt):undefined;
      if(opposing)records.push(opposing);
      other.push(...rest.filter(r=>r!==opposing));
    }
    records.push(...other);
  }
  return {records,partial,changed:known.changed,dependencies:known.dependencies,verify:known.verify};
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
