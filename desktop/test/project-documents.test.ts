import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { makeDocx, makePdf, wordParagraph, wordTable, WORD_STYLES } from "../../test/fixtures/documents";
import { parseDocument } from "../src/main/custom/memory/parse";
import { extractDocument } from "../../src/client/documents";

test("UTF-8 text, Markdown section, long Unicode lines, invalid and sensitive material",async()=>{
  const long="段".repeat(559)+"🎒"+"长句".repeat(560);
  const result=await parseDocument(Buffer.from("# 项目\n## 航班\n\n"+long),"md");
  assert.equal(result.state,"ready");
  assert.equal(result.passages.at(-1)?.heading,"项目 / 航班");
  assert.equal(result.passages.at(-1)?.locator,"第 4 行");
  assert.equal(result.passages.filter(p=>p.locator==="第 4 行").map(p=>p.text).join(""),long);
  for(const bytes of [Buffer.from([255]),Buffer.from("NO\0DATA"),Buffer.from("api_key: EXAMPLE_VALUE"),Buffer.from("%PDF-123")]) {
    assert.deepEqual((await parseDocument(bytes,"txt")).passages,[]);
  }
});
test("Word locators: direct, inherited and deleted runs, comments excluded; explicit preview unchanged",async()=>{
  const styles=WORD_STYLES.replace("</w:styles>",'<w:style w:type="character" w:styleId="gone"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="character" w:styleId="gone2"><w:basedOn w:val="gone"/></w:style></w:styles>');
  const body=wordParagraph("标题",{style:"Heading1"})+
    wordParagraph("正常文字",{raw:'<w:r><w:rPr><w:vanish/></w:rPr><w:t>DIRECT</w:t></w:r>'+
      '<w:r><w:rPr><w:rStyle w:val="gone2"/></w:rPr><w:t>INHERITED</w:t></w:r>'+
      '<w:del><w:r><w:delText>REDACTED</w:delText></w:r></w:del>'+
      '<w:moveFrom><w:r><w:t>OLD</w:t></w:r></w:moveFrom>'})+
    wordTable([["行程","回到乙城"]]);
  const data=makeDocx(body,{"word/styles.xml":styles,"word/comments.xml":"<comments>PRIVATE</comments>"});
  const parsed=await parseDocument(data,"docx");
  assert.equal(parsed.state,"partial");
  assert.deepEqual(parsed.passages.map(p=>p.text),["标题","正常文字","行程","回到乙城"]);
  assert.equal(parsed.passages[1].locator,"第 2 段");
  assert.equal(parsed.passages[3].heading,"标题");
  assert.match((await extractDocument(data,"docx")).text,/DIRECT/);
});
test("only verifiable Word: refuse ambiguous hidden defaults, unknown inherited style, fields and objects",async()=>{
  const hidden=WORD_STYLES.replace("</w:styles>","<w:docDefaults><w:vanish/></w:docDefaults></w:styles>");
  for (const doc of [
    makeDocx(wordParagraph("line"),{"word/styles.xml":hidden}),
    makeDocx(wordParagraph("line",{style:"unknown"})),
    makeDocx(wordParagraph("line",{raw:"<w:r><w:fldChar/></w:r>"})),
    makeDocx(wordParagraph("line"),{"word/embeddings/item.bin":"data"})
  ]) assert.deepEqual((await parseDocument(doc,"docx")).passages,[]);
  assert.deepEqual((await parseDocument(Buffer.alloc(24),"xlsx")).passages,[]);
  assert.deepEqual((await parseDocument(Buffer.alloc(24),"pptx")).passages,[]);
});
test("PDF: physical page, scan gap, no reading invisible, overpainted or encrypted material",async()=>{
  const mixed=await parseDocument(makePdf([["first"],[],["third"]]),"pdf");
  assert.equal(mixed.state,"partial");
  assert.deepEqual(mixed.passages.map(p=>p.locator),["第 1 页","第 3 页"]);
  assert.deepEqual(mixed.passages.map(p=>p.text),["first","third"]);
  const stream=(body:string)=>makePdf([["unused"]],{stream:{filter:"FlateDecode",data:deflateSync(Buffer.from(body))}});
  const ordinary="BT /F1 12 Tf 72 760 Td (visible) Tj ET";
  assert.equal((await parseDocument(stream(ordinary),"pdf")).state,"ready");
  for(const doc of [makePdf([[]]),makePdf([["sealed"]],{encrypt:true}),
    stream(ordinary.replace("12 Tf","12 Tf 3 Tr")),stream(ordinary+" 0 0 612 792 re f"),
    stream("1 1 1 rg "+ordinary),stream(ordinary.replace("72 760","-300 -900"))]) {
    assert.deepEqual((await parseDocument(doc,"pdf")).passages,[]);
  }
});

test("skip formatted labels, ambiguous main parts, inherited defaults, table values and overlapping PDF text",async()=>{
  for(const s of ["**密码**： DEMO1234","| 密码 | DEMO1234 |","ｐａｓｓｗｏｒｄ：DEMO1234","https://example:demo@sample.invalid","<!--private-->"]) {
    assert.equal((await parseDocument(Buffer.from(s),"md")).passages.length,0);
  }
  const fenced=await parseDocument(Buffer.from("# 标题\n~~~\n# 假标题\n~~~\n\n正文"),"md");
  assert.equal(fenced.passages.at(-1)?.heading,"标题");
  const hidden=WORD_STYLES.replace("</w:styles>",'<w:style w:styleId="Gone"><w:vanish/></w:style><w:style w:default="1" w:styleId="Normal"><w:basedOn w:val="Gone"/></w:style></w:styles>');
  for(const doc of [
    makeDocx(wordParagraph("旧版"),{"_rels/.rels":'<Relationships><Relationship Type="test/officeDocument" Target="word/other.xml"/></Relationships>'}),
    makeDocx(wordParagraph("旧版"),{"[Content_Types].xml":"<Types/>"}),
    makeDocx(wordParagraph("隐藏"),{"word/styles.xml":hidden}),
    makeDocx(wordParagraph("",{raw:'<w:r><w:rPr><w:highlight w:val="black"/><w:color w:val="000000"/></w:rPr><w:t>不显示</w:t></w:r>'})),
    makeDocx(wordTable([["密码：","DEMO_VALUE_123"]]))
  ]) assert.equal((await parseDocument(doc,"docx")).passages.length,0);
  const stream=(text:string)=>makePdf([["unused"]],{stream:{filter:"FlateDecode",data:deflateSync(Buffer.from(text))}});
  const left="BT /F1 12 Tf 72 760 Td (Example) Tj ET";
  assert.equal((await parseDocument(stream(left+" "+left.replace("Example","XXXXXXX")),"pdf")).passages.length,0);
  assert.equal((await parseDocument(stream("1 0 0 1 0 0 cm "+left),"pdf")).passages.length,1);
});

test("unverifiable Markdown HTML and extremely long identifiers remain manual-only",async()=>{
  for(const markup of ['<span style="display:none">不应提取</span>',"<details>旧记录</details>","<!-- 批注 -->"])
    assert.equal((await parseDocument(Buffer.from(markup),"md")).state,"skipped");
  const start=Date.now();
  const r=await parseDocument(Buffer.from("a".repeat(102400)),"md");
  assert.match(r.reason!,/标识符/);
  assert(Date.now()-start<1500);
});
