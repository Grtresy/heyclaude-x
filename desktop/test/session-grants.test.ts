import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { proposedGrant, SessionGrants } from "../src/main/custom/session-grants";

const root = path.resolve("demo");
const dir = { root, cwd: root, directoryVersion: 1 };
const update = (toolName: string, ruleContent?: string) => ({
  type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName, ruleContent }],
});

test("local grants require an unambiguous, matching suggestion for this call", () => {
  const rule = update("Bash", "npm test:*");
  const extra = update("mcp__local__write_file");
  for (const candidate of [null, undefined, extra, { ...rule, destination: "userSettings" },
    { ...rule, behavior: "deny" }, { ...rule, type: "replaceRules" }, { ...rule, rules: [null] },
    { ...rule, rules: [...rule.rules, ...extra.rules] }, update("Bash", "npm install:*"),
    update("Bash", "npm * test"), update("Bash", ""), update("mcp__other__bash", "npm test:*")])
    assert.equal(proposedGrant("bash", [candidate], dir, { command: "npm test" }), undefined);
  assert.equal(proposedGrant("bash", [rule, extra], dir, { command: "npm test" }), undefined);
  assert.equal(proposedGrant("bash", [update("mcp__local__bash")], dir, {})?.kind, "all");
});

test("exact and prefix commands differ, and directory changes invalidate scoped grants", () => {
  for (const suffix of ["", ":*", " *"]) {
    const scope = proposedGrant("bash", [update("mcp__local__bash", "npm test" + suffix)], dir, { command: "npm test" });
    assert.ok(scope);
    const grants = new SessionGrants();
    grants.add("bash", scope);
    assert.ok(grants.has("bash", { command: "npm test" }, 1));
    assert.equal(grants.has("bash", { command: "npm test -- --watch" }, 1), !!suffix);
    assert.equal(grants.has("bash", { command: "npm test" }, 2), false);
    assert.equal(grants.has("monitor", { command: "npm test" }, 1), false);
    for (const command of ["npm tester", "npm test; echo x", "npm test >file", "npm test `date`", "npm test *", "npm test \"arg\""])
      assert.equal(grants.has("bash", { command }, 1), false);
  }
});

test("file rules match only the specified edit tool, path and real subtree", { skip: process.platform === "win32" }, () => {
  const file = path.join(root, "src/a.ts");
  const input = { path: "src/a.ts" };
  for (const pattern of ["src/a.ts", "./src/a.ts", "/src/a.ts", "/" + file, "./src/**"]) {
    const grant = proposedGrant("edit_file", [update("Edit", pattern)], dir, input, file);
    assert.ok(grant);
    const grants = new SessionGrants();
    grants.add("edit_file", grant);
    assert.ok(grants.has("edit_file", input, 1, file));
    assert.equal(grants.has("write_file", input, 1, file), false);
    assert.equal(grants.has("edit_file", input, 1, path.join(root, "other.ts")), false);
    assert.equal(grants.has("edit_file", { path: "src-old/a.ts" }, 1, path.join(root, "src-old/a.ts")), false);
    assert.equal(grants.has("edit_file", { path: "src/b.ts" }, 1, path.join(root, "src/b.ts")), pattern.endsWith("/**"));
  }
  for (const pattern of ["src/*.ts", "src/**/a.ts", "src/../src/a.ts", "~/src/a.ts", "a.ts", "../demo/src/a.ts"])
    assert.equal(proposedGrant("edit_file", [update("Edit", pattern)], dir, input, file), undefined);
});
