import { bigrams, exactKeys, normalize, retrievalQuery } from "../lexical";
import { sha } from "../paths";
import type { MemoryDatabase } from "./sqlite";
import type { MemoryLookup } from "../../../../shared/memory-v2";

// Candidate ranking only. A digest match never replaces the grant, text or provenance checks.
// Separate foreign keys remove every posting with its event or exact page version, including
// old versions, rolled-back imports and project removal. No extra copy of the original text.
export const lookupSchema = `
CREATE TABLE event_terms (
  k TEXT NOT NULL,id TEXT NOT NULL,term TEXT NOT NULL,
  PRIMARY KEY(k,id,term), FOREIGN KEY(k,id) REFERENCES events ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX event_term ON event_terms(k,term);
CREATE TABLE page_terms (
  k TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,term TEXT NOT NULL,
  PRIMARY KEY(k,id,version,term), FOREIGN KEY(k,id,version) REFERENCES pages ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX page_term ON page_terms(k,term);
PRAGMA user_version=3;`;

function terms(k:string,value:string,query=false){
  const text=normalize(value),exact=exactKeys(text).map(key=>"id:"+key);
  const all=query&&exact.length?exact:[...exact,...bigrams(text),...text.match(/[a-z0-9_-]{2,}/g)??[]];
  const distinct=[...new Set(all)];
  return (query?distinct.slice(0,64):distinct).map(term=>sha(k+":"+term).slice(0,24));
}
export function indexEvent(db:MemoryDatabase,k:string,id:string,body:string){
  db.run("INSERT INTO event_terms SELECT ?,?,value FROM json_each(?)",k,id,JSON.stringify(terms(k,body)));
}
export function indexPage(db:MemoryDatabase,k:string,p:{id:string;title:string;text:string;version:number}){
  db.run("INSERT INTO page_terms SELECT ?,?,?,value FROM json_each(?)",k,p.id,p.version,JSON.stringify(terms(k,p.title+"\n"+p.text)));
}
export function populateLookup(db:MemoryDatabase){
  for(const row of db.all<{k:string;id:string;body:string}>("SELECT k,id,body FROM events"))indexEvent(db,row.k,row.id,row.body);
  for(const row of db.all<{k:string;data:string}>("SELECT k,data FROM pages"))indexPage(db,row.k,JSON.parse(row.data));
}
export function lookup(k:string,kind:"event"|"page",options:MemoryLookup){
  const alias=kind==="event"?"e":"p";
  const keys=options.query?terms(k,retrievalQuery(options.query),true):[];
  const fields=kind==="event"?"id":"id,version";
  const join=keys.length?` LEFT JOIN (
    SELECT ${fields},count(*) score FROM ${kind}_terms WHERE k=? AND term IN
    (SELECT value FROM json_each(?)) GROUP BY ${fields}
    ) hits ON hits.id=${alias}.id`+(kind==="page"?" AND hits.version=p.version":""):"";
  return {join,params:keys.length?[k,JSON.stringify(keys)]:[],
    order:(options.focus?"("+alias+".id=?) DESC,":"")+(keys.length?"hits.score DESC,":""),
    focus:options.focus?[options.focus]:[]};
}
