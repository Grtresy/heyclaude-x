import { extractDocument } from "../../src/client/documents.ts";
import { makeDocx, wordParagraph, makePdf, makeXlsx, makePptx, slideShape } from "../../test/fixtures/documents.ts";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

const row=(label,i=1,hidden=false)=>'<row r="'+i+'" '+(hidden?'hidden="1"':'')+'><c r="A'+i+'" t="inlineStr"><is><t>'+label+'</t></is></c></row>';
const sheet='<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" hidden="1"/></cols><sheetData>'+row('HiddenColumn')+'</sheetData></worksheet>';
const fixtures = {
  xlsx: makeXlsx([{name:'X',rows:row('Public')+row('HiddenRow',2,true)},{name:'Y',rows:row('HiddenSheet'),state:'hidden'},{name:'Z',rows:''}],{files:{'xl/worksheets/sheet3.xml':sheet}}),
  pptx: makePptx([{shapes:slideShape(['Public']),notes:['SpeakerNotes']},{shapes:slideShape(['HiddenSlide']),hidden:true}]),
  docx: makeDocx('<w:p><w:r><w:t>Public</w:t></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:t>HiddenRun</w:t></w:r></w:p>')
};
const report={exposure:{}};
for (const [kind, bytes] of Object.entries(fixtures)) {
  const { text }=await extractDocument(bytes,kind);
  assert(text.includes("Public"));
  report.exposure[kind]=text.match(/Hidden\w+|SpeakerNotes/g) ?? [];
}
const burst=await Promise.allSettled(Array.from({length:24},()=>extractDocument(fixtures.docx,'docx')));
const rejected=burst.filter(x=>x.status==='rejected');
assert(rejected.every(x=>/too many documents/i.test(x.reason.message)));
report.burst={sent:24,refused:rejected.length};

const root=await mkdtemp(join(tmpdir(),'hc-index-'));
const db=new DatabaseSync(join(root,'data.sqlite'));
try {
  const counts={md:120,docx:100,pdf:40,xlsx:40};
  const inputs=[];
  for(const [kind,count] of Object.entries(counts)) for(let i=0;i<count;i++){
    const f=join(root,i+'.'+kind);
    const line='Briefing '+i+' field trip status confirmed.';
    const bytes=kind==='md'?Buffer.from((line+' 乙城过夜，丙城往返。\n').repeat(30)):
      kind==='docx'?makeDocx(wordParagraph(line+' 乙城过夜，丙城往返。').repeat(10)):
      kind==='pdf'?makePdf([[line]]):makeXlsx([{name:'Travel',rows:row(line)}]);
    await writeFile(f,bytes);
    inputs.push({f,kind,size:bytes.length});
  }
  db.exec('PRAGMA journal_mode=WAL; CREATE VIRTUAL TABLE docs USING fts5(name UNINDEXED,body)');
  const add=db.prepare('INSERT INTO docs VALUES(?,?)');
  const segmenter=new Intl.Segmenter('zh-CN',{granularity:'word'});
  function index(key,body){
    const words=[...segmenter.segment(body)].filter(x=>x.isWordLike).map(x=>x.segment);
    const pairs=body.split(/[^\p{Script=Han}]+/u).flatMap(x=>[...x].slice(1).map((c,i)=>x[i]+c));
    add.run(key,words.concat(pairs).join(' '));
  }
  const start=performance.now();
  const times={};
  let high=process.memoryUsage().rss;
  const sample=setInterval(()=>{high=Math.max(high,process.memoryUsage().rss)},10);
  try {
    for (const [i,{f,kind}] of inputs.entries()) {
      const t=performance.now();
      const raw=await readFile(f);
      const body=kind==='md'?raw.toString():(await extractDocument(raw,kind)).text;
      assert(body.includes('Briefing'));
      index('doc'+i,body);
      times[kind]=(times[kind]??0)+performance.now()-t;
    }
  } finally {clearInterval(sample)}
  const elapsedMs=Math.round(performance.now()-start);
  assert.equal(db.prepare("SELECT count(*) AS n FROM docs WHERE docs MATCH 'briefing'").get().n,300);
  const t=performance.now();
  await writeFile(inputs[0].f,'a b c d '.repeat(12800));
  db.exec("BEGIN; DELETE FROM docs WHERE name='doc0'");
  index('doc0',await readFile(inputs[0].f,'utf8'));
  db.exec('COMMIT');
  report.index={counts,bytes:inputs.reduce((s,x)=>s+x.size,0),elapsedMs,byKindMs:Object.fromEntries(Object.entries(times).map(([k,v])=>[k,Math.round(v)])),
    sampledPeakMiB:Math.round(high/1048576),update100KiBms:Math.round(performance.now()-t)};
  console.log(JSON.stringify(report,null,2));
} finally {db.close();await rm(root,{recursive:true,force:true})}
