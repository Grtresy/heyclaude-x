import {createHash} from "node:crypto";
import path from "node:path";
import {EFFORT_LEVELS,MODEL_ID} from "../../../../src/protocol";
import type {DraftOptions} from "../../shared/types";
import {isObject} from "../state-files";

export type CodeStart={workspace:string;projectId?:string;options:DraftOptions;waiting?:string};
export const codePrefix=(origin:string)=>"first-code:"+createHash("sha256").update(origin).digest("hex")+":";
const id=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** No credentials, unverified paths to run, or authority to resume. Opening only prepares the editor. */
export function storedCodeStart(data:unknown):CodeStart|undefined {
  if(!isObject(data)||typeof data.workspace!=="string"||!path.isAbsolute(data.workspace)||data.workspace.includes("\0")||
    data.projectId!==undefined&&(typeof data.projectId!=="string"||!id.test(data.projectId))||
    !isObject(data.options))return;
  const options=storedOptions(data.options);
  if(!options)return;
  return {workspace:data.workspace,projectId:data.projectId,options,
    waiting:typeof data.waiting==="string"&&data.waiting.length<=200&&!data.waiting.includes(":")?data.waiting:undefined};
}

export function storedOptions(data:unknown):DraftOptions|undefined {
  if(!isObject(data))return;
  const {model,mode,effort,memoryOff}=data;
  if(typeof model!=="string"||model&&!MODEL_ID.test(model)||
    typeof mode!=="string"||!["auto","ask","acceptEdits","plan","bypass"].includes(mode)||
    effort!==null&&!EFFORT_LEVELS.some(e=>e===effort)||memoryOff!==undefined&&typeof memoryOff!=="boolean")return;
  return {mode:mode==="bypass"?"ask":mode,model,effort,...(memoryOff?{memoryOff:true}:{})} as DraftOptions;
}
