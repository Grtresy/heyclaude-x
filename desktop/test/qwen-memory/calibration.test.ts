// Synthetic usage and ACK streams only. Nothing in this file accepts an external endpoint.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import type {Lane} from "./answer";
import type {Event,Pool} from "./experiment";
import {modelName,type Project} from "./cases";
import {projectFixture} from "./project";
import {calibration} from "./calibration";
import {openLane} from "./transport";
import {fake,predicted} from "../fixtures/memory-v2-pipeline";

test("D01 pairs 45 real SDK requests and genuine desktop receipts against three synthetic histories",
  {timeout:100_000},async t=>{
    const project:Project={id:"sample",name:"Synthetic",sources:[],questions:[]};
    const labs={v1:projectFixture(project,false),v2:projectFixture(project,true)};
    t.after(()=>{labs.v1.close();labs.v2.close();});
    for(const lab of Object.values(labs)){
      const date="2026-10-01";
      await lab.add({kind:"file",id:"one",name:"sample.txt",text:"SYNTHETIC_MARKER",date});
      await lab.scan();
      await lab.add({kind:"decision",id:"two",file:"one",text:"SYNTHETIC_MARKER",status:"confirmed",date});
      await lab.add({kind:"session",id:"three",user:"SYNTHETIC_MARKER",date});
      await lab.scan();
      await lab.enroll();
    }
    await labs.v2.settle(fake((sources,data)=>sources?
      {events:sources.map(row=>predicted(row))}:{base:JSON.parse(data).base,changes:[]}),"synthetic");
    const root=await mkdtemp(path.join(tmpdir(),"calibration-"));
    let wrong=false;
    const wire:number[]=[];
    const server=createServer(async(req,res)=>{
      const parts:Buffer[]=[];
      for await(const chunk of req)parts.push(chunk);
      const data=Buffer.concat(parts),body=JSON.parse(data.toString());
      assert.equal(body.model,modelName);
      assert.equal(Number(req.headers["content-length"]),data.length);
      assert.deepEqual(body.tools,[]);
      const depth=body.messages.filter((v:any)=>v.role==="user").length;
      wire.push(depth);
      const references=JSON.stringify(body.messages).includes("<desktop_reference>");
      // At turn one the ordinary input delta and the total delta have opposite signs.
      // Next omit one counter first uniformly, then only in the reference arms.
      const usage=depth===1?{input_tokens:references?30:100,output_tokens:1,
        cache_read_input_tokens:references?100:0,cache_creation_input_tokens:0}:
        {input_tokens:100+depth,output_tokens:1,cache_read_input_tokens:depth-1,
          ...((depth===2||depth===3&&references)?{}:{cache_creation_input_tokens:0})};
      res.writeHead(200,{"content-type":"text/event-stream"});
      const emit=(type:string,data:object)=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
      emit("message_start",{message:{id:"msg_"+randomUUID(),type:"message",role:"assistant",model:modelName,content:[],
        usage}});
      emit("content_block_start",{index:0,content_block:{type:"thinking",thinking:""}});
      emit("content_block_delta",{index:0,delta:{type:"thinking_delta",thinking:"SYNTHETIC_PRIVATE"}});
      emit("content_block_delta",{index:0,delta:{type:"signature_delta",signature:"synthetic"}});
      emit("content_block_stop",{index:0});
      emit("content_block_start",{index:1,content_block:{type:"text",text:""}});
      for(const text of ["A",wrong?"CK ":"CK"])emit("content_block_delta",{index:1,delta:{type:"text_delta",text}});
      emit("content_block_stop",{index:1});
      emit("message_delta",{delta:{stop_reason:"end_turn"},usage:{output_tokens:4}});
      emit("message_stop",{});res.end();
    });
    const lanes:Lane[]=[],meters:Event[][]=[[],[],[]],out:Event[]=[];
    t.after(async()=>{
      await Promise.all(lanes.map(lane=>lane.close()));
      server.close();server.closeAllConnections();
      await rm(root,{recursive:true,force:true});
    });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const address=server.address();
    assert(address&&typeof address==="object");
    for(const meter of meters)lanes.push(await openLane("http://127.0.0.1:"+address.port,root,row=>meter.push(row)));
    const pool:Pool=async list=>{
      assert.deepEqual(list.map(w=>w.tag.arm),["off","v1","v2"]);
      assert(list.every(w=>w.tag.project==="D01"&&/^cal\d\d$/.test(w.tag.id)));
      await Promise.all(list.map((w,i)=>w.run(lanes[i],meters[i])));
    };
    await calibration(labs,pool,r=>out.push(r));
    assert.equal(out.find(e=>e.type==="calibration-stop")?.error,undefined);
    assert.equal(out.length,45);
    assert.deepEqual(wire,Array.from({length:45},(_,i)=>Math.floor(i/3)+1));
    assert(out.every(r=>r.type==="calibration"&&r.paired&&r.ack&&r.http===1));
    assert(out.every(r=>r.depth===r.turn&&r.output===4&&r.exposedTools===0));
    assert.deepEqual(out.slice(0,3).map(r=>[r.input,r.knownInput,r.extraInput,r.extraKnownInput,r.extraKnownInputPct]),
      [[100,100,0,0,0],[30,130,-70,30,30],[30,130,-70,30,30]]);
    assert(out.slice(0,3).every(r=>r.cacheKnown&&!r.cacheMatched&&r.sameCoverage));
    assert(out.slice(3,6).every(r=>r.cacheWriteMissing&&!r.cacheReadMissing&&!r.cacheKnown&&
      r.sameCoverage&&r.knownInput===103&&r.extraKnownInput===0));
    assert(out.slice(6,9).every(r=>!r.sameCoverage&&r.extraKnownInput===undefined&&r.extraKnownInputPct===undefined));
    assert(out.slice(9).every(r=>r.cacheMatched&&r.input===100+Number(r.turn)&&r.extraInput===0&&r.extraKnownInput===0));
    assert.equal(out[0].refCount,0);
    assert(Number(out[1].refCount)>0&&Number(out[2].refCount)>0);
    for(let i=0;i<45;i+=3)assert.equal(new Set(out.slice(i,i+3).map(r=>r.visibleHash)).size,1);
    assert.doesNotMatch(JSON.stringify([...out,...meters]),/SYNTHETIC|x-api-key/);
    wrong=true;
    const failed:Event[]=[];
    await calibration(labs,pool,r=>failed.push(r));
    assert.equal(failed.length,4);
    assert.equal(failed.at(-1)?.type,"calibration-stop");
    assert.equal(failed.at(-1)?.turn,1);
    assert(failed.slice(0,3).every(r=>!r.ack&&!r.paired&&r.extraInput===undefined&&r.extraKnownInput===undefined));
    assert.equal(wire.length,48);
    // A normal turn after the failed calibration gets a new SDK session, unaffected by its ACK policy.
    const ordinary=await lanes[0].chat({text:"Synthetic follow-up",v2:false,id:randomUUID()});
    assert.equal(ordinary.error,undefined);
    assert.equal(ordinary.text,"ACK ");
    assert.equal(wire.at(-1),1);
    wrong=false;
    for(const error of ["sdk_usage","history","system_mismatch","http"]){
      const failed:Event[]=[];
      const invalid:Pool=async list=>{
        await Promise.all(list.map(async(w,i)=>{
          const original=lanes[i];
          const lane=i===0?{...original,chat:async(p:Parameters<Lane["chat"]>[0])=>{
            const answer=await original.chat(p);
            const m=meters[i].at(-1)!;
            // Fault injection after the synthetic server has responded, before the pair is validated.
            if(error==="sdk_usage")m.output=999;
            if(error==="http")m.adaptiveHigh=false;
            if(error==="history")m.visibleHash="a".repeat(64);
            if(error==="system_mismatch")m.systemHash="b".repeat(64);
            return answer;
          }}:original;
          await w.run(lane,meters[i]);
        }));
      };
      await calibration(labs,invalid,r=>failed.push(r));
      assert.equal(failed.at(-1)?.type,"calibration-stop");
      assert.equal(failed.at(-1)?.error,error);
      assert.equal(failed.at(-1)?.turn,1);
      assert(failed.slice(0,3).every(r=>!r.paired&&r.extraInput===undefined));
    }
  });
