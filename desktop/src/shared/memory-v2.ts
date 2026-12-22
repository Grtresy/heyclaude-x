/** Renderer-safe descriptions. No stored grants, connection digests, prompts or SDK handles. */
import type { BriefSection } from "../../../src/project-context";
import type { Citation } from "./projects";

/** Both interactive workspaces share the same project partition. Unknown legacy surfaces need classification. */
export function projectSurface(value: unknown): value is "chat" | "code" {
  return value === "chat" || value === "code";
}

export const states = ["requirement", "proposal", "observation", "success", "failure", "unverified", "superseded"] as const;
export type MemoryState = typeof states[number];
export const pageKinds = ["overview","topic","experience","preference"] as const;
export type PageKind = typeof pageKinds[number];
export type MemoryPolicy = {
  read: boolean;
  contribute: boolean;
  background: boolean;
  share: boolean;
  paused: boolean;
  dailyCalls: number;
  model: string;
};
export const disabledPolicy: MemoryPolicy = {
  read: false, contribute: false, background: false, share: false, paused: false, dailyCalls: 10, model: "",
};
export type MemoryLine = {
  id: string;
  kind: PageKind | "event" | "recent" | "declaration";
  title: string;
  text: string;
  state: MemoryState;
  at: number;
  review?: boolean;
  /** Local status only. Observation and recording dates do not date the underlying claim. */
  organization?: "pending" | "timeline";
  basisTime?: {first:number;last:number;kind:"recorded"|"observed"|"mixed"};
  pendingRevision?: boolean;
  /** IDs of independently visible events cited by a pending edit. No change of status is implied. */
  revisionEvents?: string[];
  staleRevision?: boolean;
  conflict?: boolean;
  replaced?: boolean;
  version: number;
};
export type Original = {
  role: "user" | "assistant" | "tool" | "file" | "declaration";
  text: string;
  at: number;
  locator: string;
  citation?: Citation;
  session?: string;
  message?: string;
  expires?:number;
};
export type HistoryPreview = {
  ticket: string;
  expires?:number;
  sessions: { id: string; title: string; at: number; turns: number; messages: number; newMessages: number }[];
  unclassified: number;
  skipped: number;
  estimatedCalls: number;
  estimatedInputTokens: number;
};
export type ImportProgress = { id: string; created: number; total: number; processed: number };
/** UTC-day totals for the current grant scope. Input includes reads and writes, only for covered calls. */
export type CacheMeter = { calls:number; reports:number; input:number; read:number; write:number };
export type MemoryView = {
  revision: number;
  policy: MemoryPolicy;
  active: boolean;
  authorized: boolean;
  master?:boolean;
  overviewEnabled?:boolean;
  preferencesEnabled?:boolean;
  persistent?:boolean;
  level?:"excerpts"|"full";
  expires?:number;
  folder?: string;
  destination: string;
  pendingDeclarations?:{id:string;text:string;at:number}[];
  rows: MemoryLine[];
  versions: { id:string; title:string; version:number; at:number; text?:string; basisTime?:MemoryLine["basisTime"] }[];
  preferences: { id:string; text:string; at:number }[];
  batches: ImportProgress[];
  status: {
    lastSuccess?: number; pending: number; running: number; failed: number; reason?: string;
    cache?: Record<"total"|"extract"|"consolidate",CacheMeter>;
    pendingSources?:number; pendingEvents?:number; missingCosts?:number;
    calls: number; retries: number; input: number; output: number; costUSD?: number;
    lastDurationMs?: number; lastWaitMs?: number; corrections: number;
  };
  partial?: boolean;
};
export type MemoryAction =
  | { op:"settings"; value: MemoryPolicy }
  | { op:"pause" | "resume" | "run" | "stop" }
  | { op:"remember"; text:string }
  | { op:"adoptDeclaration"|"dismissDeclaration"; id:string }
  | { op:"correct"; id:string; text:string }
  | { op:"forget" | "accept" | "undoBatch" | "removePreference"; id:string }
  | { op:"restore"; id:string; version:number }
  | { op:"promote"; id?:string; text:string }
  | { op:"import"; ticket:string; sessions:string[] };

export type MemoryCommandTarget={session:string;key:string}|{draft:string;revision:string}|{codeScope:string;workspace:string};
export type MemoryFeedback={notice:string;open?:true;keepDraft?:true;memoryId?:string;memoryVersion?:number;memorySource?:true};
export type MemoryLookup={query?:string;focus?:string};

/** Only whole, directly typed desktop messages. This parser is never run on a transcript or a model output. */
export function memoryCommand(value:string){
  if(typeof value!=="string"||value.length>800||/[\r\n]/u.test(value))return;
  const text=value.trim().replace(/^(?:请帮我|请你|帮我|请)\s*/u,"");
  if(/^(?:暂停|先暂停)(?:这个项目的|项目)?(?:长期记忆|记忆|整理|后台整理|记忆整理|后台记忆整理)[。！!]?$/u.test(text))
    return {op:"pause" as const};
  if(/^(?:查看|打开|查一下)(?:这个项目的|项目)?(?:长期记忆|记忆)[。！!]?$/u.test(text))return {op:"view" as const};
  if(/[?？]$/u.test(text))return;
  // Keep explicit local shortcuts. Let the conversation model interpret free-form requests.
  if(!/[：:]|\[?R[1-9]\d*\]?/u.test(text)&&!/^(?:全局记住|打开|核对|查看|查询|看一下)/u.test(text))return;
  const remember=text.match(/^(?:请)?(全局)?(?:记住|记一下|记下)(?:这条偏好|这个偏好|这个要求|这一点)?[：:\s，,]*(.+)$/u);
  if(remember&&!/^(了|吗|什么|哪些|哪儿|没)/u.test(remember[2]))return {op:remember[1]?"promote" as const:"remember" as const,text:remember[2].trim()};
  const correct=text.match(/^(?:更正|纠正|修正)(?:这条)?(?:记忆)?[：:\s]*(.+?)(?:改成|改为|应为|应该是|为|=>|→|[：:])\s*(.+)$/u);
  if(correct)return {op:"correct" as const,query:correct[1].trim(),text:correct[2].trim()};
  const forget=text.match(/^(?:忘掉|忘记|删除记忆)(?:这条)?(?:记忆)?[：:\s]*(.*)$/u);
  if(forget)return {op:"forget" as const,query:forget[1].replace(/[。！!]$/u,"").trim()};
  const basis=text.match(/^(?:看一下|查看|打开|核对|查询)(?:这条)?(?:记忆)?(?:依据|原始依据|来源|原文)[：:\s]*(.*)$/u);
  if(basis)return {op:"basis" as const,query:basis[1].replace(/[。！!]$/u,"").trim()};
  const cited=text.match(/^(?:查看|打开|核对|查询)\s*(\[?R\d+\]?)\s*的?(?:依据|来源|原文)[。！!]?$/u);
  if(cited)return {op:"basis" as const,query:cited[1]};
}

export type AssistView={
  session:string;            // 本次整理，绑定 owner、project 和决定修订号
  revision:number;           // 整理时的决定修订号
  reply:string;              // 一句话回复
  question?:{text:string;options:string[]};   // 最多一个追问，options 不超过 3 个
  proposals:AssistProposal[];
  usage:{sent:string;model:string;calls:number;limit:number};  // 底部说明，例如「这段话和 3 条相关记录」
};
export type AssistProposal={
  id:string;
  op:"add"|"supersede"|"forget";
  target?:{id:string;statement:string;recordedAt:number};  // supersede、forget 时必填，必须是本轮发送过的决定
  kind:"decision"|"external";
  section?:BriefSection;
  statement:string;          // 不超过 500 字
  topic?:string;
  status:"proposal"|"confirmed";
  asOf?:string;              // YYYY-MM-DD；kind 为 external 时必填
};
export type AssistInput={owner:string;project:string;text:string;session?:string};
export type AssistSelection={owner:string;project:string;session:string;picks:{id:string;statement?:string}[]};
export type EnableMemory={level:"excerpts"|"full";persistent:boolean;policy:MemoryPolicy};
export interface LongTermMemoryApi {
  memoryAssist(input:AssistInput):Promise<AssistView>;
  memoryAssistApply(input:AssistSelection):Promise<{saved:number;revision:number}>;
  memoryAssistClose(session:string):Promise<void>;
  enableProjectMemory(owner:string,project:string,input:EnableMemory):Promise<MemoryView>;
  memoryV2(owner:string,project:string,lookup?:MemoryLookup):Promise<MemoryView>;
  memoryV2Change(owner:string,project:string,revision:number,action:MemoryAction):Promise<MemoryView>;
  legacyHistory(owner:string,project:string,action?:{select:string[]}|{undo:string}):Promise<{
    rows:{id:string;title:string;count:number;status:"new"|"same"|"conflict";fingerprint:string}[];
    skipped:number;batch?:string;
  }>;
  memoryV2Preview(owner:string,project:string):Promise<HistoryPreview>;
  memoryV2Original(owner:string,project:string,id:string,version?:number):Promise<Original[]>;
  memoryV2Command(owner:string,project:string,target:MemoryCommandTarget,text:string):Promise<MemoryFeedback>;
}
