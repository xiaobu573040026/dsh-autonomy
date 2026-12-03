// 守卫：工具耗时必须真的被观测、被有界保存、被渲染出来，且不能靠新挂 waterfall 破坏工具链。
//
// 诞生背景（2026-12-03，第 46 轮）：外部调研指出 Langfuse / OTel GenAI / OpenInference / Helicone
// 的 span 全都带 duration，而本插件的 tools.json 只有 calls/ok/fail —— 用户问「哪个工具慢」
// 时没有任何数据可答。补的时候有个真实风险：tools/execute 是「环绕派发」的 waterfall，
// 签名写错就会让所有工具调用挂掉。所以实现选了零新 hook 的路线（pre-execute 记起点、
// result 结算），这条守卫把「不许改回去」也钉住。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const INDEX_FILE = path.join(ROOT, "lib/index.js");
const CATALOG_FILE = path.join(ROOT, "lib/core/catalog.js");

const { medianOf, observeToolCall, observeToolDuration, renderCatalog, loadCatalog } = await import(
  "../lib/core/catalog.js"
);

function freshState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-duration-"));
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(dir, "kb"), { recursive: true });
  return dir;
}

test("medianOf：没有样本返回 null，不是 0（面板要能显示「—」）", () => {
  assert.equal(medianOf([]), null);
  assert.equal(medianOf(null), null);
  assert.equal(medianOf(["x", -3, NaN, undefined]), null);
});

test("medianOf：奇数取中位，偶数取中间两个的平均且保留一位小数", () => {
  assert.equal(medianOf([5]), 5);
  assert.equal(medianOf([3, 1, 2]), 2);
  assert.equal(medianOf([1, 2, 3, 4]), 2.5);
  assert.equal(medianOf([1, 2, 100, 200]), 51);
  assert.equal(medianOf([-1, 7, "8"]), 7.5);
});

test("observeToolDuration：写 lastMs / maxMs / durations，且 durations 最多 20 条", () => {
  const state = freshState();
  observeToolCall(state, { name: "ops_bash", arguments: { command: "ls" } });
  for (let i = 1; i <= 30; i += 1) observeToolDuration(state, { name: "ops_bash" }, i);
  const entry = loadCatalog(state).entries.ops_bash;
  assert.equal(entry.lastMs, 30);
  assert.equal(entry.maxMs, 30);
  assert.equal(entry.durations.length, 20);
  assert.equal(entry.durations[0], 11, "超出 20 条后要丢最旧的，留最近 20 个");
  assert.equal(entry.durations.at(-1), 30);
});

test("observeToolDuration：没观测过的工具不会被凭空建出来，坏数字也不会写进去", () => {
  const state = freshState();
  observeToolDuration(state, { name: "never_seen" }, 12);
  assert.equal(loadCatalog(state).entries.never_seen, undefined);
  observeToolCall(state, { name: "ops_grep", arguments: { pattern: "x" } });
  observeToolDuration(state, { name: "ops_grep" }, Number.NaN);
  observeToolDuration(state, { name: "ops_grep" }, -5);
  assert.equal(loadCatalog(state).entries.ops_grep.lastMs, undefined);
});

test("renderCatalog：有耗时显示中位数，没有耗时显示「—」而不是 0", () => {
  const state = freshState();
  observeToolCall(state, { name: "slow_tool", arguments: {} });
  observeToolCall(state, { name: "no_timing", arguments: {} });
  for (const ms of [10, 20, 30]) observeToolDuration(state, { name: "slow_tool" }, ms);
  const table = renderCatalog(state);
  assert.match(table, /\| 中位耗时 \|/, "表头必须有耗时列，否则数据存在但人看不见");
  const slowRow = table.split("\n").find((line) => line.startsWith("| slow_tool |"));
  const noTimingRow = table.split("\n").find((line) => line.startsWith("| no_timing |"));
  assert.ok(slowRow.includes("| 20ms |"), `slow_tool 行应显示 20ms，实际：${slowRow}`);
  assert.ok(noTimingRow.includes("| — |"), `没有耗时样本必须显示「—」，实际：${noTimingRow}`);
});

test("renderCatalog：超过 1 秒换成秒，避免四位毫秒数把表格撑宽", () => {
  const state = freshState();
  observeToolCall(state, { name: "very_slow", arguments: {} });
  observeToolDuration(state, { name: "very_slow" }, 1500);
  observeToolDuration(state, { name: "very_slow" }, 1700);
  const row = renderCatalog(state)
    .split("\n")
    .find((line) => line.startsWith("| very_slow |"));
  assert.ok(row.includes("| 1.6s |"), `应显示 1.6s，实际：${row}`);
});

test("配对逻辑（真实执行 index.js 里的那两个函数）：callId 相同才配对，取走后不重复结算", () => {
  const source = fs.readFileSync(INDEX_FILE, "utf8");
  const start = source.indexOf("  const callStarts = new Map();");
  const end = source.indexOf("  function captureResult(execution, result) {");
  assert.ok(start > 0 && end > start, "找不到 callStarts / rememberStart / takeStart 那一段");
  const block = source.slice(start, end);
  // 用真实源码重建这两个函数 —— 不是字符串比对，是把它跑起来。
  const factory = new Function(`${block}\nreturn { rememberStart, takeStart, callStarts, CALL_STARTS_MAX };`);
  const { rememberStart, takeStart, callStarts, CALL_STARTS_MAX } = factory();

  assert.equal(takeStart({ callId: "nope" }), null, "没记过起点的调用不能编一个耗时出来");

  rememberStart({ callId: "c1" });
  const first = takeStart({ callId: "c1" });
  assert.ok(typeof first === "number" && first >= 0, `应拿到毫秒数，实际：${first}`);
  assert.equal(takeStart({ callId: "c1" }), null, "同一次调用只能结算一次");

  assert.equal(takeStart({ callId: "" }), null, "没有 callId 的调用不参与配对");

  for (let i = 0; i < CALL_STARTS_MAX + 20; i += 1) rememberStart({ callId: `bulk-${i}` });
  assert.ok(callStarts.size <= CALL_STARTS_MAX, `callStarts 必须有界，实际 ${callStarts.size}`);
});

test("契约钉：不许为了耗时新挂 tools/execute（那是工具执行的 waterfall，签名错了会全线挂掉）", () => {
  const source = fs.readFileSync(INDEX_FILE, "utf8");
  assert.ok(
    !/on\(\s*["']tools\/execute["']/.test(source),
    "index.js 不该挂 tools/execute：耗时用 pre-execute + result 配对即可，环绕 hook 的风险远大于收益",
  );
  const preExecute = source.slice(source.indexOf('"tools/pre-execute"'), source.indexOf("function captureResult"));
  const rememberAt = preExecute.indexOf("rememberStart(execution)");
  const nextAt = preExecute.indexOf("decision = await next()");
  assert.ok(rememberAt > 0, "pre-execute 里必须记起点");
  assert.ok(rememberAt < nextAt, "记起点必须在 await next() 之前，否则记到的是「已经执行完」");
});
