// A storage constraint, measured consistently in UTF-16 code units in the renderer and main process.
export const DRAFT_MAX_CHARS=100_000;
export const draftLimitMessage="这次输入过长，原稿已保留。请拆成几段，或将长文作为文件导入。";
export function checkDraftLength(text:string|undefined){
  if(text!==undefined&&text.length>DRAFT_MAX_CHARS)throw new Error(draftLimitMessage);
}
