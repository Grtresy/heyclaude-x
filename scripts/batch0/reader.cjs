const {DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync(process.argv.at(-1));
db.exec("UPDATE docs SET body='after'");
const row=db.prepare("SELECT count(*) AS n FROM docs WHERE docs MATCH 'after'").get();
const journal=db.prepare("PRAGMA journal_mode").get().journal_mode;
const sqlite=db.prepare("SELECT sqlite_version() AS v").get().v;
db.close();
process.parentPort.postMessage({node:process.versions.node,sqlite,match:row.n,journal});
