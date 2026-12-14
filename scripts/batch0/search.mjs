import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const file = readFileSync(new URL("cases.json", import.meta.url));
const { sources, queries, manualRewrites } = JSON.parse(file);
const caseSha256 = createHash("sha256").update(file).digest("hex");
const ids = Object.keys(sources);
const words = new Intl.Segmenter("zh-CN", { granularity: "word" });
const normalize = s => s.normalize("NFKC").toLowerCase();
const split = s => [...words.segment(normalize(s))].filter(x => x.isWordLike).map(x => x.segment);
const grams = s => normalize(s).split(/[^\p{Script=Han}]+/u).flatMap(part => {
  const chars = [...part];
  return chars.slice(1).map((c, i) => chars[i] + c);
});
const code = s => normalize(s).match(/\b[a-z]+-\d+\b/g) ?? [];
const db = new DatabaseSync(":memory:");
db.exec("CREATE VIRTUAL TABLE ft USING fts5(id UNINDEXED, words, pairs, codes)");
const insert = db.prepare("INSERT INTO ft VALUES(?,?,?,?)");
function add(id, s) {
  insert.run(id, split(s).join(" "), grams(s).join(" "), code(s).join(" "));
}
for (const id of ids) add(id, sources[id]);
const quote = term => '"' + term.replaceAll('"', '""') + '"';
const clause = (column, terms) => column + " : (" + [...new Set(terms)].map(quote).join(" OR ") + ")";
const find = db.prepare("SELECT id FROM ft WHERE ft MATCH ? ORDER BY bm25(ft,0,2,1,10),rowid LIMIT 20");
function search(q, pairsOnly = false) {
  const terms = split(q).filter(x => x.length > 1 || /[0-9]/.test(x));
  const keys = code(q);
  const expressions = [];
  if (keys.length && !pairsOnly) expressions.push(clause("codes", keys));
  else {
    if (terms.length && !pairsOnly) expressions.push(clause("words", terms));
    if (grams(q).length) expressions.push(clause("pairs", grams(q)));
  }
  return expressions.length ? find.all(expressions.join(" OR ")).map(row => row.id) : [];
}
const lexical = queries.map(([, q]) => search(q));
assert.deepEqual(lexical[0], ["F5"]);
assert.deepEqual(lexical[1], ["F6"]);
const ranks = { pairs: queries.map(([, q]) => search(q, true)), lexical };
const results = { caseSha256, node: process.versions.node, icu: process.versions.icu, models: {}, metrics: {} };
if (process.argv[2]) {
  const { models, caseSha256: hash, ...runtime } = JSON.parse(readFileSync(process.argv[2]));
  assert.equal(hash, caseSha256);
  results.runtime = runtime;
  for (const [model, { scores, ...stats }] of Object.entries(models)) {
    results.models[model] = stats;
    assert.equal(scores.length, queries.length);
    ranks[model] = scores.map(row => {
      assert.equal(row.length, ids.length);
      assert(row.every(Number.isFinite));
      return ids.slice().sort((a,b) => row[ids.indexOf(b)] - row[ids.indexOf(a)]).slice(0,20);
    });
    ranks["hybrid-" + model] = lexical.map((list,i) => {
      if (code(queries[i][1]).length) return list;
      const fusion = new Map();
      for (const channel of [list, ranks[model][i]]) {
        channel.forEach((id,j) => fusion.set(id, (fusion.get(id) ?? 0) + 1/(61+j)));
      }
      return [...fusion.keys()].sort((a,b) => fusion.get(b)-fusion.get(a));
    });
  }
}
for (const [strategy, lists] of Object.entries(ranks)) {
  const summary = {};
  for (const [i, [group, , ...expected]] of queries.entries()) {
    const m = summary[group] ??= { n: 0, allAt5: 0, failures: [] };
    m.n++;
    if (expected.every(id => lists[i].slice(0,5).includes(id))) m.allAt5++;
    else m.failures.push(i+1);
  }
  results.metrics[strategy] = summary;
}
results.topFive = queries.map(([, q], i) =>
  [q, Object.fromEntries(Object.entries(ranks).map(([k,v])=>[k,v[i].slice(0,5)]))]);
results.manualRewrites = manualRewrites.map(q => [q,search(q).slice(0,5)]);
results.performance = [];
for (const n of [1000, 10000]) {
  const start = performance.now();
  db.exec("BEGIN");
  for(let i=db.prepare("select count(*) as n from ft").get().n;i<n;i++) {
    add("dup"+i, sources[ids[i%ids.length]] + " 记录 " + i);
  }
  db.exec("COMMIT");
  const insertMs = performance.now()-start;
  const ms=[];
  for(let i=0;i<110;i++) {
    const t=performance.now();
    search(queries[i%queries.length][1]);
    if (i>=10) ms.push(performance.now()-t);
  }
  results.performance.push({n, insertMs:Math.round(insertMs), p95ms:+ms.sort((a,b)=>a-b)[94].toFixed(2)});
}
db.close();
console.log(JSON.stringify(results,null,2));
