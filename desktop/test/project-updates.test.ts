import test from "node:test";
import assert from "node:assert/strict";
import {installFakeDom} from "./fixtures/fake-dom";
const {document}=installFakeDom({});
const React=await import("react");
const {createRoot}=await import("react-dom/client");
const {useProjectRead}=await import("../src/renderer/src/custom/useProjectRead");

test("coalesce progress, preserve a slow result, and abandon a superseded query",async t=>{
  const requests:{query:string;done:()=>void}[]=[],resolved:string[]=[];
  function Search({q,tick}:{q:string;tick:number}){
    useProjectRead([q],tick,0,async alive=>{
      await new Promise<void>(done=>requests.push({query:q,done}));
      if(alive())resolved.push(q);
    });
    return null;
  }
  const root=createRoot(document.createElement("div") as unknown as HTMLElement);
  t.after(async()=>{await React.act(()=>root.unmount());});
  const render=(q:string,tick:number)=>React.act(()=>root.render(React.createElement(Search,{q,tick})));
  const next=()=>new Promise(r=>setTimeout(r,8));
  await render("问题",1);
  await next();
  for(let i=2;i<=8;i++)await render("问题",i);
  assert.equal(requests.length,1);
  requests[0].done();await next();
  assert.deepEqual(resolved,["问题"]);
  assert.equal(requests.length,2);
  await render("新问题",9);await next();
  requests[1].done();requests[2].done();await next();
  assert.deepEqual(resolved,["问题","新问题"]);
  assert.equal(requests.length,3);
});
