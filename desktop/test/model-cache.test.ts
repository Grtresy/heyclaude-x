import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ModelCache } from "../src/main/model-cache";

test("model list survives restart, scoped to owner and destination", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-models-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const restart = () => new ModelCache(owner => path.join(root, owner, "models.json"));
  const cache = restart();
  assert.deepEqual(cache.read("one", "a"), { models: [] });
  cache.save("one", "a", [{ id: "opus", name: "Opus" }]);
  const latest = cache.read("one", "a");
  assert.ok("updatedAt" in latest && latest.updatedAt);
  assert.equal(latest.models[0].id, "opus");
  assert.deepEqual(restart().read("one", "a"), latest);
  assert.deepEqual(restart().read("one", "b"), { models: [] });
  assert.deepEqual(restart().read("two", "a"), { models: [] });
  cache.save("one", "a", []);
  assert.deepEqual(restart().read("one", "a").models, []);
  cache.clear("one");
  assert.deepEqual(restart().read("one", "a"), { models: [] });
});
