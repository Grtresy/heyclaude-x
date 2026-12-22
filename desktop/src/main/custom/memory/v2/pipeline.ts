import { MemoryModelError, validMemoryResult, type MemoryModelInput } from "../../../../../../src/memory-model";
import { type Access, type Lease, type MemoryModel, type SourceRef } from "./contracts";
import { commitExtraction, extractInput, validateExtraction } from "./extract";
import { Sources } from "./sources";
import { obsolete } from "./sqlite";

export type Work = {
  refs:SourceRef[];
  input:MemoryModelInput;
  /** Parse before taking the SQLite write lock. Return only a synchronous commit. */
  validate:(text:string)=>()=>void;
};
export type Organizer=(a:Access,l:Lease)=>Work;

/** No model fallback and no await inside a database transaction. A task never sees a chat tool or session handle. */
export class Pipeline {
  constructor(readonly sources:Sources,private model:MemoryModel,private organize?:Organizer){}
  async one(a:Access,signal:AbortSignal) {
    const {queue,graph}=this.sources;
    signal.throwIfAborted();
    const lease=queue.lease(a);
    if(!lease)return "idle";
    try{
      const query=lease.kind==="extract"?"SELECT count(*) n FROM sources WHERE processed=0":
        "SELECT count(*) n FROM events WHERE covered=0 AND review=0 AND retired=0";
      const todo=graph.db.get<{n:number}>(query+" AND k=? AND id IN (SELECT value FROM json_each(?))",a.key,JSON.stringify(lease.ids));
      if(todo?.n!==lease.ids.length){
        // A duplicate or partially overlapping delivery cannot spend budget or advance any cursor.
        graph.db.run("DELETE FROM jobs WHERE k=? AND id=? AND token=?",a.key,lease.id,lease.token);
        return "obsolete";
      }
      let work:Work;
      const revision=lease.kind==="consolidate"?this.organize?.(a,lease):undefined;
      if(!revision&&lease.kind!=="extract")throw obsolete();
      const refs=revision?.refs??graph.sources(a.key,lease.ids);
      // A previous temporary grant may have left a file job behind.
      if(a.auth.persistent&&refs.some(r=>r.origin.kind==="file"))throw new MemoryModelError("denied");
      const snapshot=await this.sources.read(a,refs,signal);
      const valid=()=>!signal.aborted&&queue.owns(a,lease)&&snapshot.current();
      if(revision)work=revision;
      else {
        const atoms=refs.map(r=>snapshot.atoms.get(r.id)!);
        work={refs,input:extractInput(atoms),validate:text=>{
          const parsed=validateExtraction(text,atoms);
          return ()=>commitExtraction(graph,lease,atoms,parsed);
        }};
      }
      if(!valid())throw obsolete();
      let sent=false;
      const result=await this.model(work.input,{signal,valid,model:a.policy.model,onSend:()=>{
        if(sent||!valid())throw obsolete();
        queue.reserve(a,lease);
        sent=true;
      }});
      if(!sent||!validMemoryResult(result,{maxOutputTokens:4096}))
        throw new MemoryModelError("invalid");
      queue.meter(lease,result.usage);
      if(!valid())throw obsolete();
      const apply=work.validate(result.text);
      if(snapshot.dependencies.length)await this.sources.readers.files.validate(a.auth.projectId,snapshot.dependencies,a.auth.folder?.rel);
      if(!valid())throw obsolete();
      queue.finish(a,lease,apply);
      return "completed";
    }catch(error){
      const reason=signal.aborted||!queue.owns(a,lease)?"cancelled":error instanceof MemoryModelError?error.code:"failed";
      queue.fail(a,lease,reason);
      return reason;
    }
  }
}
