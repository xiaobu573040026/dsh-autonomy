#!/usr/bin/env node
/**
 * kpi-reconcile.test.mjs —— 第 32 轮：派生值能不能被独立重算。
 *
 * 背景：面板和 CLI 上的每个数字都是「从账本算出来的派生值」。
 * 派生值有两种坏法：
 *   ① 算错了（和账本对不上）；
 *   ② 算对了，但**说不出凭什么**（数字没人能独立复算）。
 * 第 ① 种有测试管着（工具数、导出数那些守卫），第 ② 种没有 ——
 * 所以本文件专门盯「凭据」这一层。
 *
 * 具体盯三件事：
 *   ① computeKpi 的 hardCovered / legacyRejudged 能被本文件独立重算出来；
 *   ② 读指标不改账本（computeKpi persist:false 时文件一个字节都不动）；
 *   ③ 「有凭据」这句话在三处出口都把「账本里没记凭据的那部分」单独说出来。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeKpi } from "../lib/core/economics.js";
import { discriminatingPins } from "../lib/core/judge.js";
import { buildToolDefinitions } from "../lib/tools.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 造一个状态目录，里面只有一份 evidence-ledger.jsonl（其他文件缺失时应安全）。 */
function tempState(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autonomy-kpi-"));
  const lines = rows.map((row) => JSON.stringify(row)).join("\n");
  fs.writeFileSync(path.join(dir, "evidence-ledger.jsonl"), `${lines}\n`, "utf8");
  return dir;
}

// 第 50 轮改了判别性 pin 的口径：`EXIT` / `EOF` / `ELF` 这类全大写缩写是简称不是量值
// （`test/fidelity-ruler.test.mjs` 现在逐条钉着这一点），所以这里的「有凭据」样本
// 换成真正指向一次观测的地址。用 EXIT 会让本文件与那条守卫互相打脸。
const LEDGER = [
  // ① callId 凭据：最强，账本里写着是靠哪一次调用认领的
  { tool: "pwsh", outcome: "error", pins: ["0xdeadbeef"], coveredBy: "A-001", coveredVia: "callId", callId: "c1" },
  // ② pins 凭据：账本里写着命中了哪些词
  { tool: "ops_bash", outcome: "error", pins: ["0xdeadbeef"], coveredBy: "A-002", coveredVia: "pins", coveredPins: ["0xdeadbeef"] },
  // ③ 历史标记（没有 coveredVia）：按当前尺子重判 → 算硬覆盖，但账本没记凭据
  { tool: "pwsh", outcome: "error", pins: ["0xdeadbeef"], coveredBy: "A-003" },
  // ④ 历史标记 + 只有通用词 → 不算硬覆盖
  { tool: "pwsh", outcome: "error", pins: ["必须"], coveredBy: "A-004" },
  // ⑤ 压根没覆盖；ok 但要带判别性量值才算不可压（否则会被第 50 轮的重判判成 stale）
  { tool: "ops_bash", outcome: "ok", pins: ["0xdeadbeef"], head: "SEGV at 0xdeadbeef" },
];

/** 本文件自己的重算：只用字面口径，不调 computeKpi。 */
function recompute(rows) {
  const hard = rows.filter((row) => {
    if (!row.coveredBy) return false;
    if (row.coveredVia === "callId") return true;
    if (row.coveredVia === "pins") return (row.coveredPins ?? []).length > 0;
    return discriminatingPins(row.pins).length > 0;
  }).length;
  const legacyRejudged = rows.filter(
    (row) => row.coveredBy && !row.coveredVia && discriminatingPins(row.pins).length > 0,
  ).length;
  const covered = rows.filter((row) => row.coveredBy).length;
  return { total: rows.length, covered, hard, legacyRejudged, claimedButWeak: covered - hard };
}

test("硬覆盖/标称覆盖/重判条数都能被独立重算出来", () => {
  const dir = tempState(LEDGER);
  try {
    const kpi = computeKpi(dir, { persist: false });
    const mine = recompute(LEDGER);
    assert.equal(kpi.unpinnableTotal, mine.total, "不可压条目总数对不上");
    assert.equal(kpi.covered, mine.covered, "标称覆盖数对不上");
    assert.equal(kpi.coveredHard, mine.hard, "硬覆盖数对不上");
    assert.equal(kpi.coverage.claimedButWeak, mine.claimedButWeak, "「标了但站不住」的条数对不上");
    assert.equal(kpi.coverage.legacyRejudged, mine.legacyRejudged, "「按当前尺子重判」的条数对不上");
    assert.equal(kpi.fidelity, Number((mine.hard / mine.total).toFixed(3)), "保真度对不上");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("「按当前尺子重判」的那些行，凭据必须能被当场看到（词频）", () => {
  const dir = tempState(LEDGER);
  try {
    const kpi = computeKpi(dir, { persist: false });
    const words = kpi.coverage.legacyRejudgedWords ?? [];
    assert.ok(words.length > 0, "没报出重判命中的词 —— 「有凭据」就成了没法追问的断言");
    const strong = words.find((row) => row.word === "0xdeadbeef");
    assert.ok(strong, `重判词里应有 0xdeadbeef，实际：${JSON.stringify(words)}`);
    assert.equal(strong.count, 1, "只有第 ③ 行是「按当前尺子重判」的，⑥ 有 coveredVia 的行不算重判");
    assert.ok(!words.some((row) => row.word === "必须"), "通用词不该被算成重判凭据");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("读指标不改账本（computeKpi persist:false 时文件一个字节都不动）", () => {
  const dir = tempState(LEDGER);
  try {
    const file = path.join(dir, "evidence-ledger.jsonl");
    const before = fs.readFileSync(file);
    computeKpi(dir, { persist: false });
    const after = fs.readFileSync(file);
    assert.ok(before.equals(after), "读指标改了账本");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("三处出口都要说清「有凭据」里哪一部分账本没记凭据", () => {
  for (const rel of ["lib/tools.js", "bin/autonomy.mjs", "lib/client.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(src.includes("legacyRejudged"), `${rel} 没提 legacyRejudged —— 「有凭据」这句话没人能追问`);
  }
  const tools = fs.readFileSync(path.join(ROOT, "lib/tools.js"), "utf8");
  assert.ok(tools.includes("按当前尺子重判"), "tools.js 没有把重判这件事说出来");
  const cli = fs.readFileSync(path.join(ROOT, "bin/autonomy.mjs"), "utf8");
  assert.ok(cli.includes("按当前尺子重判"), "bin/autonomy.mjs 没有把重判这件事说出来");
  const client = fs.readFileSync(path.join(ROOT, "lib/client.js"), "utf8");
  assert.ok(client.includes("账本没记凭据"), "面板没有把「账本没记凭据」说出来");
});

test("autonomy_state 那个出口也要说清：模型自查时看到的不能比面板更含糊", async () => {
  const dir = tempState(LEDGER);
  try {
    const definitions = buildToolDefinitions({ stateRoot: dir, config: {}, ctx: {}, getTools: () => ({}) });
    const tool = definitions.find((definition) => definition.name === "autonomy_state");
    assert.ok(tool, "autonomy_state 没注册");
    const out = await tool.execute(
      {},
      { agent: { id: "t", session: { id: "t" } }, signal: { throwIfAborted() {} }, callId: "direct" },
    );
    assert.ok(out.includes("按当前尺子重判"), `autonomy_state 没把重判说出来：\n${out}`);
    assert.ok(/账本里写着命中了哪些词/.test(out), `autonomy_state 没区分「账本里有凭据」的那部分：\n${out}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
