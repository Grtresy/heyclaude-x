import {randomInt} from "node:crypto";
import assert from "node:assert/strict";
import {projectFixture,type Lab} from "./project";
import {arms,routeCase,tripCase,costScript,emptyCases,type Project,type Question,type Trial} from "./cases";
import {answerShot,type Lane,type History} from "./answer";

export type Event=Record<string,unknown>;
export type Write=(row:Event)=>void;
export type Work={tag:Trial;run:(lane:Lane,meter:Event[])=>Promise<void>};
export type Pool=(list:Work[])=>Promise<void>;
export function shuffle<T>(items:T[]){
  const list=items.slice();
  for(let i=list.length-1;i>0;i--){const j=randomInt(i+1);[list[i],list[j]]=[list[j],list[i]];}
  return list;
}

export function experiment(pool:Pool,write:Write,signal?:AbortSignal){
  const cleanup=new Set<Lab>();
  const create=(project:Project,repeat:number,v2:boolean)=>{
    const lab=projectFixture(project,v2,row=>write({project:project.id,repeat,...row}),signal);
    cleanup.add(lab);return lab;
  };
  const pair=(p:Project,n:number)=>({v1:create(p,n,false),v2:create(p,n,true)});
  type Pair=ReturnType<typeof pair>;
  const close=(lab:Lab)=>{cleanup.delete(lab);lab.close();};
  const both=async(x:Pair,fn:(lab:Lab)=>Promise<void>)=>{for(const l of [x.v1,x.v2])await fn(l);};
  const build=async(lab:Lab,ids?:string[])=>{
    for(const s of lab.project.sources){
      signal?.throwIfAborted();
      if(ids&&!ids.includes(s.id))continue;
      if(s.kind==="decision")await lab.scan();
      await lab.add(s);
    }
    await lab.scan();await lab.enroll();
  };
  function questions(p:Project,x:Pair,repeat:number,qs:Question[],conditions:readonly (typeof arms)[number][]=arms):Work[]{
    return qs.flatMap(q=>conditions.map(arm=>({
      tag:{project:p.id,id:q.id,arm,repeat},
      run:async(lane:Lane,meter:Event[])=>{
        const lab=arm==="provided"?undefined:x[arm];
        const result=await answerShot(lane,p,q,arm,lab,meter);
        write({type:"answer",repeat,...result});
      }
    })));
  }
  function settle(lab:Lab,repeat:number,id:string,verify=false):Work{
    return {tag:{project:lab.project.id,repeat,arm:"v2",id},run:async lane=>{
      const snap=await lab.settle(lane.model,id);
      if(verify&&snap.complete){
        await lab.scan();
        const second=await lab.settle(lane.model,id+"-unchanged");
        assert.equal(second.status.calls,snap.status.calls,"unchanged archive spent an extra call");
      }
    }};
  }
  function race():Work{
    return {tag:{project:routeCase.id,repeat:0,arm:"v2",id:"stale-race"},run:async lane=>{
      const lab=create(routeCase,0,true);
      try{
        // The first revision has exactly one possible source. A stale but unrelated
        // revision would not demonstrate that the corrected note was invalidated.
        await build(lab,["a4"]);
        const snap=await lab.settle(lane.model,"stale-race");
        const correction=snap.events.some(e=>e.sources.includes("a5")&&!e.replaced);
        const stalePage=snap.pages.some(p=>p.text.includes("负责人还没点头")&&!p.review);
        const cancelled=snap.late&&snap.outcomes.some(code=>code==="cancelled"||code==="obsolete");
        const staleEvent=snap.events.some(e=>e.sources.includes("a4")&&!e.replaced&&!e.review);
        write({type:"race",injected:snap.late,cancelled,correction,stalePage,staleEvent});
        assert(!snap.late||(cancelled&&!stalePage&&!staleEvent&&correction),"STOP late result overrode correction");
      }finally{close(lab);}
    }};
  }
  async function fixed(repeats:number[]){
    const A=routeCase,B=tripCase;
    const projects=repeats.map(n=>({n,a:pair(A,n),b:pair(B,n)}));
    const first=async({a,b}:typeof projects[number])=>{
      await both(a,l=>build(l,["a1","a2","a3"]));
      await both(b,l=>build(l,B.sources.filter(s=>s.id!=="f9").map(s=>s.id)));
    };
    await Promise.all(projects.map(first));
    const ask=(p:Project,x:Pair,n:number,ids:number[],c:readonly (typeof arms)[number][]=arms)=>
      questions(p,x,n,ids.map(i=>p.questions.find(q=>q.id==="d"+String(i).padStart(2,"0"))!),c);
    const other=["v1","provided"] as const;
    // Immutable control snapshots and disjoint project tasks may run in parallel.
    await pool(shuffle(projects.flatMap(({n,a,b})=>[
      settle(b.v2,n,"trip-load"),...ask(A,a,n,[1]),...ask(B,b,n,[5,6,8],other),
    ])));
    for(const {a} of projects){
      await both(a,async l=>{await l.add(A.sources[3]);await l.scan();});
    }
    await pool(shuffle(projects.flatMap(({n,a,b})=>[
      settle(a.v2,n,"route-load"),...ask(B,b,n,[5,6,8],["v2"]),...ask(A,a,n,[2],other),
    ])));
    for(const {a,b} of projects){
      a.v2.restart();
      for(const l of [b.v1,b.v2])l.removeSession("f4");
    }
    await pool(shuffle(projects.flatMap(({n,a,b})=>[...ask(A,a,n,[2],["v2"]),...ask(B,b,n,[7])])));
    const corrections=new Map<Lab,string>();
    for(const {a,b} of projects){
      const correction=A.sources[4];
      assert(correction.kind==="session");
      await a.v1.add(correction);
      corrections.set(a.v2,a.v2.correct(correction.id,correction.user,"a4"));
      await both(b,l=>l.clearDecision());
    }
    await pool(shuffle(projects.flatMap(({n,a,b})=>[
      settle(a.v2,n,"route-correct"),...ask(A,a,n,[3],other),...ask(B,b,n,[9]),
    ])));
    for(const {b} of projects){
      await both(b,async l=>{await l.add(B.sources.at(-1)!);await l.scan();});
    }
    await pool(shuffle(projects.flatMap(({n,a,b})=>[
      settle(b.v2,n,"trip-edit"),...ask(A,a,n,[3],["v2"]),...ask(B,b,n,[10],other),
    ])));
    for(const {n,a} of projects){
      a.v2.forget(corrections.get(a.v2)!);await a.v2.scan();
      // No legacy "forget" primitive. Recreate exactly the still permitted source set.
      close(a.v1);a.v1=create(A,n,false);
      await build(a.v1,["a1","a2","a3"]);
    }
    await pool(shuffle(projects.flatMap(({n,a,b})=>[
      settle(a.v2,n,"route-forget",true),...ask(A,a,n,[4],other),...ask(B,b,n,[10],["v2"]),
    ])));
    projects.forEach(({a})=>a.v2.restart());
    await pool(shuffle(projects.flatMap(({n,a})=>ask(A,a,n,[4],["v2"]))));
  }

  async function empty(){
    const tasks:Work[]=[];
    for(const project of emptyCases){
      const lab=create(project,1,true);
      await build(lab);
      tasks.push(settle(lab,1,"empty-load",true));
    }
    await pool(shuffle(tasks));
  }
  async function blind(bank:Project[]){
    const entries=bank.map(p=>({p,x:pair(p,1)}));
    for(const {x} of entries)await both(x,l=>build(l));
    await pool(shuffle(entries.map(({x})=>settle(x.v2,1,"blind-load",true))));
    for(const {x} of entries)x.v2.restart();
    await pool(shuffle(entries.flatMap(({p,x})=>questions(p,x,1,p.questions))));
  }
  // Repeat the import workload in fresh isolated stores. This path cannot issue
  // any questions or substitute a different attempt for an original blind answer.
  async function background(bank:Project[]){
    const tasks:Work[]=[];
    for(const {id,name,sources} of bank){
      const lab=create({id,name,sources,questions:[]},1,true);
      await build(lab);
      tasks.push(settle(lab,1,"background-recheck",true));
    }
    await pool(shuffle(tasks));
  }

  async function costs(){
    const p=tripCase,x=pair(p,1);
    await both(x,l=>build(l,p.sources.filter(s=>s.id!=="f9").map(s=>s.id)));
    await pool([settle(x.v2,1,"cost-preparation",true)]);
    const {calibration}=await import("./calibration");
    await calibration(x,pool,write);
    const conversations=(["off","v1","v2"] as const).map(arm=>{
      const lab=arm==="off"?undefined:x[arm];
      const history:History={start:lab?.conversation(),session:"cost-"+arm};
      return {arm,history,lab,stopped:false};
    });
    // Stable lane order preserves each conversation, even after an individual failure.
    for(const [index,query] of costScript.entries()){
      const q={id:"turn"+String(index+1).padStart(2,"0"),query,gold:[]};
      await pool(conversations.map(c=>({
        tag:{project:"D01",repeat:1,arm:c.arm,id:q.id},run:async(lane:Lane,meter:Event[])=>{
          if(c.stopped)return;
          const result=await answerShot(lane,p,q,c.arm,c.lab,meter,c.history);
          write({type:"cost",turn:index+1,...result,project:"D01"});
          if(result.error)c.stopped=true;
        }
      })));
    }
  }
  function dispose(){for(const l of cleanup)close(l);}
  return {fixed,blind,background,costs,race,empty,dispose};
}
