import { app, utilityProcess } from 'electron';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const dir = process.env.HC_PROBE_DIR;
app.setPath("userData", dir);
app.dock?.hide();
process.on("uncaughtException", error=>{console.error(error); app.exit(1)});
app.whenReady().then(() => {
assert(app.isPackaged);
const db = new DatabaseSync(join(dir,'db.sqlite'));
db.exec("PRAGMA journal_mode=WAL; CREATE VIRTUAL TABLE docs USING fts5(body); INSERT INTO docs VALUES ('before'); BEGIN");
const old = db.prepare("SELECT body FROM docs").get().body;
const child = utilityProcess.fork(join(app.getAppPath(),'reader.cjs'),[join(dir,'db.sqlite')],{stdio:'inherit'});
const timer = setTimeout(()=>{ child.kill(); app.exit(2); },12000);
child.once('message',result=>{
  assert.equal(old, 'before');
  assert.equal(db.prepare("SELECT body FROM docs").get().body,old);
  db.exec("COMMIT");
  assert.equal(db.prepare("SELECT body FROM docs").get().body,'after');
  assert.equal(result.match,1);
  assert.equal(result.journal,'wal');
  const report={electron:process.versions.electron,packed:app.isPackaged,asar:app.getAppPath().endsWith('.asar'),
    ...result,readerSnapshot:'before',afterCommit:'after'};
  assert(report.asar);
  writeFileSync(join(dir,'result.json'),JSON.stringify(report,null,2)+'\n');
  clearTimeout(timer);
  db.close();
  child.kill();
  app.exit(0);
});
}).catch(error=>{console.error(error); app.exit(1)});
