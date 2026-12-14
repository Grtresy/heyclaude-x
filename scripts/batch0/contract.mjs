// Local contract model. No server, SDK, user documents or network.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const {sources}=JSON.parse(readFileSync(new URL("cases.json",import.meta.url)));
const db=new DatabaseSync(":memory:");
db.exec("CREATE VIRTUAL TABLE chunks USING fts5(project UNINDEXED, id UNINDEXED, body UNINDEXED, terms)");
const pairs=text=>text.match(/[\p{Script=Han}]+/gu)?.flatMap(s=>[...s].slice(1).map((x,i)=>s[i]+x))??[];
const put=db.prepare("insert into chunks values(?,?,?,?)");
for(const [id,text] of Object.entries(sources))put.run("A",id,text,pairs(text).join(" "));
put.run("B","F2","不得外发","过夜");
const query=db.prepare("select id,body from chunks where project=? and chunks match ? order by rank limit 10");
const auth={project:"A",connection:"S1",epoch:1,enabled:true};
const version=new Map(Object.keys(sources).map(id=>[id,1]));
function tools(session){
  const handles=new Map(), cursors=new Map();
  function page(kind, cursor){
    if (cursor === undefined) return 0;
    const state=cursors.get(cursor);
    if (!state || state.kind!==kind) throw Error("denied");
    return state.offset;
  }
  function more(kind, offset) {
    const key=randomUUID();
    cursors.set(key,{kind,offset});
    return key;
  }
  function verify(){
    if(!auth.enabled || auth.epoch!==session.epoch || auth.project!==session.project ||
      auth.connection!==session.connection || !session.foreground) throw Error("denied");
  }
  function expose(rows){
    return rows.map(row=>{
      const ref=randomUUID();
      handles.set(ref,{...row,version:version.get(row.id)});
      return {ref,preview:row.body.slice(0,12)};
    });
  }
  return {
    project_list_sources(cursor){
      verify();
      const offset=page("list",cursor);
      const rows=db.prepare("select id,body from chunks where project=? order by rowid limit 21 offset ?").all(session.project,offset);
      return {items:expose(rows.slice(0,20)),next:rows.length>20?more("list",offset+20):null};
    },
    project_search(text){
      verify();
      const terms=pairs(text).slice(0,20);
      return terms.length?expose(query.all(session.project,terms.join(" OR "))):[];
    },
    project_read_source(ref,cursor){
      verify();
      const row=handles.get(ref);
      const offset=page(ref,cursor);
      if(!row || version.get(row.id)!==row.version || !Number.isSafeInteger(offset) || offset<0 || offset>=row.body.length) throw Error("denied");
      const end=offset+12;
      return {text:row.body.slice(offset,end),next:end<row.body.length?more(ref,end):null};
    }
  };
}
const ctx={...auth,foreground:true};
const t=tools(ctx);
const list=t.project_list_sources();
assert.equal(list.items.length,20);
assert(list.next);
const tail=t.project_list_sources(list.next);
assert.equal(tail.items.length,12);
assert.equal(tail.next,null);
const run=t.project_search("过夜");
assert.equal(run.length,1);
const ref=run[0].ref;
const first=t.project_read_source(ref);
assert(first.next);
assert.equal(first.text+t.project_read_source(ref,first.next).text,sources.F2);
assert(t.project_search("住宿").some(row=>row.preview.includes("是否改为")));
const denied=[];
function reject(name,op){assert.throws(op,/denied/);denied.push(name)}
reject("rawPath",()=>t.project_read_source("../../draft.md"));
reject("otherTurn",()=>tools({...ctx}).project_read_source(ref));
reject("otherProject",()=>tools({...ctx,project:"B"}).project_search("过夜"));
reject("otherConnection",()=>tools({...ctx,connection:"S2"}).project_list_sources());
reject("background",()=>tools({...ctx,foreground:false}).project_search("过夜"));
reject("wrongCursor",()=>t.project_read_source(ref,list.next));
version.set("F2",2);
reject("oldVersion",()=>t.project_read_source(ref,first.next));
const latest=t.project_search("过夜")[0];
auth.epoch++;
reject("revoked",()=>t.project_read_source(latest.ref));
db.close();
console.log(JSON.stringify({mode:"scripted, no model",sourcesVisible:list.items.length+tail.items.length,listPages:2,search:"过夜",read:"F2",pages:2,followUp:"住宿",denied},null,2));
