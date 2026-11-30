import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { renderPinned } from "../lib/core/kb.js";
import { LAYOUT, appendJsonl, at } from "../lib/core/store.js";

function sandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "autonomy-pinned-"));
}

function seedPins(root, rows) {
  for (const row of rows) appendJsonl(at(root, LAYOUT.evidenceLedger), row);
}

test("不传 sessionId 时保持原行为：所有未覆盖条目都进来", () => {
  const root = sandbox();
  seedPins(root, [
    { tool: "ops_bash", outcome: "error", head: "A 会话的失败", sessionId: "sess-a" },
    { tool: "pwsh", outcome: "error", head: "B 会话的失败", sessionId: "sess-b" },
  ]);
  const out = renderPinned(root);
  assert.ok(out.text.includes("A 会话的失败"));
  assert.ok(out.text.includes("B 会话的失败"));
});

test("传 sessionId 时只留本会话，别人的失败噪声不许进来", () => {
  const root = sandbox();
  seedPins(root, [
    { tool: "ops_bash", outcome: "error", head: "A 会话的失败", sessionId: "sess-a" },
    { tool: "pwsh", outcome: "error", head: "B 会话的失败", sessionId: "sess-b" },
  ]);
  const out = renderPinned(root, { sessionId: "sess-a" });
  assert.ok(out.text.includes("A 会话的失败"), "本会话的必须留着");
  assert.ok(!out.text.includes("B 会话的失败"), `别的会话不该出现：${out.text}`);
});

test("没有 sessionId 的老记录在过滤时保留 —— 字段缺失不等于不属于我", () => {
  const root = sandbox();
  seedPins(root, [
    { tool: "ops_bash", outcome: "error", head: "早期没有会话字段的记录" },
    { tool: "pwsh", outcome: "error", head: "别人的", sessionId: "sess-b" },
  ]);
  const out = renderPinned(root, { sessionId: "sess-a" });
  assert.ok(out.text.includes("早期没有会话字段的记录"));
  assert.ok(!out.text.includes("别人的"));
});

test("已有 coveredBy 的条目无论哪个会话都不出现", () => {
  const root = sandbox();
  seedPins(root, [
    { tool: "ops_bash", outcome: "error", head: "已落锚点的", sessionId: "sess-a", coveredBy: "A-001" },
  ]);
  const out = renderPinned(root, { sessionId: "sess-a" });
  assert.ok(!out.text.includes("已落锚点的"), out.text);
});

test("过滤后为空时给的是「暂无」而不是空字符串", () => {
  const root = sandbox();
  seedPins(root, [{ tool: "pwsh", outcome: "error", head: "别人的", sessionId: "sess-b" }]);
  const out = renderPinned(root, { sessionId: "sess-a" });
  assert.ok(out.text.includes("暂无"), out.text);
  assert.equal(out.count, 0);
});

test("副作用:仍然会写 PINNED.md（调用方依赖这个文件）", () => {
  const root = sandbox();
  seedPins(root, [{ tool: "ops_bash", outcome: "error", head: "x", sessionId: "sess-a" }]);
  renderPinned(root, { sessionId: "sess-a" });
  assert.ok(fs.existsSync(at(root, LAYOUT.kb, "PINNED.md")));
});
