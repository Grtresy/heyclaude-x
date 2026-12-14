import type { BriefSection } from "../../../../../src/project-context";
import type { Match, SearchResult } from "../../../shared/projects";
import type { ProjectIndex } from "./project-index";
import { unsafeText } from "./parse";
import { sha } from "./paths";
import { normalize } from "./lexical";

export type OutlineMatch=Match & {section:BriefSection;quoteHash:string};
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
const queries=[
  "目标 目的 背景 项目简介 旨在 目前 正在 阶段 进展 进度 现状 objective objectives goal goals overview background status phase stage progress",
  "已经完成 已完成 完成项 已交付 已办 以下 任务 工作 清单 下一步 接下来 后续安排 行动项 待办 done completed delivered next steps todo action items",
  "未决 未解决 待定 待确认 待处理 阻塞 风险 遗留问题 约束 限制 注意事项 要求 规则 open pending blockers risks constraints requirements rules",
  "决定 决策 结论 决议 已确认 变更 更新 近期变化 最近变化 资料 文档 分工 负责人 成员 联系人 团队 角色 decision decisions changes changelog updates resources references documents owners contacts roles team",
];
function sentence(s:string):BriefSection|undefined {
  if(/[?？]|(?:尚未|并未|仍未|并非|未能|预计|可能|计划|如果|假如|是否|原定|曾经|取消|作废|撤回|更正|示例|例如|模板)|\b(?:if|not|might|could|would|example|formerly|previously|cancelled)\b/.test(s))return;
  if(/^(?:本次(?:实践|项目)|本项目|项目|团队)?(?:旨在|(?:的)?目标是)|^(?:our |the project['’]s )?goal is\b/.test(s))return "goal";
  if(/^(?:目前|当前)(?:正在|处于|进入)|^(?:we are )?currently\b/.test(s))return "stage";
  if(/^(?:(?:团队|小组|我们|编辑组)(?:已经|已)?完成了?|(?:已|已经)完成了?)|^we (?:have )?completed\b/.test(s))return "done";
  if(/^(?:下一步|接下来)(?:[，,]|要|将|是|需要|先)|^next(?: step)?(?:,| is\b)/.test(s))return "next";
  if(/^(?:目前|仍有|还有)?(?:待确认|尚待|待解决)|^pending\b/.test(s))return "open";
}
const clean=(s:string)=>normalize(s.trim()).replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)、]\s*)/,"").replace(/\*\*/g,"").trim();
function entries(match:Match) {
  if(match.limited||match.through!==undefined||match.source.state!=="ready"||
      unsafeText([match.source.name,match.locator,match.heading,match.text].join("\n")))return [];
  const rows:OutlineMatch[]=[],quoteHash=sha(match.text);
  const body=match.text.trim().split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const heading=fields.get(clean(match.heading?.split(" / ").at(-1)??"").replace(/:$/,""));
  for(const line of body) {
    if(line.length>300)continue;
    const s=clean(line);
    if(!s||/^#{1,6}\s/.test(line)&&fields.has(s))continue;
    const pair=/^([^:]{1,24}?)\s*:\s*(\S.+|\S)$/.exec(s);
    const task=/^\[([ x])\]\s+\S/.exec(s);
    const section=pair?fields.get(pair[1]):task?(task[1]==="x"?"done":"next"):heading??sentence(s);
    if(section)rows.push({...match,section,text:line,quoteHash});
  }
  return rows;
}

/** Runs in the index process. Each lookup is scoped in SQL, with no encoder or optional ranker. */
export function outline(db:Pick<ProjectIndex,"lookup">,folder?:string):Outline {
  const matches:OutlineMatch[]=[];
  const seen=new Set<string>(),counts=new Map<BriefSection,number>();
  let partial=false,coverage:SearchResult["coverage"]|undefined;
  for(const query of queries) {
    const result=db.lookup(query,32,folder);
    coverage=result.coverage;
    partial||=!!result.truncated;
    for(const hit of result.matches) {
      for(const row of entries(hit)) {
        const key=JSON.stringify([row.source.id,row.part,row.text]);
        if(seen.has(key))continue;
        seen.add(key);
        const count=counts.get(row.section)??0;
        if(count>=5) {partial=true;continue;}
        counts.set(row.section,count+1);
        matches.push(row);
      }
    }
  }
  return {matches,coverage:coverage!,method:"词法",truncated:partial};
}
