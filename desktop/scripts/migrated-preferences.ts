import path from "node:path";
import fs from "node:fs";
import {maintenanceConfig} from "../../scripts/maintenance-config";
import os from "node:os";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {DraftStore} from "../src/main/drafts";
import {writePrivateAtomic} from "../src/main/state-files";
import {uuid} from "../src/main/custom/chat-workspaces";
import {sha} from "../src/main/custom/memory/paths";
import {readCheckpointed} from "../src/main/custom/memory/ledger";

const config=maintenanceConfig();
const support=path.join(os.homedir(),"Library/Application Support");
const data=path.join(support,"heyClaude X");
const backup=fs.realpathSync.native(process.argv[2]);
assert(path.dirname(backup)===path.join(os.homedir(),"Applications/HCX Backups"));
const offline=()=>assert(!fs.lstatSync(path.join(data,"SingletonLock"),{throwIfNoEntry:false}));
offline();
function read(file:string){
  assert(fs.realpathSync.native(file)===file&&fs.lstatSync(file).nlink===1);
  return fs.readFileSync(file,"utf8");
}
const prior=path.join(backup,"project-memory");
const db=new DatabaseSync(path.join(prior,"long-term.sqlite"),{readOnly:true});
assert(db.prepare("PRAGMA quick_check").get()?.quick_check==="ok");
const head=db.prepare("SELECT head FROM control WHERE slot=1").get()?.head;
db.close();
assert(uuid(head));
const guards=path.join(backup,".memory-checkpoints");
const catHead=read(path.join(prior,"catalog.json.head"));
assert(catHead===sha(read(path.join(prior,"catalog.json"))));
function preserve(file:string,text:string){
 if(!fs.existsSync(file))writePrivateAtomic(file,text);
 assert(read(file)===text);
}
preserve(path.join(guards,"long-term.head"),head);
preserve(path.join(guards,sha(JSON.stringify(["project-memory","catalog"]))),catHead);
assert(!JSON.parse(readCheckpointed(prior,"catalog",8*1024*1024)).trusted?.length);
console.log("snapshot verified");
const old=path.join(support,"heyClaude");
const settings=path.join(data,"settings.json"),before=read(settings);
const current=JSON.parse(before),owner=current.selectedConnectionId;
const source=JSON.parse(read(path.join(old,"settings.json")));
const oldId=source.selectedConnectionId;
assert(uuid(owner)&&uuid(oldId));
const prefs=source.sidebarByConnection[oldId];
const pin=config.pinnedProject;
assert(prefs.groupBy==="project"&&prefs.pinnedProjects.length===1&&prefs.pinnedProjects[0].endsWith("/"+config.oldPinName)&&!prefs.pinnedSessions.length);
assert(JSON.parse(readCheckpointed(path.join(data,"project-memory"),"catalog",8*1024*1024)).projects.some((p:{root:string})=>p.root===pin));
const base=path.join(data,"servers",owner);
const registry=path.join(base,"context-imports");
const drafts=JSON.parse(read(path.join(old,"servers",oldId,"drafts.json"))).drafts;
const file=path.join(base,"drafts.json");
assert(read(file)===read(path.join(backup,"drafts.json")));
const target=new DraftStore({file});
const mappings=new Map<string,string>();
for(const id of Object.keys(drafts)){
 if(!uuid(id))continue;
 const files=fs.readdirSync(registry).map(dir=>path.join(registry,dir,id+".json")).filter(f=>fs.existsSync(f));
 assert(files.length===1&&!drafts[id].images);
 const dest=JSON.parse(read(files[0])).destination;
 assert(uuid(dest)&&JSON.parse(read(path.join(base,"sessions",dest+".json"))).meta.id===dest&&!target.get(dest));
 mappings.set(dest,drafts[id].text);
}
assert(mappings.size===3&&!current.sidebarByConnection[owner]);
preserve(path.join(backup,"sidebar.json"),JSON.stringify(current.sidebarByConnection));
offline();
assert(read(settings)===before);
for(const [dest,text] of mappings)target.set(dest,text);
target.flushChecked();
const result=new DraftStore({file});
for(const [dest,text] of mappings)assert(result.get(dest)===text);
current.sidebarByConnection[owner]={groupBy:"project",pinnedProjects:[pin],pinnedSessions:[],collapsedGroups:[]};
writePrivateAtomic(settings,JSON.stringify(current));
assert(JSON.parse(read(settings)).sidebarByConnection[owner].pinnedProjects[0]===pin);
console.log("drafts",mappings.size,"pinned",1);
