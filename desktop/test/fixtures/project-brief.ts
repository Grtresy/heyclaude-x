import type {TestContext} from "node:test";
import {randomUUID} from "node:crypto";
import {turnLab} from "./turn-lab";
import {ConversationEvidence} from "../../src/main/custom/memory/delivery";
import {PrivateHistory} from "../../src/main/custom/memory/history";
import {Knowledge} from "../../src/main/custom/memory/knowledge";
import type {SessionMeta} from "../../src/shared/types";
import type {DecisionInput} from "../../src/shared/knowledge";

// Synthetic corpus. No answer overlaps the project-free requests.
export const prompts=["继续上次的工作","我们接下来应该做什么","Pick up where we left off"];
export const materials=[
  ["目标","编写海外实践双语图册"],
  ["当前阶段","编辑部校对"],
  ["已完成","访谈稿已交付"],
  ["待定","照片发布授权尚未收到"],
  ["下一步","核对图注和署名"],
  ["约束","获准前禁止刊发肖像"],
  ["分工","阿榆负责版权联络"],
  ["重要资料","图注表见校样附录"],
  ["最近变化","封面改用线稿"],
] as const;
export const handoff=materials.map(([name,body])=>name+"："+body+"。").join("\n\n");
export function briefLab(t:TestContext) {
  const x=turnLab(t);
  const db={catalog:x.catalog,...x.db};
  const book=new Knowledge(db);
  const bank=new PrivateHistory("A",x.userData);
  const open=()=>new ConversationEvidence({db,book,bank:()=>bank,current:()=>true});
  const meta:SessionMeta={surface:"chat",id:randomUUID(),connectionId:"A",memoryIdentity:x.full.destination,conversationKey:randomUUID(),
    title:"",projectId:x.scope.id,workspace:x.root,model:"test",createdAt:1,updatedAt:1};
  const project=x.scope.id;
  const addRecord=(data:DecisionInput)=>book.update({project,revision:book.revision,request:randomUUID(),action:{op:"add",data}});
  return {...x,db,book,bank,open,meta,project,addRecord};
}
