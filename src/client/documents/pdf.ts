// Text of a PDF, page by page, with pdf.js (pdfjs-dist, legacy build) inside the document worker. Only the text
// layer is read: nothing is rendered, no font or image is decoded for display, no script in the PDF runs (pdf.js has
// no JavaScript engine here and eval is off), and nothing is fetched: the only files pdf.js can ask for are the
// character maps shipped with it, by name.
// Self-contained (no imports at run time): the function's source is the worker's code, see ../documents.ts.
import type { VisibleDocument } from "./visible.js";
import type { DocumentOutput, TextTools } from "./text.js";

export interface PdfConfig {
  /** file: URLs of pdf.min.mjs and pdf.worker.min.mjs, and the folder of the packed character maps. */
  moduleUrl: string;
  workerUrl: string;
  cmapDir: string;
  maxPages: number;
  indexing?:boolean;
  maxChars?:number;
  /** Date.now() after which no further page is started. */
  deadline: number;
}

export function createPdfExtractor(nodeRequire: NodeJS.Require, importModule: (url: string) => Promise<any>, text: TextTools) {
  const { say, fail } = text;
  return async (data: Uint8Array, out: DocumentOutput, config: PdfConfig): Promise<{ count: number; visible?:VisibleDocument }> => {
    const fs = nodeRequire("node:fs/promises") as typeof import("node:fs/promises");
    const path = nodeRequire("node:path") as typeof import("node:path");
    // pdf.js looks for the optional native canvas package through this hook when it loads, and reads files through
    // it later. Nothing here needs either: text extraction draws nothing.
    (process as { getBuiltinModule?: unknown }).getBuiltinModule = () => { throw new Error("not available while reading a PDF"); };
    let pdfjs: any;
    try { pdfjs = await importModule(config.moduleUrl); }
    catch (error) { throw fail(`PDF text extraction is not available in this client (pdf.js could not be loaded: ${String((error as Error)?.message ?? error).slice(0, 200)}).`, "这个客户端里读不了 PDF（pdf.js 没有加载成功）"); }
    pdfjs.GlobalWorkerOptions.workerSrc = config.workerUrl;

    class CharacterMaps {
      async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
        if (kind !== "cMapUrl" || !/^[A-Za-z0-9_-]{1,64}\.bcmap$/.test(filename)) throw new Error(`not available: ${kind}`);
        return new Uint8Array(await fs.readFile(path.join(config.cmapDir, filename)));
      }
    }

    let pdf: any;
    try {
      pdf = await pdfjs.getDocument({
        data, verbosity: 0, isEvalSupported: false, enableXfa: false, stopAtErrors: false,
        // The bytes are all here: no range requests, no streaming, no fetching of anything else.
        disableRange: true, disableStream: true, disableAutoFetch: true, useWorkerFetch: false,
        disableFontFace: true, useSystemFonts: false, useWasm: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
        cMapUrl: "cmaps/", cMapPacked: true, BinaryDataFactory: CharacterMaps,
      }).promise;
    } catch (error) {
      const name = String((error as Error)?.name ?? "");
      if (name === "PasswordException") throw fail("This PDF is password-protected (encrypted); it cannot be read without the password.", "这个 PDF 有密码保护，读不了");
      throw fail(`This is not a readable PDF: it is damaged or not a PDF (${String((error as Error)?.message ?? error).slice(0, 200)}).`, "不是可读的 PDF：文件已损坏或类型不对");
    }

    const total = Number(pdf.numPages) || 0;
    if (config.indexing) {
      // The text layer includes invisible runs. Admit only simple, unoccluded text pages.
      // Reject unknown operators (including paths, masks, images, transparency, layers or clipping).
      const plain = new Set(["beginText","endText","dependency","setFont","moveText","setLeading",
        "showText","nextLine","setTextMatrix","setLeadingMoveText","setCharSpacing","setWordSpacing",
        "save","restore","transform","setHScale","setTextRise","setTextRenderingMode","setFillRGBColor"].map(k=>pdfjs.OPS[k]));
      const visible:VisibleDocument={count:total,blocks:[],omitted:0};
      let budget=config.maxChars ?? 0;
      for(let n=1;n<=Math.min(total,config.maxPages);n++){
        if (Date.now()>config.deadline || budget<=0) break;
        const p=await pdf.getPage(n);
        try {
          if (p.rotate!==0 || (await p.getAnnotations()).length) continue;
          const {fnArray,argsArray}=await p.getOperatorList();
          if (!fnArray.length || !fnArray.every((code:number,i:number)=>{
            if (!plain.has(code)) return false;
            const args=argsArray[i];
            if (code===pdfjs.OPS.setTextRenderingMode) return args[0]===0;
            if (code===pdfjs.OPS.setFillRGBColor) return args[0]==="#000000" || (args[0]===0 && args[1]===0 && args[2]===0);
            if (code===pdfjs.OPS.setFont) {
              const font=p.commonObjs.get(args[0]);
              return !!font && !font.isType3Font && !font.error && args[1]>=4 && args[1]<=160;
            }
            if (code===pdfjs.OPS.transform) return [1,0,0,1,0,0].every((n,i)=>args[i]===n);
            if (code===pdfjs.OPS.setHScale) return args[0]>=50 && args[0]<=200;
            if (code===pdfjs.OPS.setCharSpacing || code===pdfjs.OPS.setWordSpacing) return args[0]>=0;
            if (code===pdfjs.OPS.showText) return Array.isArray(args[0]) && args[0].every((g:unknown)=>typeof g!=="number" || g<=120);
            if (code===pdfjs.OPS.setTextMatrix) {
              const m=typeof args[0]==="number" ? args : args[0];
              return m[0]>0 && m[1]===0 && m[2]===0 && m[3]>0;
            }
            return true;
          })) continue;
          const content=await p.getTextContent({includeMarkedContent:true});
          let raw="",valid=true;
          const [l,b,r,t]=p.view;
          const boxes:{x:number;y:number;w:number;h:number}[]=[];
          if(content.items.length>3500) continue;
          for(const item of content.items) {
            if(typeof item.str!=="string") { valid=false; break; }
            const [a,c,d,e,x,y]=item.transform;
            if (item.str.trim() && (!(a>=3 && e>=3 && c===0 && d===0 && item.width>0 && item.height>=3) ||
                !(x>=l && y>=b && x+item.width<=r+0.01 && y+item.height<=t+0.01))) { valid=false; break; }
            if(item.str.trim()) {
              const w=item.width,h=item.height;
              if(boxes.some(q=>Math.min(x+w,q.x+q.w)-Math.max(x,q.x)>0.25*Math.min(w,q.w) &&
                  Math.min(y+h,q.y+q.h)-Math.max(y,q.y)>0.45*Math.min(h,q.h))) {valid=false;break;}
              boxes.push({x,y,w,h});
            }
            raw+=item.str+(item.hasEOL?"\n":"");
          }
          raw=raw.trim();
          if(valid && raw && !raw.includes("\ufffd") && raw.length<=budget) {
            visible.blocks.push({number:n,text:raw});
            budget-=raw.length;
          }
        } catch { /* a failed page is omitted, never treated as fully covered */ }
        finally { p.cleanup(); }
      }
      visible.omitted=total-visible.blocks.length;
      return {count:total,visible};
    }
    const heading = (from: number, to: number) => from === to ? `## 第 ${from} 页` : `## 第 ${from}–${to} 页`;
    // Pages without text are held back: one line for a run of them, and one sentence when no page has any.
    let emptyFrom = 0, anyText = false, page = 1, unreadable = 0;
    const flushEmpty = (to: number) => {
      if (!emptyFrom) return;
      out.block([heading(emptyFrom, to)]);
      out.block([say(emptyFrom === to ? "(no text on this page; it may be a scanned image)" : "(no text on these pages; they may be scanned images)",
        emptyFrom === to ? "（这一页没有文字，可能是扫描的图片）" : "（这几页没有文字，可能是扫描的图片）")]);
      emptyFrom = 0;
    };
    for (; page <= total && page <= config.maxPages; page++) {
      if (out.full || Date.now() > config.deadline) break;
      let lines: string[] = [];
      try {
        const handle = await pdf.getPage(page);
        const content = await handle.getTextContent({ includeMarkedContent: false, disableNormalization: false });
        let raw = "";
        for (const item of content.items) {
          if (typeof item?.str !== "string") continue;
          raw += item.str;
          if (item.hasEOL) raw += "\n";
        }
        handle.cleanup();
        lines = text.lines(raw);
      } catch { unreadable++; }
      if (!lines.length) { emptyFrom ||= page; continue; }
      flushEmpty(page - 1);
      anyText = true;
      out.block([heading(page, page)]);
      out.block(lines);
    }
    const read = page - 1;
    if (total > 0 && read === 0) throw fail("Reading this PDF ran out of time before its first page; nothing was extracted.", "读取这个 PDF 超时，没有读到内容");
    if (!anyText) {
      out.block([read < total
        ? say(`No extractable text in the first ${read} of ${total} pages: they have no text layer and may be scanned images. The remaining pages were not read (page or time limit).`,
          `前 ${read} 页（共 ${total} 页）没有可提取的文字，可能是扫描的图片；后面的页没有读取`)
        : say(`No extractable text: none of the ${total} page${total === 1 ? "" : "s"} has a text layer; it may be scanned images. (There is no OCR here.)`,
          `没有可提取的文字：${total} 页都没有文字层，可能是扫描的图片`)]);
    } else {
      flushEmpty(read);
      if (read < total && !out.full) {
        out.block([say(`(${total - read} more pages not shown: the ${read >= config.maxPages ? "page" : "time"} limit for one PDF was reached)`, `（还有 ${total - read} 页没有显示：已到读取上限）`)]);
      }
    }
    if (unreadable && anyText) out.block([say(`(${unreadable} page${unreadable === 1 ? "" : "s"} could not be read: damaged content)`, `（有 ${unreadable} 页读不出来：内容已损坏）`)]);
    return { count: total };
  };
}
