// 锚点侧 bi-temporal：validFrom/validUntil + 时刻回放 + 推翻通道。
// 起因（2026-11-30 审查）：锚点只有 createdAt/updatedAt，被推翻时唯一的路是删掉，
// 删了就没人知道它说过什么、为什么撤。假设记录早在 v0.2.4 就有区间（A-096），
// 锚点这一侧一直缺着 —— 这就是 design.md 里「锚点侧仍未做」那条。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  writeAnchor,
  mergeAnchor,
  supersedeAnchor,
  anchorValidAt,
  anchorFactAt,
  linkedFrom,
  recall,
} = await import("../lib/core/anchors.js");

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "anchor-time-"));
}

const draft = (over = {}) => ({
  title: "锚点时间语义的一条测试事实",
  fact: "这条事实用来验证 validFrom 与 validUntil 是否按左闭右开成立",
  triggers: ["时间语义测试"],
  falsify: "如果 validFrom 缺失或 validUntil 不被钉住，这条测试就该红",
  confidence: "probable",
  evidence: "test/anchor-time.test.mjs 断言",
  ...over,
});

test("新建锚点带 validFrom 且 validUntil 为空", () => {
  const root = dir();
  const row = writeAnchor(root, draft(), { allowFirstWithoutLinks: true });
  assert.ok(row.validFrom, "新建锚点必须有 validFrom");
  assert.equal(row.validUntil, null, "刚建的锚点还没失效");
  assert.equal(row.validFrom, row.createdAt, "validFrom 与 createdAt 必须同一时刻（同一秒内两次取时间会差几毫秒，事后无法解释）");
});

test("anchorValidAt 左闭右开：右端当刻不算成立", () => {
  const root = dir();
  const row = writeAnchor(root, draft(), { allowFirstWithoutLinks: true });
  const until = Date.parse(row.validFrom) + 60_000;
  const withEnd = { ...row, validUntil: new Date(until).toISOString() };
  assert.equal(anchorValidAt(withEnd, new Date(Date.parse(row.validFrom) - 1000)), false, "validFrom 之前不成立");
  assert.equal(anchorValidAt(withEnd, new Date(Date.parse(row.validFrom))), true, "validFrom 当刻成立");
  assert.equal(anchorValidAt(withEnd, new Date(until - 1)), true, "右端前一毫秒仍成立");
  assert.equal(anchorValidAt(withEnd, new Date(until)), false, "右端当刻不成立（左闭右开）");
});

test("anchorFactAt 能回放「那天这条说的是什么」", async () => {
  const root = dir();
  const first = writeAnchor(root, draft(), { allowFirstWithoutLinks: true });
  await new Promise((r) => setTimeout(r, 5));
  const merged = mergeAnchor(root, first.id, { fact: "后来又追加的一条新事实片段" });
  const mid = new Date(Date.parse(first.createdAt) + 2);
  const before = anchorFactAt(merged, mid);
  const after = anchorFactAt(merged, new Date());
  assert.ok(!before.includes("后来又追加的一条新事实片段"), `回放早期时刻不该看到后来的片段：${before}`);
  assert.ok(after.includes("后来又追加的一条新事实片段"), "回放到现在就该包含新片段");
  assert.equal(before, first.fact, "回放 t 时刻应等于当时写下的 fact");
});

test("supersedeAnchor 钉住 validUntil、记录仍在、理由必填", () => {
  const root = dir();
  const row = writeAnchor(root, draft(), { allowFirstWithoutLinks: true });
  assert.throws(() => supersedeAnchor(root, row.id, { reason: "太短" }), /reason/, "理由太短必须拒绝");
  const out = supersedeAnchor(root, row.id, { reason: "这条结论后来被实测推翻了，见 A-106", evidence: "v0.3.1 实测" });
  assert.equal(out.validUntil !== null, true, "推翻必须钉住右端");
  assert.equal(out.supersededReason.includes("被实测推翻"), true, "撤下的理由要留在记录里");
  const reloaded = recall(root, { query: "时间语义测试", limit: 5 });
  assert.equal(reloaded.rows.some((r) => r.id === row.id), false, "已失效的锚点默认不该被检索出来");
  const withHistory = recall(root, { query: "时间语义测试", limit: 5, includeSuperseded: true });
  assert.equal(withHistory.rows.some((r) => r.id === row.id), true, "includeSuperseded 时要能查到");
  assert.throws(() => supersedeAnchor(root, row.id, { reason: "再撤一次试试看会不会被拦" }), /不得重复推翻/, "同一条不许撤两次");
});

test("缺 validFrom 的老记录按成立处理（不因字段缺失把历史锚点判死）", () => {
  const old = { id: "A-001", fact: "老记录没有 validFrom", createdAt: "2026-11-01T00:00:00.000Z", validUntil: null };
  assert.equal(anchorValidAt(old, new Date("2026-11-02T00:00:00.000Z")), true);
  assert.equal(anchorValidAt(old, new Date("2026-10-30T00:00:00.000Z")), false, "createdAt 之前仍不算成立");
});


// ── 入边索引（2026-11-30）──
// 锚点的 links 是出边（我依赖谁）。「撤掉这条会牵连谁」原本要整库扫，
// 而推翻一条锚点时恰恰最需要这个答案。

test("linkedFrom 找得回引用者，叶子返回 0 条", () => {
  const root = dir();
  writeAnchor(root, {
    title: "被引用的基础结论",
    fact: "基础锚点：宿主 main 槽会把外层高度限死",
    domain: "refs",
    triggers: ["基础结论"],
    links: [],
    falsify: "若 main 槽不限高则这条错",
  }, { allowFirstWithoutLinks: true });
  const base = writeAnchor(root, {
    title: "引用者甲",
    fact: "甲：CSS.page 必须给 height 100%",
    domain: "refs",
    triggers: ["甲"],
    links: ["A-001"],
    falsify: "若页面能自己撑开则这条错",
  });
  const leaf = writeAnchor(root, {
    title: "没人引用的叶子",
    fact: "叶子锚点：这里没有别的东西指着它",
    domain: "refs",
    triggers: ["叶子"],
    links: ["A-001"],
    falsify: "若有人引用它则这条错",
  });

  const inbound = linkedFrom(root, "A-001");
  assert.ok(inbound.count >= 2, `应至少被 2 条引用，实际 ${inbound.count}`);
  assert.ok(inbound.anchors.some((row) => row.id === base.id), "引用者甲要在入边里");

  const leafInbound = linkedFrom(root, leaf.id);
  assert.equal(leafInbound.count, 0, "叶子没有入边");
  assert.deepEqual(leafInbound.anchors, []);
});

test("推翻锚点时返回受牵连的 dependents，但记录本身不落这个字段", () => {
  const root = dir();
  const base = writeAnchor(root, {
    title: "会被推翻的结论",
    fact: "这条结论马上要被推翻，验证 dependents",
    domain: "refs",
    triggers: ["待推翻"],
    links: [],
    falsify: "若推不翻则这条错",
  }, { allowFirstWithoutLinks: true });
  const dependent = writeAnchor(root, {
    title: "依赖它的锚点",
    fact: "这条锚点 links 指向即将失效的那条结论",
    domain: "refs",
    triggers: ["依赖者"],
    links: [base.id],
    falsify: "若不指向它则这条错",
  });

  const out = supersedeAnchor(root, base.id, { reason: "真机实测推翻了这条结论，理由要够长" });
  assert.equal(out.dependentsCount, 1, "应报告 1 条受牵连");
  assert.deepEqual(out.dependents, [dependent.id]);

  // 关键：dependents 是查询结果，不该写进记录（否则「后来又被谁引用」永久失真）
  const raw = fs.readFileSync(path.join(root, "anchors", "refs.jsonl"), "utf8");
  assert.equal(raw.includes('"dependents"'), false, "记录里不许出现 dependents 字段");
});

test("引用已失效锚点的锚点仍能被查到（失效不等于消失）", () => {
  const root = dir();
  const base = writeAnchor(root, {
    title: "已失效的结论",
    fact: "这条已经失效，但依赖它的锚点还得看得见",
    domain: "refs",
    triggers: ["已失效"],
    links: [],
    falsify: "若查不到入边则这条错",
  }, { allowFirstWithoutLinks: true });
  const dependent = writeAnchor(root, {
    title: "仍指向失效结论的锚点",
    fact: "links 还写着一条已失效的 id",
    domain: "refs",
    triggers: ["仍指向"],
    links: [base.id],
    falsify: "若入边里没有它则这条错",
  });
  supersedeAnchor(root, base.id, { reason: "推翻了，理由写够十二个字符以上" });

  const inbound = linkedFrom(root, base.id);
  assert.equal(inbound.count, 1, "失效之后引用关系还在，不能因为失效就当没人引用");
  assert.equal(inbound.anchors[0].id, dependent.id);
});
