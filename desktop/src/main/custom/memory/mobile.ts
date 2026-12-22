import type { ChatItem, SessionMeta, SessionAux } from "../../../shared/types";

/** Only the existing conversation is mirrored. Memory controls and local citation targets stay on the desktop. */
export function mobileItem(item:ChatItem):ChatItem {
  if(item.kind!=="user")return item;
  const {memorySource,memoryReceipt,memoryCommand,...rest}=item;
  return rest;
}
export function mobileMeta(meta:SessionMeta):SessionMeta {
  const {conversationKey,projectId,workspaceId,memoryIdentity,sshTarget,memoryOff,...rest}=meta;
  return rest;
}

export function mobileAux(aux:SessionAux):SessionAux {
  const {projectContext,retrieving,...rest}=aux;
  return rest;
}
