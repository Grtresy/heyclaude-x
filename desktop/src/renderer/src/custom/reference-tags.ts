import {createContext} from "react";
import type {Root,Element,ElementContent} from "hast";
import type {Components} from "react-markdown";

export type Mark={ref:string;index:number};
export type Summary={used:string[];missing:number;statement?:string};
type Anchor={mark?:Mark;summary?:Summary};
export const markOf=(n?:Element)=>n?.data as Anchor|undefined;
export const ReferenceDisplay=createContext<{plugin:ReturnType<typeof referencePlugin>;components:Components}|undefined>(undefined);
const skip=new Set(["a","pre","code","script","style","math","svg","kbd","samp","del"]);
const element=(tagName:string,marker:Anchor):Element=>({type:"element",tagName,properties:{},data:marker as Element["data"],children:[]});

/** Only prose in the final assistant answer can refer to client-issued, delivered evidence. */
function visible(node:ElementContent):string {
  if(node.type==="text")return node.value;
  if(node.type!=="element")return "";
  return node.tagName==="img"?String(node.properties.alt??""):node.children.map(visible).join("");
}
export function annotateReferences(root:Root,valid:ReadonlyMap<string,string>,source?:string):Summary {
  const positions:[number,number][]=[];
  const used:string[]=[];
  let missing=0;
  const rewrite=(node:ElementContent):ElementContent[]=>{
    if(node.type==="element"){
      if(node.tagName==="a"){
        const parts=visible(node).split(/(\[ {0,2}R\d{1,16} {0,2}\]|^ {0,2}R\d{1,16} {0,2}$)/g);
        if(parts.length>1){
          const plain:ElementContent[]=[];
          for(const [i,value] of parts.entries()){
            if(i%2){missing++;plain.push(element("sup",{mark:{ref:"",index:0}}));}
            else if(value)plain.push({type:"text",value});
          }
          return plain;
        }
      }
      if(!skip.has(node.tagName)&&!String(node.properties.className??"").includes("math"))
        node.children=node.children.flatMap(rewrite);
      return [node];
    }
    if(node.type!=="text"||!node.value.includes("["))return [node];
    const result:ElementContent[]=[];
    let start=0;
    for(const match of node.value.matchAll(/\[ {0,2}(R\d{1,16}) {0,2}\]/g)){
      if(match.index>start)result.push({type:"text",value:node.value.slice(start,match.index)});
      const ref=valid.get(match[1])??"";
      if(ref){
        if(!used.includes(ref))used.push(ref);
        const {start,end}=node.position??{};
        if(source&&start?.offset!=null&&source.slice(start.offset,end?.offset)===node.value){
          const at=start.offset+match.index;
          positions.push([at,at+match[0].length]);
        }
      }
      else missing++;
      result.push(element("sup",{mark:{ref,index:used.indexOf(ref)+1}}));
      start=match.index+match[0].length;
    }
    if(start<node.value.length)result.push({type:"text",value:node.value.slice(start)});
    return result;
  };
  for(const node of root.children)if(node.type==="element")rewrite(node);
  let statement=source;
  if(statement)for(const [from,to] of positions.reverse())statement=statement.slice(0,from)+statement.slice(to);
  const summary={used,missing,statement};
  root.children.push(element("footer",{summary}));
  return summary;
}

export function referencePlugin(valid:ReadonlyMap<string,string>,source?:string) {
  return ()=> (root:Root)=>{annotateReferences(root,valid,source);};
}
