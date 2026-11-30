// 第 15 轮审查：状态文件被写坏 / 被外部改动时，系统是响亮失败还是静默降级？
//
// 背景（2026-11-30）：`readJsonl` 一直老实返回 `{ rows, skipped }`，`bin/api-report.mjs`
// 的 API 文档也写着「`skipped > 0` 表示有坏行，**必须报出来**，静默跳过等于把损坏伪装成
// 干净」——但 14 个调用点全都把 `skipped` 解构掉了。于是半行 JSON 会让条目静默消失：
// 保真度算出假值、闸门少一条记录，而没有任何出口说过一句话。
//
// 这组测试锁的是「坏了以后有没有人知道」，不是「怎么修」。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { at, readJsonlHealth, LAYOUT } from "../lib/core/store.js";
import { selfAudit } from "../lib/core/selfaudit.js";

function tmpState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-state-"));
}

function put(root, name, text) {
  const file = at(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

test("全部干净时 ok=true、坏行 0，且真的检查了多个 JSONL", () => {
  const root = tmpState();
  // 造数必须给出 ROW_SHAPES 要求的全部字段：gates 要 tool/kind/ts。
  // 少了 ts 会被判形状异常（第 16 轮起的校验），这条测试第一版就漏了 ts 而红过。
  put(root, LAYOUT.pending, `{"id":"H-001","tool":"bash","status":"open"}\n`);
  put(root, LAYOUT.gates, `{"callId":"c1","tool":"bash","kind":"allow","ts":"2026-11-30T00:00:00.000Z"}\n`);

  const health = readJsonlHealth(root);
  assert.equal(health.ok, true);
  assert.equal(health.totalSkipped, 0);
  assert.equal(health.corrupt.length, 0);
  assert.ok(health.checked.length >= 5, `应覆盖多个 JSONL，实际只检查了 ${health.checked.length} 个`);
  // 缺文件的应该算「0 行可读」而不是坏
  const missing = health.checked.find((x) => x.file === LAYOUT.recallHits);
  assert.equal(missing.skipped, 0, "文件不存在不等于坏行");
});

test("三种坏行都算坏，且如实报出条数（半行 / 非 JSON / 好行仍保留）", () => {
  const root = tmpState();
  put(
    root,
    LAYOUT.gates,
    [
      `{"callId":"c1","tool":"bash"}`, // 好行
      `{"callId":"c2","to`, // 写一半被截断
      `not json at all`, // 手改坏
      `{"callId":"c3","tool":"edit"}`, // 好行
    ].join("\n") + "\n",
  );

  const health = readJsonlHealth(root);
  assert.equal(health.ok, false, "有坏行时 ok 必须是 false");
  const gates = health.corrupt.find((x) => x.file === LAYOUT.gates);
  assert.ok(gates, "gates.jsonl 应被判为有坏行");
  assert.equal(gates.skipped, 2, "坏行数要如实报，不能只报「有坏行」");
  assert.equal(gates.rows, 2, "两条好行仍要读出来：坏行不能拖累整份文件");
  assert.equal(health.totalSkipped, 2);
});

test("整个文件读不出来也算坏，并把错误原文带上", () => {
  const root = tmpState();
  // 把 events.jsonl 造成目录：readFileSync 会抛 EISDIR，不是 ENOENT。
  // 「读不出来」和「文件里没数据」是两件事，不能都当空处理。
  fs.mkdirSync(at(root, LAYOUT.events), { recursive: true });

  const health = readJsonlHealth(root);
  assert.equal(health.ok, false);
  const events = health.corrupt.find((x) => x.file === LAYOUT.events);
  assert.ok(events, "events.jsonl 应被判为坏");
  assert.match(String(events.error ?? ""), /EISDIR|illegal operation|directory/i, `错误原文要保留，实际：${events.error}`);
});

test("自检必须把坏行报成 bad，并指名是哪个文件", () => {
  const root = tmpState();
  put(root, LAYOUT.pending, `{"id":"H-001","tool":"bash","status":"open","createdAt":"2026-11-29T00:00:00.000Z"}\n`);
  put(root, LAYOUT.gates, `{"callId":"c1","tool":"bash","kind":"allow"}\n{"callId":"c2","to\n`);

  const result = selfAudit(root, { now: new Date("2026-11-30T00:00:00.000Z") });
  const check = result.checks.find((row) => row.id === "state-files-corrupt");
  assert.ok(check, "自检里必须有「状态文件有坏行」这一项");
  assert.equal(check.severity, "bad", "坏行属于 bad：它意味着已有数据不在任何统计里");
  assert.equal(check.count, 1);
  // 这条测试造的数据是「1 行半 JSON + 1 行 {}」：解析失败 1、形状不对 1。
  // 第 16 轮起两种坏法分开报（修法不同：前者查磁盘，后者查是谁写的）。
  assert.match(check.detail, /1 个文件有问题：1 行解析失败、1 行形状不对/);
  assert.equal(check.items[0].id, LAYOUT.gates, "要点名是哪个文件");
  assert.match(check.items[0].text, /解析失败 1 行 \/ 形状异常 1 行 \/ 可读 \d+ 行/);
  // 结论也要跟着变，不能「有 bad 项但 verdict 说清爽」
  assert.equal(result.verdict, "有必须处理的项目");
});

test("干净状态时自检这一项是 ok，不制造噪声", () => {
  const root = tmpState();
  put(root, LAYOUT.pending, `{"id":"H-001","tool":"bash","status":"open","createdAt":"2026-11-30T00:00:00.000Z"}\n`);

  const result = selfAudit(root, { now: new Date("2026-11-30T00:00:00.000Z") });
  const check = result.checks.find((row) => row.id === "state-files-corrupt");
  assert.equal(check.severity, "ok");
  assert.equal(check.count, 0);
  assert.match(check.detail, /个 JSONL 全部可读（解析失败 0、形状异常 0）/);
});
