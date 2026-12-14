import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import type {FSWatcher} from "node:fs";
import {ProjectWatch} from "../src/main/custom/memory/watch";
import type {Scope} from "../src/main/custom/memory/paths";

function watchLab(t:TestContext,fail=false) {
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const scope={id:"synthetic",root:"test",formats:["md"],enabled:true,excluded:["excluded"]} as Scope;
  const state={scans:0,closed:0,dirty:0,invalidated:[] as (string|undefined)[]};
  const watch=new EventEmitter();
  const index={
    scanning:false,
    invalidate(rel?:string){
      state.invalidated.push(rel);
      return !rel||rel==="folder"||rel==="known.md";
    },
  };
  let notify!:(event:string,name:string|null)=>void;
  const watcher=new ProjectWatch(scope,index,()=>state.dirty++,()=>state.scans++,(_,onEvent)=>{
    if(fail)throw Error("not available");
    notify=onEvent;
    return Object.assign(watch,{close(){state.closed++;}}) as FSWatcher;
  });
  t.after(()=>watcher.close());
  return {state,index,watcher,watch,notify,tick:(n:number)=>t.mock.timers.tick(n)};
}
test("constant activity in unrelated code does not postpone or repeat a needed scan",t=>{
  const {notify,tick,state}=watchLab(t);
  notify("change","known.md");
  assert.deepEqual(state.invalidated,["known.md"]);
  for(let i=0;i<100;i++){
    notify("change","code.ts");
    tick(75);
    if(i===2)assert.equal(state.scans,1);
  }
  assert.equal(state.scans,1);
  notify("change","excluded/doc.md");
  notify("change","new.md");
  tick(170);
  notify("rename","another.ts");
  tick(30);
  assert.equal(state.scans,2);
  assert.equal(state.dirty,2);
  assert(!state.invalidated.includes("excluded/doc.md"));
});
test("directory changes and lost filenames coalesce and do not cancel an active scan",t=>{
  const {notify,tick,state,index}=watchLab(t);
  index.scanning=true;
  notify("change","folder");
  notify("rename",null);
  notify("rename","moved");
  tick(200);
  assert.equal(state.scans,0);
  index.scanning=false;
  tick(200);
  assert.deepEqual(state.invalidated,["folder",undefined,"moved"]);
  assert.equal(state.scans,1);
});
test("the reconciliation period shortens after listener failure and no timers survive close",t=>{
  const {state,tick,watch,watcher,notify}=watchLab(t);
  tick(15_000);
  assert.equal(state.scans,0);
  watch.emit("error",new Error("watch lost"));
  assert.equal(state.closed,1);
  tick(200);
  assert.equal(state.scans,1);
  tick(14_800);
  assert.equal(state.scans,2);
  watcher.close();
  notify("change","known.md");
  tick(120_000);
  assert.equal(state.scans,2);
});
test("fall back to polling when the OS does not offer recursive watching",t=>{
  const {state,tick}=watchLab(t,true);
  tick(15_000);
  assert.equal(state.scans,1);
});
