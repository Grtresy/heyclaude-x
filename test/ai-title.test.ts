import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { latestAiTitle } from "../src/server/ai-title.js";
import { parseIsolatedTitle } from "../src/server/isolated-title.js";
import { cleanAiTitle, cleanSessionTitle } from "../src/protocol.js";

const line = (o: unknown) => JSON.stringify(o) + "\n";

test("the newest ai-title in Claude Code's transcript is the conversation's title", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyclaude-ai-title-"));
  try {
    const file = path.join(dir, "s.jsonl");
    writeFileSync(file, line({ type: "user", message: { content: "ai-title in a message is not a title" } })
      + line({ type: "ai-title", aiTitle: "第一个", sessionId: "s" }) + line({ type: "assistant" })
      + line({ type: "ai-title", aiTitle: "  更新后的\n标题 ", sessionId: "s" }) + line({ type: "ai-title", aiTitle: "" }) + '{"type":"ai-title","aiTi');
    assert.equal(latestAiTitle(file), "更新后的 标题", "the last complete, non-empty entry wins; a half-written line is skipped");
    writeFileSync(file, line({ type: "ai-title", aiTitle: "很早的" }) + "x".repeat(5000) + "\n" + line({ type: "assistant" }));
    assert.equal(latestAiTitle(file, 1000), undefined, "only the tail is read, and its cut first line is skipped");
    writeFileSync(file, line({ type: "summary", summary: "不是 ai-title" }));
    assert.equal(latestAiTitle(file), undefined);
    assert.equal(latestAiTitle(path.join(dir, "missing.jsonl")), undefined);
    writeFileSync(path.join(dir, "real.jsonl"), line({ type: "ai-title", aiTitle: "链接的目标" }));
    symlinkSync(path.join(dir, "real.jsonl"), path.join(dir, "link.jsonl"));
    assert.equal(latestAiTitle(path.join(dir, "link.jsonl")), undefined, "a symbolic link is not followed");
    assert.equal(latestAiTitle(dir), undefined, "a directory is not a transcript");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("titles either side shows are one line of at most 80 characters", () => {
  assert.equal(cleanSessionTitle("a\u0000b c\td"), "a b c d");
  assert.equal(cleanSessionTitle("   "), undefined);
  assert.equal(cleanSessionTitle(42), undefined);
  assert.equal(cleanSessionTitle("字".repeat(100)), "字".repeat(80));
});

test("generated titles remove only known labels and outer punctuation in either language", () => {
  for (const [raw, expected] of [
    ["会话标题：审查项目记忆页面易用性", "审查项目记忆页面易用性"],
    ["「對話標題：調整側欄！」", "調整側欄"],
    ["标题: “优化项目搜索”。", "优化项目搜索"],
    ["Session TITLE： 'Fix login timeout'.", "Fix login timeout"],
    ["Title: React: Cache invalidation", "React: Cache invalidation"],
    ["React：性能优化与缓存", "React：性能优化与缓存"],
    ["Fix C++ and .NET 8.0", "Fix C++ and .NET 8.0"],
    ["Title case in English", "Title case in English"],
  ]) {
    assert.equal(cleanAiTitle(raw), expected);
    assert.equal(parseIsolatedTitle(raw), expected);
    assert.equal(parseIsolatedTitle(JSON.stringify({title:raw})), expected);
  }
  assert.equal(parseIsolatedTitle('```json\n{\n"title": "Chat title: Fix login timeout"\n}\n```'), "Fix login timeout");
  assert.equal(cleanSessionTitle("标题：我的名字"), "标题：我的名字");
});

test("unusable isolated responses keep the provisional title", () => {
  for (const raw of ["", "标题：", "Title: ''", "null", "{}", '{"title":42}', '{"title":"x","other":1}',
    '{"title":"unfinished"', '["title"]', "Here is a title: Fix login", "以下是建议的标题：修复登录",
    "Title: <think>reasoning</think>", "first\nsecond", '{"title":"one\\ntwo"}', "a\u202eb",
    "字".repeat(33), "x".repeat(81)]) assert.equal(parseIsolatedTitle(raw), undefined, raw);
});
