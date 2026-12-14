import type {TestContext} from "node:test";
import {randomUUID} from "node:crypto";
import {mkdirSync,writeFileSync} from "node:fs";
import path from "node:path";
import type {ChatItem,SavedSession} from "../../src/shared/types";
import {projectLab} from "./project-lab";
import {sha} from "../../src/main/custom/memory/paths";
import {PrivateHistory} from "../../src/main/custom/memory/history";

export const question="当时改回乙城是因为次日有早会。";
export const makeTurn=(text:string,at:number):ChatItem[]=>[
  {id:randomUUID(),kind:"user",text,at,memorySource:true,delivery:"delivered"},
  {id:randomUUID(),kind:"assistant",text:"过程草稿",at},
  {id:randomUUID(),kind:"tool",name:"read_file",input:{path:"不可引用"},status:"done",result:"私有输出",at},
  {id:randomUUID(),kind:"assistant",text:"助手最终回复",at},
  {id:randomUUID(),kind:"turn",subtype:"success",at},
];
export function historyLab(t:TestContext) {
  const lab=projectLab(t);
  const {scope,userData}=lab;
  const at=Date.now(),id=randomUUID(),key=randomUUID(),owner="A",s={owner,identity:sha("S1"),project:scope.id};
  const data:SavedSession={meta:{id,title:"例会",workspace:"目录",model:"test",createdAt:at,updatedAt:at,
    connectionId:owner,conversationKey:key,surface:"chat",projectId:scope.id,memoryIdentity:s.identity},
    items:makeTurn(question,at),resume:{secret:"not-to-appear",sessionId:id,serverUrl:"local"}};
  const dir=path.join(userData,"sessions");
  mkdirSync(dir);
  const file=path.join(dir,id+".json");
  const save=()=>writeFileSync(file,JSON.stringify(data));
  save();
  const open=()=>new PrivateHistory(owner,userData);
  const bank=open();
  const include=()=>bank.include(s,id,key,async(n,m)=>!!n&&!!m);
  return {...lab,id,key,owner,s,file,open,bank,data,userData,save,include};
}
