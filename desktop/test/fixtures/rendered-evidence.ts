import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {Root} from "hast";
import {markOf,referencePlugin,type Summary} from "../../src/renderer/src/custom/reference-tags";
import {mayHaveMath} from "../../src/renderer/src/math-loader";
import {remarkMathPlugins,rehypeMathPlugins} from "../../src/renderer/src/math";

/** Same markdown path as the final assistant message. Keep distinct IDs until scoring source spans. */
export function renderedEvidence(text:string,refs:string[]) {
  const math=mayHaveMath(text);
  const valid=new Map(refs.map(r=>[r,r]));
  let summary:Summary|undefined;
  const collect=()=> (root:Root)=>{
    const last=root.children.at(-1);
    if(last?.type==="element")summary=markOf(last)?.summary;
  };
  Markdown({children:text,remarkPlugins:[remarkGfm,...math?remarkMathPlugins:[]],
    rehypePlugins:[referencePlugin(valid,text),collect,...math?rehypeMathPlugins:[]]});
  if(!summary)throw Error("Missing reference summary");
  return {used:summary.used,missing:summary.missing};
}
