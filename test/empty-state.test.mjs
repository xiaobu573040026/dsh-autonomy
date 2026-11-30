// 全新安装（空 .state 目录）时的口径测试。
//
// 为什么单独一个文件：我的开发库里有 9000 多行历史数据，所有既有测试都建在那上面，
// 「第一次装上插件、还没跑过任何东西」这个状态从来没被测过。2026-11-30 在空目录
// 手动跑了一遍全部只读命令，抓到两句话是假的：
//   · 结论保真度：100.0%（不可压条目 0 条）—— 0/0 被算成满值
//   · 自检：全部清爽 —— 一次都没查过，却说"都干净"
// 这两句都属于「不知道却给了个数字/结论」，比不显示更糟：用户会信。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { computeKpi, renderKpi } from "../lib/core/economics.js";
import { renderAudit, selfAudit } from "../lib/core/selfaudit.js";

function emptyState(label) {
  const dir = path.join(os.tmpdir(), `dsh-empty-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("空库的保真度是 null，不是 0 也不是 100%", () => {
  const dir = emptyState("kpi");
  const kpi = computeKpi(dir, { persist: false });
  assert.equal(kpi.unpinnableTotal, 0, "空库不该有不可压条目");
  assert.equal(kpi.fidelity, null, `0/0 只能返回 null，实际 ${JSON.stringify(kpi.fidelity)}`);
  assert.equal(kpi.fidelityLoose, null, "宽口径同理");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("空库的保真度印出来是「—」，不许印 100.0%（null * 100 会变成 0）", () => {
  const dir = emptyState("render");
  const text = renderKpi(dir);
  assert.match(text, /结论保真度：—（还没有不可压条目/, `实际：${text}`);
  assert.doesNotMatch(text, /100\.0%/, "空库不许出现满值");
  assert.doesNotMatch(text, /保真度：0\.0%/, "空库也不许出现 0%（那是另一个意思）");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("空库自检说「还没有可检查的数据」，不说「全部清爽」", () => {
  const dir = emptyState("audit");
  const result = selfAudit(dir);
  assert.match(result.verdict, /还没有可检查的数据/, `实际 verdict：${result.verdict}`);
  assert.doesNotMatch(result.verdict, /全部清爽/, "一次都没查过，不能说清爽");
  const text = renderAudit(result);
  assert.match(text, /还没有可检查的数据/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("对照组：真有数据时仍会说「全部清爽」，别把判据改死成永不清爽", () => {
  const dir = emptyState("control");
  const now = new Date().toISOString();
  // 一条已关闭的假设 + 一条闸门记录：足够让自检有东西可查、且没有任何坏账。
  fs.writeFileSync(
    path.join(dir, "pending.jsonl"),
    `${JSON.stringify({ id: "H-1", tool: "ops_bash", status: "refuted", createdAt: now, resolvedAt: now })}\n`,
  );
  fs.writeFileSync(
    path.join(dir, "gates.jsonl"),
    `${JSON.stringify({ ts: now, tool: "ops_bash", kind: "allow", level: "L0" })}\n`,
  );
  const result = selfAudit(dir);
  assert.ok(
    (result.stateFiles?.checked ?? []).reduce((sum, file) => sum + (Number(file.rows) || 0), 0) > 0,
    "对照组必须真的读到了行，否则这条测试是空的",
  );
  assert.doesNotMatch(result.verdict, /还没有可检查的数据/, `有数据时不该说没数据，实际：${result.verdict}`);
  fs.rmSync(dir, { recursive: true, force: true });
});
