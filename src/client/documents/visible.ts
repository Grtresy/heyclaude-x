// Indexing is opt-in and narrower than explicit preview. The worker uses this function's own source.
import type { XmlTools } from "./xml.js";
import type { ZipArchive } from "./zip.js";

export interface VisibleBlock { number:number; text:string; heading?:string }
export interface VisibleDocument { blocks:VisibleBlock[]; omitted:number; count:number }
export async function visibleWord(zip:ZipArchive, xml:XmlTools, budget:number,label:(s:string,n:number)=>string):Promise<VisibleDocument> {
  const { scan,attr,decode,unescape } = xml;
  const reject=():never=>{throw new Error("unsupported Word structure");};
  async function part(name:string) {
    const entry=await zip.read(name);
    if (!entry || entry.truncated) return reject();
    const text=decode(entry.data);
    if (text.includes("\ufffd") || /<!DOCTYPE|<!ENTITY/i.test(text)) reject();
    return text;
  }
  if (!zip.has("word/document.xml") || zip.names.some(n=>/vbaProject|\/(?:embeddings|activeX)\/|\/altChunk/i.test(n))) reject();
  let main=0,declared=0;
  scan(await part("_rels/.rels"),(k,tag,s)=>{
    if(k!==1 && k!==3 || tag!=="Relationship" || !attr(s,"Type")?.endsWith("/officeDocument")) return;
    if(!["word/document.xml","/word/document.xml"].includes(attr(s,"Target")??"") ||
        (attr(s,"TargetMode")??"Internal")!=="Internal") reject();
    main++;
  });
  scan(await part("[Content_Types].xml"),(k,tag,s)=>{
    if(k!==1 && k!==3 || tag!=="Override" || attr(s,"PartName")!=="/word/document.xml") return;
    if(attr(s,"ContentType")!=="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml") reject();
    declared++;
  });
  if(main!==1 || declared!==1) reject();
  const hidden = new Set(["vanish","webHidden","specVanish","hideMark","hidden","collapsed"]);
  const unsafe=(name:string,props:string)=>hidden.has(name)
    || name==="highlight" && attr(props,"val")!=="none"
    || name==="shd" && !["auto","FFFFFF"].includes(attr(props,"fill")??"")
    || name==="color" && /^(?:fff(?:fff)?|f[89a-f]f[89a-f]f[89a-f])$/i.test(attr(props,"val")??"")
    || name==="sz" && Number(attr(props,"val"))<6;
  if (zip.has("word/_rels/document.xml.rels")) {
    scan(await part("word/_rels/document.xml.rels"),(k,tag,s)=>{
      if (k!==1 && k!==3 || tag!=="Relationship") return;
      if (attr(s,"Type")?.endsWith("/styles") && !["styles.xml","/word/styles.xml"].includes(attr(s,"Target")??"")) reject();
    });
  }
  type Style={parent?:string; hidden?:boolean; level?:number};
  const defaultStyles:string[]=[];
  const styles=new Map<string,Style>();
  if (zip.has("word/styles.xml")) {
    let active:Style|undefined,defaults=false;
    scan(await part("word/styles.xml"),(k,tag,s)=>{
      if(k===2 && tag==="style") {active=undefined; defaults=false;}
      if(k!==1 && k!==3) return;
      if(tag==="style"){
        const id=attr(s,"styleId")??"";
        if (!id || styles.has(id)) reject();
        styles.set(id,active={});
        defaults=["1","true","on"].includes(attr(s,"default")??"");
        if(defaults) defaultStyles.push(id);
      } else if(unsafe(tag,s)){
        if(!active || defaults) return reject();
        active.hidden=true;
      } else if(active && tag==="basedOn") active.parent=attr(s,"val");
      else if(active && tag==="outlineLvl") active.level=Number(attr(s,"val"));
      else if(active && tag==="name") {
        const m=attr(s,"val")?.match(/^(?:heading|标题)\s*([1-9])$/i);
        if(m) active.level=Number(m[1])-1;
      }
    });
  }
  function style(id:string|undefined) {
    const info:Style={};
    const seen=new Set<string>();
    while(id) {
      if(seen.has(id)) reject();
      seen.add(id);
      const value=styles.get(id);
      if(!value) return reject();
      info.hidden ||= value.hidden;
      info.level ??= value.level;
      id=value.parent;
    }
    return info;
  }
  for(const id of defaultStyles) if(style(id).hidden) reject();
  const doc=await part("word/document.xml");
  if(!/<w:document\b[^>]*\bxmlns:w=["']http:\/\/schemas\.openxmlformats\.org\/wordprocessingml\/2006\/main["']/.test(doc) || !/<w:body\b/.test(doc)) reject();
  const stack:string[]=[], blocks:VisibleBlock[]=[], titles:string[]=[];
  let count=0,omitted=zip.names.some(n=>/^word\/(?:header|footer|footnotes|endnotes|comments|media)/i.test(n)) ? 1 : 0;
  let para="",run="",runHidden=false,paraHidden=false,ignore=0,level:number|undefined;
  const suppressed = new Set(["del","moveFrom","sdt","customXml","AlternateContent","object","pict","drawing","txbxContent","comment","rPrChange","pPrChange","delText","delInstrText","smartTag"]);
  function end(tag:string) {
    if (stack.pop()!==tag) reject();
    if(ignore) { ignore--; return; }
    if(tag==="r") { if(runHidden) omitted++; else para+=run; run=""; }
    if(tag==="p") {
      const text=para.trim();
      if(paraHidden) omitted++;
      else if(text) {
        if ((budget-=text.length)<0 || blocks.length>=30_000) reject();
        if(level!==undefined && Number.isInteger(level) && level>=0 && level<=8) {
          titles.length=level; titles[level]=label(text,140);
        }
        blocks.push({number:count,text,heading:titles.filter(Boolean).join(" / ")||undefined});
      }
      para="";
    }
  }
  scan(doc,(k,tag,s)=>{
    if (k===2) { end(tag); return; }
    if (k>3) {
      if (!ignore && stack.at(-1)==="t" && stack.at(-2)==="r" && stack.includes("p")) run+=k===4?unescape(s):s;
      return;
    }
    if (stack.length>120) reject();
    if (ignore) ignore++;
    else if (suppressed.has(tag)) { ignore=1; omitted++; }
    else if (["fldChar","instrText","fldSimple","altChunk","moveFromRangeStart","delInstrText","noWrap"].includes(tag)) reject();
    else if (tag==="p") {
      if (!stack.includes("body") || stack.includes("p")) reject();
      count++; para=""; paraHidden=false; level=undefined;
    } else if (tag==="r" && stack.includes("p")) {
      if (stack.includes("r")) reject();
      run=""; runHidden=false;
    } else if (tag==="rStyle" || tag==="pStyle" || tag==="tblStyle") {
      const info=style(attr(s,"val"));
      if(tag==="pStyle") level=info.level;
      if(info.hidden) {
        if(tag==="tblStyle") reject();
        if(tag==="rStyle") runHidden=true;
        else paraHidden=true;
      }
    } else if (tag==="outlineLvl") level=Number(attr(s,"val"));
    else if (unsafe(tag,s)) {
      if (stack.includes("r")) runHidden=true;
      else if (stack.includes("p")) paraHidden=true;
      else reject();
    } else if (tag==="tab") run+="\t";
    else if (tag==="br" || tag==="cr") run+="\n";
    stack.push(tag);
    if (k===3) end(tag);
  });
  if(stack.length) reject();
  return {blocks,omitted,count};
}
