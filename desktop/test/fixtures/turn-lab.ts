import type { TestContext } from "node:test";
import { projectLab } from "./project-lab";
import { ProjectIndex } from "../../src/main/custom/memory/project-index";
import { ProjectTurn,type SourceTurn } from "../../src/main/custom/memory/turn";
import { retrieve } from "../../src/main/custom/memory/retrieval";

export function turnLab(t:TestContext) {
  const lab=projectLab(t);
  const {scope,catalog}=lab;
  const index=new ProjectIndex(scope,catalog.home);
  t.after(()=>index.close());
  const db:ConstructorParameters<typeof ProjectTurn>[0]={
    authorize:a=>{if(!catalog.valid(a))throw new Error("revoked");},
    list:async(_,offset,limit)=>index.list(offset,limit),
    search:async(_,q,limit)=>retrieve(index,q,limit),
    read:async(_,c,limit)=>index.read(c.id,c.version,c.part,limit),
    validate:(_,refs)=>index.validate(refs),
  };
  const full=catalog.allow(scope.id,"A","full")!;
  const begin=(opt:Partial<SourceTurn>={})=>new ProjectTurn(db,{owner:"A",authorized:full,conversation:"c",message:"m",valid:()=>true,...opt});
  return {...lab,db,begin,index,full};
}
