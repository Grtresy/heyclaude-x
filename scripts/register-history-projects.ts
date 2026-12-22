import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {ProjectCatalog} from "../desktop/src/main/custom/memory/catalog";
import {managedRoots} from "../desktop/src/main/custom/chat-workspaces";
import {legalRelative,projectRoot} from "../desktop/src/main/custom/memory/paths";
import {readCheckpointed} from "../desktop/src/main/custom/memory/ledger";
import type {Scope} from "../desktop/src/main/custom/memory/paths";
const userData=path.join(os.homedir(),"Library/Application Support/heyClaude X");
const safety={userData,managedRoots:managedRoots(userData)};
const [op,...args]=process.argv.slice(2);
if(!args.length||!["preview","register"].includes(op))throw Error("Expected a folder selection");
const registered:Scope[]=JSON.parse(readCheckpointed(path.join(userData,"project-memory"),"catalog",8*1024*1024)).projects;
const selected=args.map(folder=>{
  const root=fs.realpathSync.native(folder);
  if(registered.some(p=>p.root===root))throw Error("Existing project");
  const location=projectRoot(root,safety,registered);
  // No unrelated documents enter the initial history run. Existing files stay in their original locations.
  const exclusions=fs.readdirSync(root,{withFileTypes:true}).filter(e=>legalRelative(e.name)&&
    (e.isDirectory()||e.isFile()&&e.name.toLowerCase().endsWith(".txt"))).map(e=>e.name);
  return {location,exclusions};
});
console.log("Validated project roots:",selected.length);
if(op==="register"){
  if(fs.lstatSync(path.join(userData,"SingletonLock"),{throwIfNoEntry:false}))throw Error("Close X before registering");
  const catalog=new ProjectCatalog(safety,()=>{throw Error("Local only")});
  for(const {location:{root,identity},exclusions} of selected){
    const p=catalog.add(root,identity,path.basename(root),["txt"]);
    for(const exclude of exclusions)catalog.configure(p.id,{exclude});
    if(catalog.get(p.id).excluded.length!==exclusions.length)throw Error("Project scope changed");
    console.log("Registered",p.name);
  }
}
