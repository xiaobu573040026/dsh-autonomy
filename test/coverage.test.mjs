/**
 * 覆盖判据的契约测试 —— 第十一轮审查（2026-11-30）。
 *
 * 事故背景：fidelity 一直是 `covered / total`，而 covered 的判据是「锚点正文的 pin
 * 与条目的 pin 有交集」。pin 由 PIN_PATTERNS 抓出来，其中一条规则会抓「必须 / 不得 /
 * 禁止」。于是写一条 AGENTS 风格的锚点（正文几乎必然出现「必须」），就能把账本里
 * 几百条不相干的条目一次性标成「已覆盖」。
 *
 * 实测：3538 条账本、454 条标称覆盖，其中 201 条只靠这类通用词命中；
 * fidelity 因此从真实的 0.071 虚报成 0.128。
 *
 * 这一组测试钉住三件事：
 *   1. 通用词不能单独认领覆盖（否则指标可以被自己的采集方式抬高）；
 *   2. 有辨识度的 pin（地址、errno）、callId 仍然正常认领；
 *   3. 主指标只认硬覆盖，宽口径必须单独一栏、且要报出「标了覆盖但站不住」的条数。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeKpi, decideCompression, markCovered } from "../lib/core/economics.js";
import { discriminatingPins, isDiscriminatingPin, pinReasons } from "../lib/core/judge.js";

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-cov-"));

const record = (root, { callId, text, tool = "ops_bash", outcome = "error" }) => {
  const verdict = decideCompression(root, { callId, tool, outcome, text, reversible: false });
  assert.equal(verdict.recorded, true, `这条应当被判不可压并登记：${text}`);
  return verdict;
};

test("通用词能说明「这条不该压」，但不能拿来认领覆盖", () => {
  const pins = pinReasons("这条必须保留；exit code=1；入口地址 0xdeadbeef；errno ENOENT");
  assert.ok(pins.includes("必须"), `pinReasons 应当抓出「必须」，实际：${JSON.stringify(pins)}`);
  const strong = discriminatingPins(pins);
  assert.ok(strong.includes("0xdeadbeef"), `有辨识度的地址应当留下：${JSON.stringify(strong)}`);
  assert.ok(strong.includes("ENOENT"), `errno 应当留下：${JSON.stringify(strong)}`);
  for (const weak of ["必须", "exit code", "offset", "errno"]) {
    assert.ok(!strong.includes(weak), `「${weak}」是通用词，不许当覆盖凭据：${JSON.stringify(strong)}`);
  }
  assert.equal(isDiscriminatingPin(" 必须 "), false, "空白与大小写都要归一后再判");
  assert.equal(isDiscriminatingPin("A-083"), true, "锚点号是有辨识度的");
});

test("只靠通用词命中：一条都不认领，但要把「本该误标多少条」说出来", () => {
  const root = tempRoot();
  record(root, { callId: "c1", text: "这条必须保留：入口地址 0xdeadbeef" });
  record(root, { callId: "c2", text: "deploy 必须等待，exit code 恒为 1" });

  const weak = markCovered(root, { pins: pinReasons("必须记住顺序，禁止跳步"), anchorId: "A-001" });
  assert.equal(weak.touched, 0, "只有通用词命中时不许认领任何覆盖");
  assert.equal(weak.weakOnly, 2, `应当报出 2 条本会被误标，实际 ${weak.weakOnly}`);

  const kpi = computeKpi(root, { persist: false });
  assert.equal(kpi.covered, 0, "软命中不许进 covered");
  assert.equal(kpi.coveredHard, 0);
  assert.equal(kpi.fidelity, 0, "一条都没覆盖时保真度必须是 0，不是 1");
});

test("有辨识度的 pin 命中照样认领，并记下凭什么", () => {
  const root = tempRoot();
  record(root, { callId: "c1", text: "这条必须保留：入口地址 0xdeadbeef" });
  record(root, { callId: "c2", text: "deploy 必须等待，exit code 恒为 1" });

  // 先让只含通用词的锚点来试：它一条都认领不走，但必须报出「本该误标 1 条」。
  const weak = markCovered(root, { pins: pinReasons("必须记住顺序，禁止跳步"), anchorId: "A-001" });
  assert.equal(weak.touched, 0, "通用词锚点一条都不许认领");
  assert.equal(weak.weakOnly, 2, "两条正文都含「必须」，都该被报成弱命中而不是覆盖");

  const hit = markCovered(root, { pins: pinReasons("入口地址 0xdeadbeef 是 _start"), anchorId: "A-002" });
  assert.equal(hit.touched, 1, "地址命中应当认领 1 条");
  assert.equal(hit.weakOnly, 0, "这次传入的 pin 里没有通用词，不该再报弱命中");

  const rows = fs
    .readFileSync(path.join(root, "evidence-ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const covered = rows.filter((row) => row.coveredBy);
  assert.equal(covered.length, 1);
  assert.equal(covered[0].coveredVia, "pins", "必须记下是按什么认领的");
  assert.deepEqual(covered[0].coveredPins, ["0xdeadbeef"], "必须记下是哪几个 pin 认领的");
});

test("callId 命中是最硬的凭据：不靠 pin 也认领", () => {
  const root = tempRoot();
  record(root, { callId: "c9", text: "build/check.mjs 必须返回 0" });
  const hit = markCovered(root, { callId: "c9", pins: [], anchorId: "A-003" });
  assert.equal(hit.touched, 1);
  const kpi = computeKpi(root, { persist: false });
  assert.equal(kpi.coverage.byCallId, 1);
  assert.equal(kpi.fidelity, 1, "唯一一条被硬凭据覆盖，保真度是 1");
});

test("历史遗留的弱覆盖不算硬覆盖，但必须被点名，不许悄悄留着", () => {
  const root = tempRoot();
  record(root, { callId: "c1", text: "这条必须保留：入口地址 0xdeadbeef" });
  const hit = markCovered(root, { pins: pinReasons("入口地址 0xdeadbeef"), anchorId: "A-001" });
  assert.equal(hit.touched, 1, "先把正常那条按新规则覆盖掉，才能对照历史遗留那条");
  // 手工造一条「旧规则时代」的记录：有 coveredBy、没有 coveredVia、pins 全是通用词。
  const file = path.join(root, "evidence-ledger.jsonl");
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      ts: new Date().toISOString(),
      callId: "legacy-1",
      tool: "pwsh",
      outcome: "error",
      reason: "carries-numbers-or-constraints",
      pins: ["必须"],
      head: "旧记录",
      coveredBy: "A-083",
    })}\n`,
    "utf8",
  );

  const kpi = computeKpi(root, { persist: false });
  assert.equal(kpi.covered, 2, "标称覆盖按 coveredBy 数，包含历史遗留");
  assert.equal(kpi.coveredHard, 1, "历史遗留那条拿不出凭据，不算硬覆盖");
  assert.equal(kpi.fidelity, 0.5, `主指标只认硬覆盖（1/2），实际 ${kpi.fidelity}`);
  assert.equal(kpi.fidelityLoose, 1, `宽口径是 2/2，实际 ${kpi.fidelityLoose}`);
  assert.equal(kpi.coverage.legacyNoEvidence, 1, "要能数出「有 coveredBy 但没有 coveredVia」的条数");
  assert.equal(kpi.coverage.claimedButWeak, 1, "要能数出「标了覆盖但站不住」的条数");
  const claimed = kpi.uncovered.filter((row) => row.claimed);
  assert.equal(claimed.length, 1, "待补证据清单里必须包含「标了覆盖但无凭据」的那条");
});

test("同一个 callId 不会重复记账（重试不该刷高分母）", () => {
  const root = tempRoot();
  const input = { callId: "dup", tool: "ops_bash", outcome: "error", text: "这条必须保留：0xdeadbeef", reversible: false };
  assert.equal(decideCompression(root, input).recorded, true, "第一次要登记");
  assert.equal(decideCompression(root, input).recorded, false, "同 callId 第二次不许重复登记");
  const kpi = computeKpi(root, { persist: false });
  assert.equal(kpi.unpinnableTotal, 1, `同一 callId 只登记一次，实际 ${kpi.unpinnableTotal}`);
});
