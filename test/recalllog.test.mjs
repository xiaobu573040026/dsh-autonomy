// 召回日志回填的回归测试。
//
// 为什么会有这个模块（2026-11-30 第十一轮审查）：
//   自检第 10 项原本只能拿「锚点入边」判断一条锚点有没有被用过 —— 入边只说明
//   别的锚点 links 指向它。于是出现两种都错的结论：
//     ① 一条锚点被召回、当场把问题解决了，但没人写 links 指向它 → 被误报成"想起来了没用"
//     ② 一条锚点被别的锚点引用，但从没被召回过 → 永远不会被当成噪声
//   补上「命中之后紧接着被写进新锚点 links」这条硬信号，判据才第一次有两边。
//
// 这里刻意测的边界：只回填最近窗口（更早的不可考）、只回填一次（幂等）、
// 只认 A-xxx 形式的 id（脏数据不许污染账本）、文件不存在不许抛。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { markRecallUsed, recallUsage } from "../lib/core/recalllog.js";
import { writeAnchor } from "../lib/core/anchors.js";
import { LAYOUT, at, appendJsonl, readJsonl } from "../lib/core/store.js";

function makeState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recalllog-"));
}

function seed(stateRoot, rows) {
  for (const row of rows) appendJsonl(at(stateRoot, LAYOUT.recallHits), row);
}

function readHits(stateRoot) {
  return readJsonl(at(stateRoot, LAYOUT.recallHits)).rows;
}

test("写锚点时回填「这条命中真被用上了」，并记下用它的锚点 id", () => {
  const root = makeState();
  seed(root, [
    { ts: "2026-11-30T01:00:00.000Z", ids: ["A-001", "A-002"], query: "第一次召回" },
    { ts: "2026-11-30T02:00:00.000Z", ids: ["A-003"], query: "第二次召回" },
  ]);

  const { marked } = markRecallUsed(root, ["A-002"], "anchor-write");
  assert.equal(marked, 1, "只有第一条记录里有 A-002，只该回填一条");

  const rows = readHits(root);
  assert.ok(rows[0].usedAt, "被命中的记录要写 usedAt");
  assert.equal(rows[0].usedBy, "anchor-write");
  assert.deepEqual(rows[0].usedIds, ["A-002"], "要记清是哪几个 id 被用上了");
  assert.equal(rows[1].usedAt, undefined, "没命中的记录不许被标记");
});

test("同一个 id 再写一次锚点，不会把旧记录重复标记（只认第一次）", () => {
  const root = makeState();
  seed(root, [{ ts: "2026-11-30T01:00:00.000Z", ids: ["A-001"], query: "q" }]);

  assert.equal(markRecallUsed(root, ["A-001"], "anchor-write").marked, 1);
  const first = readHits(root)[0].usedAt;
  assert.equal(markRecallUsed(root, ["A-001"], "anchor-merge").marked, 0, "已经标过的记录不该再标");
  assert.equal(readHits(root)[0].usedAt, first, "时间必须保持第一次那一刻，不许被覆盖成更晚");
});

test("只回填最近窗口：更早的命中已经不可考，不许事后改写它", () => {
  const root = makeState();
  const rows = [];
  // 第 1 条是最早的（窗口外），后面 400 条填满窗口。
  rows.push({ ts: "2026-11-01T00:00:00.000Z", ids: ["A-900"], query: "很久以前" });
  for (let i = 0; i < 400; i += 1) {
    rows.push({ ts: `2026-11-30T00:00:${String(i % 60).padStart(2, "0")}.000Z`, ids: ["A-901"], query: `q${i}` });
  }
  seed(root, rows);

  const { marked } = markRecallUsed(root, ["A-900", "A-901"], "anchor-write");
  assert.equal(marked, 400, "窗口内 400 条都命中 A-901");
  const out = readHits(root);
  assert.equal(out[0].usedAt, undefined, "窗口外那条不许被回填（否则等于伪造引用时间）");
  assert.ok(out[out.length - 1].usedAt, "窗口内最后一条要被标记");
});

test("只认 A-xxx 形式的 id：脏数据不许污染账本", () => {
  const root = makeState();
  seed(root, [{ ts: "2026-11-30T01:00:00.000Z", ids: ["A-001"], query: "q" }]);

  assert.equal(markRecallUsed(root, ["", "  ", "随便一句", null], "anchor-write").marked, 0);
  assert.equal(readHits(root)[0].usedAt, undefined);
});

test("没有召回记录、或文件根本不存在时不许抛，只报 0 条", () => {
  const empty = makeState();
  assert.deepEqual(markRecallUsed(empty, ["A-001"], "anchor-write"), { marked: 0 }, "文件不存在要静默返回 0");

  const missing = path.join(empty, "nope");
  assert.deepEqual(markRecallUsed(missing, ["A-001"], "anchor-write"), { marked: 0 });
  assert.deepEqual([...recallUsage(missing).entries()], []);
});

test("写锚点会自动回填：锚点 links 指向的 id 被记成「命中后被引用」（接线验证）", () => {
  const root = makeState();
  fs.mkdirSync(path.join(root, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(root, "kb"), { recursive: true });
  seed(root, [{ ts: "2026-11-30T01:00:00.000Z", ids: ["A-001", "A-002"], query: "写锚点前的召回" }]);

  // 先立起第一条：writeAnchor 会校验 links 指向的锚点确实存在，库里空着时
  // 第一条只能走 allowFirstWithoutLinks（和真实首装同一条路径，不是测试特例）。
  const first = writeAnchor(
    root,
    {
      title: "测试锚点：库里第一条",
      fact: "这条只为让后面那个 links 有地方指，事实本身没有别的用途",
      triggers: ["测试底座"],
      links: [],
      domain: "general",
      confidence: "unverified",
      falsify: "如果这条立不起来，说明首锚点豁免没生效",
    },
    { allowFirstWithoutLinks: true },
  );

  writeAnchor(root, {
    title: "测试锚点：写锚点会顺手回填引用",
    fact: "写锚点时必须把「这次召回真被用上了」记进 recall-hits，否则自检第 10 项永远只有入边一条判据",
    triggers: ["回填", "接线"],
    links: [first.id],
    domain: "general",
    confidence: "unverified",
    falsify: "写完之后 recall-hits 那条记录仍然没有 usedAt",
  });

  const rows = readHits(root);
  assert.ok(rows[0].usedAt, "writeAnchor 必须触发回填");
  assert.deepEqual(rows[0].usedIds, [first.id], "只标记真正被 links 指向的那个");
  assert.equal(rows[0].usedBy, "anchor-write");
});

test("recallUsage 只数被回填过的引用，并按键累加", () => {
  const root = makeState();
  seed(root, [
    { ts: "1", ids: ["A-001", "A-002"], query: "q1" },
    { ts: "2", ids: ["A-001"], query: "q2" },
    { ts: "3", ids: ["A-003"], query: "q3" },
  ]);
  markRecallUsed(root, ["A-001"], "anchor-write");
  markRecallUsed(root, ["A-001", "A-003"], "anchor-merge");

  const used = recallUsage(root);
  assert.equal(used.get("A-001"), 2, "A-001 在两条记录里被用上");
  assert.equal(used.get("A-003"), 1);
  assert.equal(used.get("A-002"), undefined, "从没被回填的 id 不该出现");
});
