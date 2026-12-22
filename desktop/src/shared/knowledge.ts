import type { BriefSection, DisplayPreferences } from "../../../src/project-context";
import type { Citation } from "./projects";

export const briefLabels={
  goal:"项目目标",stage:"当前阶段",done:"已完成",next:"下一步",open:"待定事项",
  constraint:"约束",decision:"决定",change:"近期变化",resource:"重要资料",people:"人物与分工",
} satisfies Record<BriefSection,string>;
export type MemoryOptions={
  enabled:boolean;
  preferences:DisplayPreferences;
  history:boolean;
  extract:boolean;
  background:boolean;
};
export type MemorySettings=MemoryOptions & {revision:number;projectPreferences:boolean;projectOverview?:boolean};
export type Support={citation:Citation;name:string;locator:string;quoteHash:string;lineHash?:string};
export type Decision={
  id:string;
  kind:"decision"|"external";
  topic?:string;
  section?:BriefSection;
  aliases?:string[];
  statement:string;
  asOf?:string;
  recordedAt:number;
  confirmedAt?:number;
  status:"proposal"|"confirmed"|"superseded";
  enabled:boolean;
  support?:Support;
  supersedes?:string;
  /** An earlier entry was forgotten. No identity or content of that entry survives here. */
  historyIncomplete?:true;
};
export type DecisionView=Decision & {stale?:boolean;conflict?:boolean};
export type Decisions={revision:number;records:DecisionView[]};
export type DecisionInput={
  section?:BriefSection;
  aliases?:string[];
  statement:string;
  topic?:string;
  asOf?:string;
  status:"proposal"|"confirmed";
  kind?:"decision"|"external";
  citation?:Citation;
  supersedes?:string;
};
export type DecisionOperation=
  | {op:"add";data:DecisionInput}
  | {op:"confirm";id:string}
  | {op:"forget";id:string;excludeSource?:boolean}
  | {op:"toggle";id:string;enabled:boolean};
export type DecisionRequest={revision:number;request:string;project:string;action:DecisionOperation};
export type OverviewPreview={
  partial:boolean;
  rows:{section:BriefSection;statement:string;kind:"file"|"decision"|"external";status?:Decision["status"];
    record?:string;name?:string;locator?:string;citation?:Citation;conflict?:boolean;asOf?:string}[];
};
export type PersonalProfile={
  autoSince?:number;autoProjects?:string[];dismissed?:string[];
  learning?:{active?:number;waiting:number;calls:number;last?:number;retry:number};
  pending?:string[];origins?:{text:string;ids:string[]}[];scope:string;revision:number;enabled:boolean;items:string[]};
export type ReplayFrame={at:number;kind:"send"|"ack"|"lookup"|"learning"|"end";body:Record<string,unknown>};
export interface KnowledgeApi {
  memoryReplay(session:string,turn:string):Promise<ReplayFrame[]>;
  personalMemory(update?:PersonalProfile):Promise<PersonalProfile>;
  suggestPersonal(session:string,scope:string):Promise<string[]>;
  projectOverview(project:string,owner?:string):Promise<OverviewPreview>;
  memorySettings(project?:string):Promise<MemorySettings>;
  saveMemorySettings(revision:number,options:MemoryOptions,project?:string,projectPreferences?:boolean,overview?:boolean):Promise<void>;
  projectDecisions(project:string):Promise<Decisions>;
  updateDecision(request:DecisionRequest):Promise<void>;
}

export type HistoryLink={session:string;key:string;message:string;digest:string};
export type HistoryEntry={id:string;key:string;title:string;updatedAt:number;included:number};
export type HistoryView={owner:string;entries:HistoryEntry[];enabled:boolean;history:boolean};
export interface HistoryApi {

  memoryHistory(project?:string):Promise<HistoryView>;
  includeHistory(owner:string,session:string,key:string,include:boolean,project?:string):Promise<void>;
  memoryQuote(owner:string,link:HistoryLink,project?:string):Promise<{role:"user"|"assistant";text:string;at:number}>;
  disableConversationMemory(id:string,owner:string):Promise<void>;
}

export type CandidateReason="correction"|"explicit"|"decision"|"constraint"|"reason"|"fact";
export type Candidate={id:string;key:string;text:string;at:number;reason:CandidateReason;check?:boolean};
export type ReviewState="empty"|"waiting"|"running"|"ready"|"stopped"|"expired"|"limit"|"error";
export type ReviewView={
  state:ReviewState;
  available:boolean;
  background:boolean;
  page:number;
  pages:number;
  processed:number;
  skipped:number;
  total:number;
  items:Candidate[];
};
export type ReviewAction={op:"ignore";id:string}|{op:"save";id:string;statement:string;topic?:string};
export interface ReviewApi {
  projectReview(owner:string,project:string,command?:"run"|"stop"|"clear",page?:number):Promise<ReviewView>;
  reviewCandidate(owner:string,project:string,action:ReviewAction,page?:number):Promise<ReviewView&{outcome:"saved"|"ignored"|"cancelled"}>;
}
