// Validate the saved report (or a fresh search run) without downloading any weights.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const fixture = readFileSync(new URL("cases.json", import.meta.url));
const { sources, queries } = JSON.parse(fixture);
const read = name => JSON.parse(readFileSync(new URL("../../docs/v1/evidence/" + name + ".json", import.meta.url)));
const baseline = read("search");
const report = process.argv[2] ? JSON.parse(readFileSync(process.argv[2])) : baseline;
assert.equal(report.caseSha256, createHash("sha256").update(fixture).digest("hex"));
assert.equal(report.topFive.length, queries.length);
assert.equal(Object.keys(report.metrics).length, 6);
for (const strategy of Object.keys(report.metrics)) {
  const counts = {};
  for (const [i, [group, q, ...expected]] of queries.entries()) {
    assert.equal(report.topFive[i][0], q);
    const hits = report.topFive[i][1][strategy];
    assert(hits.length <= 5 && hits.length === new Set(hits).size);
    assert(hits.concat(expected).every(id => Object.hasOwn(sources, id)));
    const c = counts[group] ??= { n: 0, allAt5: 0, failures: [] };
    c.n++;
    if (expected.every(id => hits.includes(id))) c.allAt5++;
    else c.failures.push(i + 1);
  }
  assert.deepEqual(counts, report.metrics[strategy]);
  assert.deepEqual(counts, baseline.metrics[strategy]);
  console.log(strategy, Object.values(counts).reduce((n, c) => n + c.allAt5, 0), "/", queries.length);
}
assert.deepEqual(Object.keys(report.models).sort(), Object.keys(baseline.models).sort());
for (const [name, model] of Object.entries(report.models)) {
  assert.equal(model.revision, baseline.models[name].revision);
  assert.deepEqual(model.followups, baseline.models[name].followups);
}
const run = file => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url))]));
const lexical = run("search.mjs");
for (const key of ["pairs", "lexical"]) assert.deepEqual(lexical.metrics[key], report.metrics[key]);
assert.deepEqual(run("contract.mjs"), read("contract"));
const runtime = read("runtime");
assert(runtime.packed && runtime.asar && runtime.journal === "wal" && runtime.match === 1);
assert.equal(runtime.readerSnapshot, "before");
assert.equal(runtime.afterCommit, "after");
assert.equal(read("context").billableClaudeTokens, null);
const docs = read("documents");
assert.equal(Object.values(docs.index.counts).reduce((n, count) => n + count, 0), 300);
assert(docs.burst.refused > 0 && docs.exposure.docx.includes("HiddenRun"));
assert(docs.exposure.xlsx.includes("HiddenSheet") && docs.exposure.pptx.includes("SpeakerNotes"));
console.log("PASS saved evidence, live lexical and contract checks");
