import type { Citation, Reading, SearchResult, SourcePage } from "../../../shared/projects";
import type { Scope, Safety } from "./paths";

export interface Operations {
  outline: [{folder?:string},import("./outline").Outline];
  start: [{safety:Safety;scope:Scope},void];
  refresh: [{retry:boolean},void];
  list: [{folder?:string;readable?:string;offset?:number;limit?:number},SourcePage];
  search: [{folder?:string;rerank?:boolean;q:string;limit?:number},SearchResult];
  read: [{folder?:string;id:string;version:string;start?:number;limit?:number},Reading];
  validate: [{folder?:string;refs:Pick<Citation,"id"|"version">[]},void];
  stop: [{home:string;action:"close"|"purge"|"rebuild"},void];
}
export type Method=keyof Operations;
export type Request={ [K in Method]:{key:number;project:string;epoch:string;method:K;data:Operations[K][0]} }[Method];
export type Response={key:number;value?:Operations[Method][1];failure?:string}|{changed:string}|{deactivated:string;epoch:string};
