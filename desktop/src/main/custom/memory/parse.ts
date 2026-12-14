import {projectLabel} from "../../../../../src/project-label";
import { documentSignature, extractDocument } from "../../../../../src/client/documents";
import type { Passage, SourceState } from "../../../shared/projects";
import { MAX_TEXT } from "./paths";

export const parserVersion = "visible-4";
export type Extraction = { state:Exclude<SourceState,"pending">; passages:Passage[]; reason?:string };
export const unsafeText = (s:string) => {
  const plain=s.normalize("NFKC").replace(/[\x60*~\u200b-\u200f\ufeff]/g,"").replace(/__+/g,"");
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\ufffd]/u.test(plain) ||
  /[a-z]{1,24}:\/\/[^\s\/:@]+:[^\s\/@]+@/i.test(plain) ||
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:ant-)?|AKIA|xox[baprs]-)[\w-]{12,}|(?:password|api[_ -]?key|access[_ -]?token|secret|authorization|口令|密码|私钥|密钥)[ \t]*["']?\s*(?:[:=|]|\n)\s*["']?\S{4,}/i.test(plain);
};

const refusal=(reason:string):Extraction=>({state:"skipped",passages:[],reason});

/** Keep adjacent pieces disjoint so paging a long text never repeats a paragraph. */
function splitText(text:string, emit:(body:string)=>void) {
  let from=0;
  while(from<text.length) {
    let end=Math.min(text.length,from+560);
    if(end<text.length) {
      let at=end;
      while(at>from+350 && !/[。！？；.!?;\n]/.test(text[at-1])) at--;
      if(at>from+350) end=at;
      const keyChar=(c:string)=>/[a-z0-9_\-‐‑‒–—−]/i.test(c.normalize("NFKC"));
      // A split inside H-010 would invent H-01. Keep long runs out of the index.
      if(keyChar(text[end-1]) && keyChar(text[end])) {
        let start=end;
        while(start>from && keyChar(text[start-1])) start--;
        if(start===from) throw new Error("unbounded identifier");
        end=start;
      }
      if(/[\uD800-\uDBFF]/u.test(text[end-1])) end--;
    }
    const slice=text.slice(from,end);
    if(slice.trim()) emit(slice);
    from=end;
  }
}
export function extractPlain(content:string,markdown:boolean):Extraction {
  if(unsafeText(content) || content.startsWith("%PDF-")) return refusal("非普通文本或存在敏感内容");
  if(markdown && /<!--|<\s*\/?[a-z][\w:-]*(?:\s|\/?>)|\shidden[\s=>]/i.test(content)) return refusal("含隐藏标记，请手动核对");
  let fence="";
  const passages:Passage[]=[];
  const headings:string[]=[];
  let first=1, last=1, block="";
  const flush=()=>{
    if(!block.trim()) return;
    const locator=first===last ? "第 "+first+" 行" : "第 "+first+"–"+last+" 行";
    splitText(block,text=>passages.push({part:passages.length,text,locator,heading:headings.filter(Boolean).join(" / ")||undefined}));
    block="";
  };
  const lines=content.split(/\r\n?|\n/);
  if(lines.length>100_000) return refusal("行数超过安全上限");
  for (const [i,line] of lines.entries()) {
    const marker=markdown && /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if(marker) {
      if(!fence) fence=marker[1];
      else if(marker[1].startsWith(fence) && !marker[2].trim()) fence="";
    }
    const title=markdown && !fence && /^(#{1,6})\s+(.+)/.exec(line);
    if (!line.trim() || title || (block && block.length+line.length>560)) flush();
    if (!line.trim()) continue;
    if (title) { headings.length=title[1].length-1; headings.push(projectLabel(title[2].trim(),128)); }
    if (!block) first=i+1;
    last=i+1;
    block+=(block ? "\n":"")+line;
  }
  flush();
  if(!passages.length) return refusal("没有可读文字");
  if(passages.length>20_000) return refusal("片段数量超过安全上限");
  return {state:"ready",passages};
}
export async function parseDocument(bytes:Uint8Array,kind:string,signal?:AbortSignal):Promise<Extraction> {
  signal?.throwIfAborted();
  if(kind==="md" || kind==="txt"){
    if(bytes.length>MAX_TEXT) return refusal("文本超过大小上限");
    let text:string;
    try { text=new TextDecoder("utf-8",{fatal:true}).decode(bytes); }
    catch { return refusal("仅支持 UTF-8 文本"); }
    try {return extractPlain(text,kind==="md");}
    catch {return refusal("存在超长连续标识符，需手动核对");}
  }
  if(kind!=="docx" && kind!=="pdf") return refusal("此格式仅支持手动打开");
  if(documentSignature(kind,bytes)!=="document") return refusal("加密或文件类型不符");
  try {
    const result=await extractDocument(bytes,kind,{signal,indexing:true,limits:{maxTextChars:1_200_000,timeoutMs:15_000,softTimeoutMs:11_000,heapMb:384,memoryGrowthBytes:512*1024*1024}});
    const visible=result.visible;
    signal?.throwIfAborted();
    if(result.truncated || !visible?.blocks.length) return refusal(kind==="pdf" ? "扫描、遮盖或无可核验的文本页" : "无可核验的正文");
    const passages:Passage[]=[];
    if(unsafeText(visible.blocks.map(b=>b.text).join("\n"))) return refusal("可能含敏感内容，请手动核对");
    for(const block of visible.blocks) {
      if(unsafeText(block.text) || unsafeText(block.heading??"")) return refusal("可能含敏感内容，请手动核对");
      splitText(block.text,text=>passages.push({part:passages.length,text,locator:"第 "+block.number+(kind==="pdf"?" 页":" 段"),heading:block.heading}));
    }
    if(passages.length>20_000) return refusal("片段数量超过安全上限");
    if(visible.omitted) return {state:"partial",passages,reason:kind==="pdf" ?
      "有 "+visible.omitted+" 页无法核验，未自动读取" : "仅列可核验正文，已排除隐藏、修订或附属内容"};
    return {state:"ready",passages};
  } catch {
    signal?.throwIfAborted();
    return {state:"failed",passages:[],reason:"加密、结构不支持或解析超过限制"};
  }
}
