import {
  MAX_EVIDENCE,MAX_OVERVIEW,MAX_PROJECT_RESULT,
  type BriefItem,type BriefView,type ReadParams,
} from "../../../../../src/project-context";
import type { LocalEvidence,Citation } from "../../../shared/projects";
import type { Supplement } from "./turn";
import { unsafeText } from "./parse";

type Row=Supplement & {section:BriefItem["section"];supersedes?:string;recordedAt?:number};
export type BriefSelection={records:Row[];partial?:boolean;changed?:boolean;dependencies?:Citation[]};
export type InspectBrief=(input:ReadParams)=>Promise<BriefSelection>;
const size=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
const day=(at:number)=>{
  const d=new Date(at);
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
};

/** Keep complete statements only. Build replacement links after packing, so they never name absent records. */
export function packBrief(data:BriefSelection,ref:()=>string,view?:BriefView,budget=MAX_OVERVIEW) {
  const items:BriefItem[]=[],refs:LocalEvidence[]=[];
  const links=new Map<string,string>();
  let partial=!!(data.partial||data.changed);
  for(const {item,local,section,supersedes,recordedAt} of data.records) {
    if(items.length>=10){partial=true;break;}
    if(unsafeText([item.name,item.locator,item.excerpt].join("\n"))||local.kind!==item.kind){partial=true;continue;}
    const row:BriefItem={...item,ref:ref(),section,...(local.record?{recordedOn:day(recordedAt??local.observedAt)}:{})};
    const cost=view?size([...items,row])+128+32*(links.size+1):size({items:[...items,row],partial:false});
    if(size(row)+(supersedes&&view==="decisions"?32:0)>MAX_EVIDENCE||
        cost>(view?MAX_PROJECT_RESULT:budget)){partial=true;continue;}
    if(supersedes&&view==="decisions")links.set(row.ref,supersedes);
    items.push(row);
    refs.push({...local,ref:row.ref,section,overview:!view,limited:item.limited,conflict:item.conflict,status:item.status,asOf:item.asOf});
  }
  for(const [key,old] of links) {
    const prior=refs.find(r=>r.record===old&&r.status==="superseded");
    if(prior)items.find(r=>r.ref===key)!.replaces=prior.ref;
    else partial=true;
  }
  return {items,refs,partial};
}
