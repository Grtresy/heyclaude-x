import type { TestContext } from "node:test";
import { projectLab } from "./project-lab";
import { ProjectIndex } from "../../src/main/custom/memory/project-index";
import { ProjectTurn,type SourceTurn } from "../../src/main/custom/memory/turn";
import { outline } from "../../src/main/custom/memory/outline";
import { retrieve } from "../../src/main/custom/memory/retrieval";

export function turnLab(t:TestContext) {
  const lab=projectLab(t);
  const {scope,catalog}=lab;
  const index=new ProjectIndex(scope,catalog.home);
  t.after(()=>index.close());
  const db:ConstructorParameters<typeof ProjectTurn>[0]&Pick<import("../../src/main/custom/memory/service").Projects,"outline">={
    authorize:a=>{if(!catalog.valid(a))throw new Error("revoked");},
    list:async(_,offset,limit,f,r)=>index.list(offset,limit,f,r),
    outline:async(_,folder)=>outline(index,folder),
    search:async(_,q,limit,folder)=>retrieve(index,q,limit,{folder}),
    read:async(_,c,limit,f)=>index.read(c.id,c.version,c.part,limit,f),
    validate:(_,refs,f)=>index.validate(refs,f),
  };
  const full=catalog.allow(scope.id,"A","full")!;
  const begin=(opt:Partial<SourceTurn>={})=>new ProjectTurn(db,{owner:"A",authorized:full,conversation:"c",message:"m",valid:()=>true,...opt});
  return {...lab,db,begin,index,full};
}
