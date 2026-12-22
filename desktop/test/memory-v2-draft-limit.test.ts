import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { organizeLab } from "./fixtures/memory-v2-organize";
import { publish } from "../src/main/custom/memory/v2/organize";
import { Recall } from "../src/main/custom/memory/v2/recall";
import { pageRows } from "../src/main/custom/memory/v2/view";

async function crowded(t:TestContext,merge=false) {
  const x=organizeLab(t),k=x.a.key;
  x.addTurn("展厅 EX-720 原定周三开放。");await x.extract();
  assert.equal(await x.run(({events})=>[{
    op:"quote",kind:"overview",event:events[0].id,title:"展厅",
  }]),"completed");
  const page=x.pages()[0];
  const second=merge?x.storage.transaction(()=>{
    const other=publish(x.graph,k,{op:"write",kind:"topic",title:"南门",
      text:"南门按时开放。",state:"requirement",events:page.events});
    x.queue.touch(k);
    return other;
  }):undefined;
  const update=x.addTurn("展厅改在周五开放。");await x.extract();
  assert.equal(await x.run(({events,pages})=>[{
    op:"write",kind:"overview",id:pages.find(p=>p.title==="展厅")!.id,
    replaces:merge?[pages.find(p=>p.title==="南门")!.id]:[],
    events:[events.find(e=>e.increment)!.id],state:"requirement",text:"候审安排。",
    title:"不应展示的草稿标题",review:true,
  }]),"completed");
  const draft=x.graph.pages(k,true).find(p=>p.review)!;
  assert.deepEqual(draft.expected,[page,...second?[second]:[]].map(({id,version})=>({id,version})));
  x.storage.transaction(()=>{
    for(let i=0;i<100;i++)publish(x.graph,k,{op:"write",kind:"topic",review:true,
      title:"其他草稿"+i,text:"另行安排。",state:"requirement",events:page.events});
    x.queue.touch(k);
  });
  const recent=x.graph.pendingRevisions(k);
  assert(recent.partial&&recent.limited&&!recent.targets.size);
  const read=(key="different",view?:"topics")=>new Recall(x.sources,x.full,x.current)
    .select("EX-720",key,new AbortController().signal,view);
  const desk=(query="EX-720")=>pageRows(x.controls,x.a,x.revision(),{query});
  return {x,k,page,second,draft,update,read,desk};
}

test("M4 a live revision still warns on the matching published page after 100 unrelated drafts",async t=>{
  const {page,draft,read}=await crowded(t);
  for(const data of [await read(),await read("different","topics")]){
    const prior=data.records.find(r=>r.link.id===page.id);
    assert(data.partial&&prior&&prior.item.excerpt===page.text);
    assert.match(prior.item.title,/有修订待复核/);
    assert(!JSON.stringify(data).includes(draft.title)&&!JSON.stringify(data).includes(draft.text));
  }
});

test("M3 an older pending revision warns on a search hit and links only visible increments",async t=>{
  const {page,draft,desk}=await crowded(t);
  const narrow=await desk();
  const prior=narrow.rows.find(r=>r.id===page.id);
  assert(narrow.partial&&prior&&prior.text===page.text);
  assert(prior.pendingRevision&&!prior.revisionEvents);
  assert(!JSON.stringify(narrow).includes(draft.title)&&!JSON.stringify(narrow).includes(draft.text));
  const wide=await desk("展厅");
  assert.deepEqual(wide.rows.find(r=>r.id===page.id)?.revisionEvents,draft.increments);
});

test("M4 overflowing the draft window never bypasses current-chat, source or grant checks",async t=>{
  const {x,k,page,update,read,desk}=await crowded(t);
  const key=update.meta.conversationKey!;
  const check=t.mock.method(x.sources,"read");
  const current=await read(key,"topics");
  assert(current.partial&&current.records.some(r=>r.link.id===page.id&&r.item.title===page.title));
  assert(!x.graph.pendingRevisions(k,key,[page.id]).targets.size);
  assert.equal(check.mock.callCount(),0);
  x.off.add(key);
  const unavailable=await read("different","topics");
  assert.equal(check.mock.callCount(),1);
  assert.equal(check.mock.calls[0].arguments[1].length,1);
  assert(unavailable.partial&&unavailable.records.some(r=>r.link.id===page.id&&r.item.title===page.title));
  const view=await desk();
  assert(view.partial&&view.rows.some(r=>r.id===page.id&&!r.pendingRevision&&!r.revisionEvents));
  x.queue.revoke(x.scope.id,x.a.auth.owner);
  await assert.rejects(read());
  await assert.rejects(async()=>desk());
});

test("M3 one target with 100 newer edits leaves a slot for another without growing the window",async t=>{
  const {x,k,page,draft,read}=await crowded(t);
  const other=x.storage.transaction(()=>{
    const other=publish(x.graph,k,{op:"write",kind:"topic",title:"南门",
      text:"南门按时开放。",state:"requirement",events:page.events});
    for(let i=0;i<100;i++)publish(x.graph,k,{op:"write",kind:"topic",review:true,id:other.id,
      title:"其他修订"+i,text:"南门改期。",state:"requirement",events:i===99?draft.events:page.events},
      new Set(draft.events));
    x.queue.touch(k);
    return other;
  });
  const usual=x.graph.pendingRevisions(k);
  assert(usual.limited&&!usual.targets.has(page.id));
  assert.equal(usual.targets.get(other.id)?.length,100);
  assert.deepEqual(x.graph.pendingRevisions(k,undefined,[]),usual);
  const ranked=x.graph.pendingRevisions(k,undefined,[other.id,page.id]);
  assert(ranked.partial&&ranked.limited);
  assert.equal(ranked.targets.get(other.id)?.length,99);
  assert.deepEqual(ranked.targets.get(other.id)?.[0].increments,draft.increments);
  assert.deepEqual(ranked.targets.get(page.id)?.map(b=>b.increments),[draft.increments]);
  assert((await read()).records.some(r=>r.link.id===page.id&&r.item.title.includes("待复核")));
});

test("M3 all targets of an older merged draft must still be current, including non-candidates",async t=>{
  const {x,k,page,second,draft,read}=await crowded(t,true);
  assert(second);
  const check=()=>x.graph.pendingRevisions(k,undefined,[page.id]);
  const before=check();
  assert.equal(before.targets.size,2);
  assert.equal(before.targets.get(page.id)?.[0],before.targets.get(second.id)?.[0]);
  x.storage.transaction(()=>{
    publish(x.graph,k,{op:"write",kind:"topic",id:second.id,title:"南门",
      text:"南门延时开放。",state:"requirement",events:draft.events});
    x.queue.touch(k);
  });
  assert(!check().targets.size);
  assert((await read("different","topics")).records.some(r=>r.link.id===page.id&&r.item.title===page.title));
});

test("M3 the first 100 distinct candidate revisions fit even when the first two pages share one",async t=>{
  const {x,k,page,second,draft}=await crowded(t,true);
  assert(second);
  const others=x.storage.transaction(()=>{
    const ids=Array.from({length:100},(_,i)=>{
      const row=publish(x.graph,k,{op:"write",kind:"topic",title:"分馆"+i,
        text:"分馆按时开放。",state:"requirement",events:page.events});
      publish(x.graph,k,{op:"write",kind:"topic",id:row.id,review:true,title:"草稿"+i,
        text:"另行安排。",state:"requirement",events:draft.events});
      return row.id;
    });
    x.queue.touch(k);
    return ids;
  });
  const ranked=x.graph.pendingRevisions(k,undefined,[page.id,second.id,...others]);
  assert(ranked.limited&&ranked.partial);
  assert.equal(ranked.targets.size,101);
  assert.equal(ranked.targets.get(page.id)?.[0],ranked.targets.get(second.id)?.[0]);
  assert(others.slice(0,99).every(id=>ranked.targets.has(id)));
  assert(!ranked.targets.has(others[99]));
  assert.equal(x.graph.pendingRevisions(k).targets.size,100);
});

test("M4 an unavailable latest draft keeps the original window's verified fallback and a newly matched page",async t=>{
  const x=organizeLab(t),k=x.a.key;
  const old="展厅 EX-720 周三开放。",valid="展厅改在周五开放。",lost="展厅调整至下周。";
  x.addTurn(old);const earlier=x.addTurn(valid),latest=x.addTurn(lost);
  await x.extract();assert.equal(await x.run(()=>[]),"completed");
  const event=(text:string)=>x.events().find(e=>e.text===text)!;
  const prior=event(old),good=event(valid),bad=event(lost);
  const ids=x.storage.transaction(()=>{
    const pages=Array.from({length:100},(_,i)=>publish(x.graph,k,{op:"write",kind:"topic",
      title:i?"分馆"+i:"展厅",text:i?"分馆按期开放。":old,state:"requirement",events:[prior.id]}));
    const draft=(n:number,e=good)=>publish(x.graph,k,{op:"write",kind:"topic",id:pages[n].id,
      review:true,title:"内部待审安排",text:"另行安排。",state:"requirement",events:[e.id]},new Set([e.id]));
    draft(99); // Outside the original 100. Its new slot used to evict the next row.
    for(let i=0;i<99;i++)draft(i);
    draft(0,bad);
    x.queue.touch(k);
    return pages.map(p=>p.id);
  });
  x.off.add(latest.meta.conversationKey!);
  const recent=x.graph.pendingRevisions(k);
  assert(recent.limited&&!recent.targets.has(ids[99]));
  assert.deepEqual(recent.targets.get(ids[0])?.map(b=>b.increments),[[bad.id],[good.id]]);
  const visible=[ids[0],ids[99]];
  const known=new Map(good.sources.map(id=>[id,true]));
  const verify=(drafts:typeof recent)=>x.sources.checkRevisions(x.a,drafts,visible,known);
  assert.deepEqual((await verify(recent)).verified.get(ids[0]),[good.id]);
  const read=t.mock.method(x.sources,"read");
  const ranked=x.graph.pendingRevisions(k,undefined,ids);
  const checked=await verify(ranked);
  assert(checked.partial&&ranked.limited);
  assert.equal(read.mock.callCount(),1);
  assert.deepEqual(checked.verified.get(ids[99]),[good.id]);
  assert.deepEqual(checked.verified.get(ids[0]),[good.id]);
  const query=(key="different")=>new Recall(x.sources,x.full,x.current)
    .select("EX-720",key,new AbortController().signal,"topics");
  const response=await query();
  assert(response.partial&&response.records.some(r=>r.link.id===ids[0]&&r.item.title.includes("待复核")));
  assert(!JSON.stringify(response).includes("内部待审安排"));
  assert(!(await query(earlier.meta.conversationKey!)).records.some(r=>r.item.title.includes("待复核")));
});

test("M3 repeated failed draft evidence spends one check before a displaced live fallback",async t=>{
  const x=organizeLab(t),k=x.a.key;
  const texts=["展厅周三开放。","展厅周五开放。","还需预约。","等书面答复。"];
  const sessions=texts.map(s=>x.addTurn(s));
  await x.extract();assert.equal(await x.run(()=>[]),"completed");
  const [old,good,bad1,bad2]=texts.map(text=>x.events().find(e=>e.text===text)!);
  const ids=x.storage.transaction(()=>["展厅","南门"].map(title=>publish(x.graph,k,{
    op:"write",kind:"topic",title,text:old.text,state:"requirement",events:[old.id],
  }).id));
  const ranked=()=>x.graph.pendingRevisions(k,undefined,ids);
  assert.deepEqual(ranked(),x.graph.pendingRevisions(k));
  const draft=(n:number,events:string[])=>publish(x.graph,k,{op:"write",kind:"topic",id:ids[n],
    title:"内部草稿",text:"候审安排。",state:"requirement",review:true,events},new Set(events));
  x.storage.transaction(()=>{
    draft(1,[good.id]);draft(0,[good.id]);
    x.queue.touch(k);
  });
  assert.deepEqual(ranked(),x.graph.pendingRevisions(k));
  x.storage.transaction(()=>{
    for(let i=0;i<99;i++)draft(0,i%2?[bad1.id,bad2.id]:[bad2.id,bad1.id]);
    x.queue.touch(k);
  });
  x.off.add(sessions[2].meta.conversationKey!);
  const read=t.mock.method(x.sources,"read");
  const check=await x.sources.checkRevisions(x.a,ranked(),ids,new Map());
  assert.equal(read.mock.callCount(),2);
  assert.deepEqual(read.mock.calls.map(c=>c.arguments[1].length),[2,1]);
  assert(check.partial);
  assert.deepEqual([...check.verified],ids.map(id=>[id,[good.id]]));
});

test("M3 displaced alternatives can reuse known evidence but cannot spend a 25th source",async t=>{
  const x=organizeLab(t),k=x.a.key;
  const sessions=Array.from({length:26},(_,i)=>x.addTurn("第"+i+"组按安排集合。"));
  await x.extract();
  const [good,...unavailable]=x.events();
  assert.equal(unavailable.length,25);
  const ids=x.storage.transaction(()=>{
    const pages=["甲组","乙组"].map(title=>publish(x.graph,k,{op:"write",kind:"topic",
      title,text:"按安排集合。",state:"requirement",events:[good.id]}));
    const draft=(n:number,e:typeof good)=>publish(x.graph,k,{op:"write",kind:"topic",id:pages[n].id,
      title:"候审安排",text:"另行通知。",state:"requirement",review:true,events:[e.id]},new Set([e.id]));
    draft(1,good);draft(0,good);
    for(let i=0;i<99;i++)draft(0,unavailable[i%25]);
    x.queue.touch(k);
    return pages.map(p=>p.id);
  });
  for(const s of sessions.slice(0,-1))x.off.add(s.meta.conversationKey!);
  const read=t.mock.method(x.sources,"read");
  const ranked=x.graph.pendingRevisions(k,undefined,ids);
  const check=await x.sources.checkRevisions(x.a,ranked,ids,new Map(good.sources.map(id=>[id,true])));
  assert(check.partial);
  assert.equal(read.mock.calls.reduce((total,c)=>total+c.arguments[1].length,0),24);
  assert.deepEqual([...check.verified],ids.map(id=>[id,[good.id]]));
});
