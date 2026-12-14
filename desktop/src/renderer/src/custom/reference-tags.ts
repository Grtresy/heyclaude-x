import {createContext} from "react";
import type {Root,Element,ElementContent} from "hast";
import type {Components} from "react-markdown";

export type Mark={ref:string;index:number};
export type Summary={used:string[];missing:number};
type Anchor={mark?:Mark;summary?:Summary};
export const markOf=(n?:Element)=>n?.data as Anchor|undefined;
export const ReferenceDisplay=createContext<{plugin:ReturnType<typeof referencePlugin>;components:Components}|undefined>(undefined);
const skip=new Set(["a","pre","code","script","style","math","svg","kbd","samp","del"]);
const element=(tagName:string,marker:Anchor):Element=>({type:"element",tagName,properties:{},data:marker as Element["data"],children:[]});

/** Only prose in the final assistant answer can refer to client-issued, delivered evidence. */
export function annotateReferences(root:Root,valid:ReadonlyMap<string,string>):Summary {
  const used:string[]=[];
  let missing=0;
  const rewrite=(node:ElementContent):ElementContent[]=>{
    if(node.type==="element"){
      if(node.tagName==="a"&&node.children.length===1&&node.children[0].type==="text"&&/^\[?R\d{1,16}\]?$/.test(node.children[0].value)) {
        missing++;
        return [element("sup",{mark:{ref:"",index:0}})];
      }
      if(!skip.has(node.tagName)&&!String(node.properties.className??"").includes("math"))
        node.children=node.children.flatMap(rewrite);
      return [node];
    }
    if(node.type!=="text"||!node.value.includes("[R"))return [node];
    const result:ElementContent[]=[];
    let start=0;
    for(const match of node.value.matchAll(/\[(R\d{1,16})\]/g)){
      if(match.index>start)result.push({type:"text",value:node.value.slice(start,match.index)});
      const ref=valid.get(match[1])??"";
      if(ref){if(!used.includes(ref))used.push(ref);}
      else missing++;
      result.push(element("sup",{mark:{ref,index:used.indexOf(ref)+1}}));
      start=match.index+match[0].length;
    }
    if(start<node.value.length)result.push({type:"text",value:node.value.slice(start)});
    return result;
  };
  for(const node of root.children)if(node.type==="element")rewrite(node);
  const summary={used,missing};
  root.children.push(element("footer",{summary}));
  return summary;
}

export function referencePlugin(valid:ReadonlyMap<string,string>) {
  return ()=> (root:Root)=>{annotateReferences(root,valid);};
}
