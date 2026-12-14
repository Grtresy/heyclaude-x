import type { DisplayPreferences } from "../../../src/project-context";
import type { Citation } from "./projects";

export type MemoryOptions={
  enabled:boolean;
  preferences:DisplayPreferences;
  history:boolean;
  extract:boolean;
  background:boolean;
};
export type MemorySettings=MemoryOptions & {revision:number;projectPreferences:boolean};
export type Support={citation:Citation;name:string;locator:string;quoteHash:string};
export type Decision={
  id:string;
  kind:"decision"|"external";
  topic?:string;
  statement:string;
  asOf?:string;
  recordedAt:number;
  confirmedAt?:number;
  status:"proposal"|"confirmed"|"superseded";
  enabled:boolean;
  support?:Support;
  supersedes?:string;
};
export type DecisionView=Decision & {stale?:boolean;conflict?:boolean};
export type Decisions={revision:number;records:DecisionView[]};
export type DecisionInput={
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
  | {op:"confirm"|"forget";id:string}
  | {op:"toggle";id:string;enabled:boolean};
export type DecisionRequest={revision:number;request:string;project:string;action:DecisionOperation};
export interface KnowledgeApi {
  memorySettings(project?:string):Promise<MemorySettings>;
  saveMemorySettings(revision:number,options:MemoryOptions,project?:string,projectPreferences?:boolean):Promise<void>;
  projectDecisions(project:string):Promise<Decisions>;
  updateDecision(request:DecisionRequest):Promise<void>;
}
