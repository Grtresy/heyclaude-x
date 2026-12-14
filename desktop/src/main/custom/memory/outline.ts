import type { BriefSection } from "../../../../../src/project-context";
import type { Match, Passage, SearchResult } from "../../../shared/projects";
import { unsafeText } from "./parse";
import { sha } from "./paths";
import { normalize } from "./lexical";

export type OutlineMatch=Match & {section:BriefSection};
export type Outline=Omit<SearchResult,"matches">&{matches:OutlineMatch[]};

// Labels describe the author's words. No marker ever promotes a sentence to a user confirmation.
const labels:Record<BriefSection,string[]>={
  goal:["项目目标","实践目标","项目背景","项目简介","背景","目标","目的","objective","objectives","goal","goals","project goal","overview","background"],
  stage:["阶段","当前阶段","当前进展","当前进度","项目进度","进度","进展","现状","status","current phase","stage","progress"],
  done:["已完成","完成项","已交付","已办","done","completed","delivered"],
  next:["下一步","接下来","后续安排","行动项","待办","next","next step","next steps","todo","to do","action items"],
  open:["未决","未解决","待定","待定事项","待确认","待处理","阻塞","风险","遗留问题","open","open questions","pending","blockers","risks"],
  constraint:["约束","限制","注意事项","关键约束","要求","规则","constraints","requirements","rules"],
  decision:["决定","现行决定","决定事项","决策","结论","决议","已确认","decision","decisions"],
  change:["变更","近期变化","最近变化","最近变更","更新","更新记录","changes","changelog","updates"],
  resource:["资料","资料位置","重要资料","参考资料","相关文档","资料索引","resources","references","documents"],
  people:["分工","人员分工","负责人","成员","联系人","团队","角色","owners","contacts","roles","team"],
};
const fields=new Map(Object.entries(labels).flatMap(([section,names])=>names.map(k=>[k,section as BriefSection] as const)));
function sentence(s:string):BriefSection|undefined {
  if(/[?？]|(?:尚未|并未|仍未|并非|未能|预计|可能|计划|如果|假如|是否|原定|曾经|取消|作废|撤回|更正|示例|例如|模板)|\b(?:if|not|might|could|would|example|formerly|previously|cancelled)\b/.test(s))return;
  if(/^(?:本次(?:实践|项目)|本项目|项目|团队)?(?:旨在|(?:的)?目标是)|^(?:our |the project['’]s )?goal is\b/.test(s))return "goal";
  if(/^(?:目前|当前)(?:正在|处于|进入)|^(?:we are )?currently\b/.test(s))return "stage";
  if(/^(?:(?:团队|小组|我们|编辑组)(?:(?:已经|已)完成了?|完成了)|(?:已|已经)完成了?)|^we (?:have )?completed\b/.test(s))return "done";
  if(/^(?:下一步|接下来)(?:[，,]|要|将|是|需要|先)|^next(?: step)?(?:,| is\b)/.test(s))return "next";
  if(/^(?:目前|仍有|还有)?(?:待确认|尚待|待解决)|^pending\b/.test(s))return "open";
}
const clean=(s:string)=>normalize(s.trim()).replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+(?:\.\s+|[)、]\s*))/,"").replace(/\*\*/g,"").trim();
const headingOf=(heading?:string)=>fields.get(clean(heading?.split(" / ").at(-1)??"").replace(/:$/,""));
function field(s:string):{section:BriefSection;value:string}|undefined {
  const pair=/^([^:]{1,24}?)\s*:\s*(\S.*)$/.exec(s);
  const section=pair&&fields.get(pair[1]);
  if(section)return {section,value:pair[2]};
  const task=/^\[([ x])\]\s+(\S.*)$/.exec(s);
  if(task)return {section:task[1]==="x"?"done":"next",value:task[2]};
}
export const legacyLineKey=(source:string,line:string)=>sha(JSON.stringify([source,normalize(line.trim())]));
function canonical(line:string) {
  const s=clean(line),label=field(s);
  const value=(label?.value??s).replace(/[。.]$/,"").replace(/\s+/g," ").trim();
  return {section:label?.section,value};
}
// Only a project-wide phase is singular. Progress notes can describe several work streams.
export const projectPhase="project-stage";
export const phaseValue=(line:string)=>canonical(line).value;
export function statesProjectPhase(line:string,heading?:string) {
  const s=clean(line);
  if(field(s))return /^(?:当前阶段|current phase)\s*:/.test(s);
  return /^(?:当前阶段|current phase):?$/.test(clean(heading?.split(" / ").at(-1)??""));
}
export const lineKey=(source:string,line:string,section:BriefSection)=>sha(JSON.stringify([source,section,canonical(line).value]));
/** Key just the attested fact. A completion and a next step can have identical wording. */
export function lineBasis(id:string,body:string,section:BriefSection,statement:string,heading?:string) {
  const lines=body.split(/\r?\n/).filter(line=>line.trim()).map(line=>{
    const mark=canonical(line);
    return {line,value:mark.value,section:mark.section??headingOf(heading)??sentence(clean(line))};
  });
  const value=canonical(statement).value;
  const exact=lines.filter(row=>row.value===value);
  const sameUse=(exact.length?exact:lines).filter(row=>row.section===section);
  const found=sameUse.length===1?sameUse[0]:exact.length===1?exact[0]:lines.length===1?lines[0]:undefined;
  return found?lineKey(id,found.line,found.section??section):undefined;
}

const retired=/(?:作废|废止|已撤(?:销|回)|旧(?:稿|计划|方案|版本)|历史(?:记录|计划|版本)|模板|示例|以下仅供参考)|\b(?:archive[d]?|obsolete|withdrawn|superseded|example|template|deprecated|old plan)\b/i;
const withdrawn=/(?:作废|废止|已撤(?:销|回)|已失效)|\b(?:obsolete|withdrawn|superseded|voided)\b/i;
const uncertain=/(?:[?？]|是否|尚未|仍未|并未|还未|没有|未能|未获|不能|无法|没完成|未完成|尚待|待确认|待核实|尚无|拟于|预计|如果|假如|假设|可能|原定|曾经|计划中|才能|之后再|完成率|完成.{0,10}[%％]|\b(?:if|unless|not|never|maybe|might|could|would|pending|unconfirmed|incomplete)\b)/i;
const doubtful=(section:BriefSection,s:string)=>["done","decision","stage","next"].includes(section)&&
  (uncertain.test(s)||/撤回|撤销|取消|更正|待定|尚需|有待/.test(s)||
    (section==="done"&&/计划|需要|尚|完成.+后|完成.*再|将要|尚缺|未|拟|\b(?:plan|planned|after|before)\b/i.test(s)));
const contextNote=/^(?:这是|以下|下面|注意|说明|备注|注[:：]|#{1,6}\s)|[:：]\s*$/;
function entries(match:Passage,skip:()=>void) {
  if(match.limited||match.through!==undefined||unsafeText([match.locator,match.heading,match.text].join("\n")))return [];
  const rows:{section:BriefSection;text:string}[]=[];
  if(retired.test(match.heading??"")){skip();return [];}
  const body=match.text.trim().split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  if(body.some(line=>contextNote.test(line)&&retired.test(line))) {skip();return [];}
  const heading=headingOf(match.heading);
  for(const line of body) {
    if(line.length>300){if(heading||/[:：]/.test(line.slice(0,32)))skip();continue;}
    const s=clean(line);
    if(!s||/^#{1,6}\s/.test(line)&&fields.has(s))continue;
    const section=field(s)?.section??heading??sentence(s);
    if(section&&(withdrawn.test(s)||doubtful(section,s))) {skip();continue;}
    if(section)rows.push({section,text:line});
  }
  return rows;
}


const perSection=5;

/** One small in-memory set of candidate positions per indexed version. No text is cached. */
export class OutlineHints {
  readonly bySection=new Map<BriefSection,number[]>();
  partial=false;
  private fence="";
  private example=false;
  private sectionStart=0;
  constructor(readonly version:string) {}
  // Called in document order, including on restart. A code example or warning may span several parts.
  add(part:Passage) {
    let code=!!this.fence;
    for(const line of part.text.split(/\r?\n/)) {
      const marker=/^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
      if(marker) {
        code=true;
        if(!this.fence)this.fence=marker[1];
        else if(marker[1].startsWith(this.fence)&&!marker[2].trim())this.fence="";
      } else if(!this.fence) {
        if(/^#{1,6}\s/.test(line)){this.example=false;this.sectionStart=part.part;}
        if(contextNote.test(line.trim())&&retired.test(line))this.example=true;
        // A standalone withdrawal can qualify the surrounding plan, even when it follows the plan.
        if(withdrawn.test(line)&&!field(clean(line))) {
          this.example=true;
          if(!/^(?:以下|下面|下文)/.test(line.trim())) {
            for(const [key,positions] of this.bySection)
              this.bySection.set(key,positions.filter(n=>n<this.sectionStart));
          }
        }
      }
    }
    if(code||this.example){this.partial=true;return;}
    const rows=entries(part,()=>{this.partial=true;});
    for(const {section} of rows) {
      const parts=this.bySection.get(section)??[];
      if(parts.at(-1)===part.part)continue;
      if(parts.length>=perSection){this.partial=true;continue;}
      parts.push(part.part);
      this.bySection.set(section,parts);
    }
  }
}

/** The index filters sources in SQL before contributing even a single position or coverage signal. */
export class OutlineSelection {
  readonly matches:OutlineMatch[]=[];
  partial=false;
  private counts=new Map<BriefSection,number>();
  add(hints:OutlineHints,read:(part:number)=>Match|undefined) {
    this.partial||=hints.partial;
    const positions=new Set<number>();
    for(const [section,parts] of hints.bySection) {
      const room=perSection-(this.counts.get(section)??0);
      if(parts.length>room)this.partial=true;
      for(const part of parts.slice(0,room))positions.add(part);
    }
    for(const p of positions) {
      const hit=read(p);
      if(!hit||hit.source.version!==hints.version||hit.source.state!=="ready"||unsafeText(hit.source.name)){
        this.partial=true;continue;
      }
      for(const row of entries(hit,()=>{this.partial=true;})) {
        const count=this.counts.get(row.section)??0;
        if(count>=perSection){this.partial=true;continue;}
        this.matches.push({...hit,...row});
        this.counts.set(row.section,count+1);
      }
    }
  }
}
