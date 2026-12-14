import type { TestContext } from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {projectTemp} from "./project-temp";
import path from "node:path";
import { ProjectCatalog } from "../../src/main/custom/memory/catalog";
import { formats } from "../../src/shared/projects";

export function projectLab(t:TestContext) {
  const base=realpathSync(mkdtempSync(path.join(projectTemp(),"hc-project-")));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const create=(name:string)=>{ const dir=path.join(base,name); mkdirSync(dir,{mode:0o700}); return dir; };
  const root=create("橙色计划"),b=create("同名干扰"),userData=create("profile"),managed=create("managed");
  const safety={userData,managedRoots:[managed]};
  const profiles=new Map([["A","first"],["B","second"]]);
  const open=(write?:ConstructorParameters<typeof ProjectCatalog>[2])=>new ProjectCatalog(safety,owner=>{
    const endpoint=profiles.get(owner);
    if (!endpoint) throw new Error("missing");
    return endpoint;
  },write);
  const catalog=open();
  const add=(dir:string)=>catalog.add(dir,catalog.inspect(dir).identity,"同名项目",[...formats]);
  const scope=add(root);
  const file=(name:string,data:string|Buffer,dir=root)=>{
    const absolute=path.join(dir,name);
    mkdirSync(path.dirname(absolute),{recursive:true,mode:0o700});
    writeFileSync(absolute,data);
    return absolute;
  };
  return {base,root,b,userData,safety,managed,profiles,open,catalog,scope,add,file};
}
