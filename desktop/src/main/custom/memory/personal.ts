import {Ledger} from "./ledger";
import {sha} from "./paths";
import {safeMemoryText} from "./v2/conversations";
import {validContext} from "../../../../../src/project-context";
import type {PersonalProfile} from "../../../shared/knowledge";

type State=Omit<PersonalProfile,"scope">&{schema:1};
function validate(s:State){
  if(s.autoSince!==undefined&&(!Number.isSafeInteger(s.autoSince)||s.autoSince<=0)||
    s.autoProjects&&!s.autoProjects.every(id=>/^[0-9a-f]{64}$/.test(id)))throw Error("自动归纳授权无效");
  if(s.pending&&(!Array.isArray(s.pending)||s.pending.length>32||!s.pending.every(t=>safeMemoryText(t,180)))||
    s.origins&&(!Array.isArray(s.origins)||s.origins.length>48||!s.origins.every(o=>
      safeMemoryText(o.text,180)&&Array.isArray(o.ids)&&o.ids.length<=24&&o.ids.every(id=>/^[a-f0-9]{64}$/.test(id)))))throw Error("个人来源记录无效");
  if(typeof s.enabled!=="boolean"||!Array.isArray(s.items)||new Set(s.items).size!==s.items.length||
    !s.items.every(t=>safeMemoryText(t,180)&&t.trim()===t&&!/[\r\n]/.test(t))||
    s.items.length&&!validContext({items:[],personal:s.items}))
    throw Error("请检查个人记忆。最多 16 行，每行 180 字，合计 2 KiB。请移除重复内容和敏感信息。");
}

/** A user-confirmed profile. No project grant, path, surface or session name is part of the key. */
export class PersonalMemory {
  private ledger:Ledger<State>;
  readonly scope:string;
  constructor(home:string,owner:string,destination:string){
    this.scope=sha(JSON.stringify([owner,destination]));
    this.ledger=new Ledger<State>(home,"personal-"+this.scope,{schema:1,revision:0,enabled:false,items:[]},validate);
  }
  view():PersonalProfile {
    const {schema,...profile}=structuredClone(this.ledger.current);
    return {scope:this.scope,...profile};
  }
  read(){
    const {enabled,items,revision}=this.view();
    return {items:enabled?items:[],revision,valid:()=>this.ledger.matches(revision)};
  }
  save(p:PersonalProfile,imported?:PersonalProfile["origins"]){
    if(p.scope!==this.scope||!this.ledger.matches(p.revision))throw Error("连接或个人记忆已更新，请重新打开。");
    const state:State={schema:1,revision:p.revision,enabled:p.enabled,items:p.items};
    validate(state);
    this.ledger.change(s=>{
      const removed=[...s.items,...s.pending??[]].filter(t=>!p.items.includes(t)&&!p.pending?.includes(t));
      s.dismissed=[...new Set([...s.dismissed??[],...removed.map(sha)])].slice(-500);
      s.enabled=p.enabled;s.items=[...p.items];
      s.autoSince=p.enabled?p.autoSince:undefined;
      s.autoProjects=s.autoSince?p.autoProjects:undefined;
      s.pending=p.pending?.filter(t=>!s.items.includes(t));
      s.origins=(imported??s.origins)?.filter(o=>s.items.includes(o.text)||s.pending?.includes(o.text));
    },true);
    return this.view();
  }
}
