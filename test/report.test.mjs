// 交接报告：一份能带走、能贴进 issue、能对着它复述的 Markdown。
// 它存在的理由是别的模块各答一个问题，没人回答「整体现在怎么样，凭什么这么说」。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { buildReport, fmtSpan, renderReport } = await import("../lib/core/report.js");
const { LAYOUT, appendJsonl, at } = await import("../lib/core/store.js");
const { recordFailure } = await import("../lib/core/gate.js");
const { writeAnchor } = await import("../lib/core/anchors.js");

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "report-"));

test("六个段落都在（自检/分诊/未决/目标/锚点/体量）", () => {
  const root = dir();
  const md = renderReport(buildReport(root));
  for (const title of ["## 1. 自检十项", "## 2. 假设分诊", "## 3. 未决假设", "## 4. 目标栈", "## 5. 锚点网络", "## 6. 数据体量", "## 7. 运行跨度"]) {
    assert.ok(md.includes(title), `缺段落：${title}`);
  }
  assert.ok(md.includes("纯读"), "报告必须自己声明是纯读的");
});

test("纯读：跑完前后文件列表与账本内容一字不变", () => {
  const root = dir();
  appendJsonl(at(root, LAYOUT.evidenceLedger), { tool: "ops_bash", outcome: "ok" });
  recordFailure(root, {
    execution: { name: "ops_bash", arguments: { command: "npm run verify" }, callId: "c1" },
    outcome: "error",
    signals: ["exit:1"],
    text: "boom",
    sessionId: "s1",
  });
  const before = fs.readdirSync(root).sort().join(",");
  const ledgerBefore = fs.readFileSync(at(root, LAYOUT.evidenceLedger), "utf8");
  renderReport(buildReport(root));
  assert.equal(fs.readdirSync(root).sort().join(","), before, "报告不该新建文件（连临时文件都不该留）");
  assert.equal(fs.readFileSync(at(root, LAYOUT.evidenceLedger), "utf8"), ledgerBefore);
});

test("没有未决假设时不编造「最久一条」", () => {
  const md = renderReport(buildReport(dir()));
  assert.ok(md.includes("未决 **0** 条"), "空库要明说 0 条");
  assert.ok(!md.includes("最久一条"), "没有未决时不许出现「最久一条」这种句子");
});

test("锚点统计与库里一致，撤销的单独计数且不进有效分项", () => {
  const root = dir();
  const first = writeAnchor(root, {
    title: "报告测试用锚点一",
    fact: "这是一条用来验证统计口径的锚点，内容需要足够长才能通过校验。",
    triggers: ["报告测试"],
    links: [],
    falsify: "如果统计不准，报告里的数字会与库里对不上。",
    confidence: "verified",
    evidence: "test/report.test.mjs 构造",
    domain: "dsh",
    kind: "fact",
  }, { allowFirstWithoutLinks: true });
  const report = buildReport(root);
  assert.equal(report.anchors.total, 1);
  assert.equal(report.anchors.live, 1);
  assert.equal(report.anchors.superseded, 0);
  assert.equal(report.anchors.byDomain[0][0], "dsh");
  assert.ok(first.id.startsWith("A-"), "锚点要有 id");
});

test("fmtSpan 三档都能读：分钟 / 小时 / 天", () => {
  assert.equal(fmtSpan(5 * 60000), "5 分钟");
  assert.equal(fmtSpan(3 * 3600000), "3 小时");
  assert.equal(fmtSpan(50 * 3600000), "2 天 2 小时");
  assert.equal(fmtSpan(Number.NaN), "—");
});

test("报告里的未决条数与 pending 查询一致（同一个系统只给一个答案）", () => {
  const root = dir();
  for (let i = 0; i < 2; i += 1) {
    recordFailure(root, {
      execution: { name: "ops_grep", arguments: { pattern: `p${i}` }, callId: `g${i}` },
      outcome: "error",
      signals: ["exit:1"],
      text: "boom",
      sessionId: "s1",
    });
  }
  const report = buildReport(root);
  // 两次失败同属一个工具、参数不同 —— 账本按工具归并成一条、occurrences 累加，
  // 所以这里期望 1 条而不是 2 条：数字要跟实现口径走，不是跟直觉走。
  assert.equal(report.pending.open, 1);
  assert.ok(renderReport(report).includes("未决 **1** 条"));
});
