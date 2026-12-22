/** Types safe for the desktop window. Project paths must never appear in a model or mobile frame. */
export const formats = ["md", "txt", "docx", "pdf"] as const;
export type Format = typeof formats[number];
export type AccessLevel = "local" | "excerpts" | "full";
/** Empty formats means a workspace without document indexing. Existing projects keep their allowlist. */
export type ProjectScope = { id: string; name: string; root: string; semantic?:boolean; rerank?:boolean; formats: Format[] };
export interface Project extends ProjectScope {
  enabled: boolean;
  excluded: string[];
  access: AccessLevel;
  persistent?:boolean;
  accessFolder?:string;
  unavailable?: boolean;
}
export type SourceState = "pending" | "ready" | "partial" | "skipped" | "failed";
export interface Source {
  id: string;
  version: string;
  name: string;
  kind: string;
  state: SourceState;
  reason?: string;
  observedAt: number;
  size: number;
  count: number;
}
export type Citation = Pick<Source,"id" | "version"> & { part: number; through?:number };
export type Passage = { part:number; limited?:boolean; through?:number; locator:string; text:string; heading?:string };
export type Match = Passage & { source:Source };
export type SemanticProgress={state:"off"|"pending"|"ready"|"limited"|"failed";done:number;total:number};
export interface Coverage {
  unindexed?:true;
  semantic?:SemanticProgress;
  total: number; complete: number; partial: number; skipped: number; failed: number; pending: number;
  ignored: number; clipped: boolean; scanning: boolean; lastScan?:number; error?:string;
}
export interface SourcePage { stamp?:string; sources: Source[]; total:number; coverage:Coverage }
export interface Reading { source:Source; passages:Passage[]; next?:number }
export interface SearchResult { truncated?:boolean; matches:Match[]; coverage:Coverage; method:string }

export interface ProjectApi {
  projects():Promise<Project[]>;
  projectModelInfo():Promise<{installed:boolean;present:boolean}>;
  installProjectModel():Promise<void>;
  deleteProjectModel():Promise<void>;
  pickProject():Promise<{root:string;ticket:string}|undefined>;
  createProject(ticket:string,name:string,formats?:Format[]):Promise<string>;
  configureProject(id:string,patch:{semantic?:boolean;enabled?:boolean;formats?:Format[];exclude?:string;include?:string}|"remove"|"rebuild"):Promise<void>;
  allowProject(id:string,owner:string,level:AccessLevel,pickFolder?:boolean,persistent?:boolean):Promise<void>;
  setProjectRanking(id:string,enabled:boolean):Promise<void>;
  refreshProject(id:string):Promise<void>;
  projectSources(id:string,offset?:number,limit?:number):Promise<SourcePage>;
  projectSearch(id:string,q:string,limit?:number):Promise<SearchResult>;
  projectRead(id:string,citation:Citation,limit?:number):Promise<Reading>;
  copyToProject(session:string,file:string,project:string):Promise<string|undefined>;
}

/** Local citation metadata. Do not persist extracted text or send this structure over the wire. */
export type LocalEvidence={
  ref:string;
  kind:import("../../../src/project-context").EvidenceKind|"memory";
  memoryV2?:{id:string;version?:number;kind:"overview"|"topic"|"experience"|"event"|"recent"|"declaration"|"source"};
  citation?:Citation;
  section?:import("../../../src/project-context").BriefItem["section"];
  overview?:boolean;
  record?:string;
  history?:import("./knowledge").HistoryLink;
  locator?:string;
  name?:string;
  observedAt:number;
  digest:string;
  fingerprint?:string;
  previous?:string;
  limited?:boolean;
  catalogue?:boolean;
  status?:import("../../../src/project-context").EvidenceItem["status"];
  conflict?:boolean;
  asOf?:string;
};
export type EvidenceReceipt={
  id:string;
  phase:"preparing"|"sent"|"received"|"limited"|"cancelled"|"unconfirmed";
  reason?:string;
  preferences?:boolean;
  overviewUnsupported?:true;
  overview?:{count:number;partial:boolean;bytes:number};
  personalCount?:number;
  memoryV2?:{count:number;partial:boolean;bytes:number};
  coverage?:"complete"|"partial"|"unavailable";
  changed?:boolean;
  refs:LocalEvidence[];
  calls:number;bytes:number;
};
