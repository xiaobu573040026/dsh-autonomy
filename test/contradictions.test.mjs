// 同概念、不同说法 —— 机械判据（2026-11-30）。
// 起因：design.md 缺口③「冲突检测靠模型自报」。查下去发现更糟：
// associationScore 把 fact 相似度当**正向**加权，越像分越高 ⇒ 同一条概念的
// 两种相反说法（fact 差异大）分数低、进不了 conflicts，最该抓的那类反而漏掉。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { writeAnchor, supersedeAnchor, factConflicts, factSimilarity, loadAnchors, consistency } = await import("../lib/core/anchors.js");

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "contra-"));
const draft = (over = {}) => ({
  fact: "默认事实：这条用来占位，测的时候会被覆盖",
  triggers: ["占位触发词"],
  falsify: "如果判据不成立，这条测试会红",
  confidence: "probable",
  evidence: "test/contradictions.test.mjs",
  ...over,
});

test("同标题、fact 差异大 → high（同一条概念写了两遍，其中一条该并或该撤）", () => {
  const root = dir();
  const a = writeAnchor(root, draft({ title: "召回质量结论", fact: "top-1 命中率 62%，可以接受", triggers: ["召回"] }), { allowFirstWithoutLinks: true });
  writeAnchor(root, draft({ title: "召回质量结论", fact: "完全相反：top-1 只有 12%，判据本身有问题", triggers: ["召回"], links: [a.id] }));
  const pairs = factConflicts(root);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].severity, "high");
  assert.ok([pairs[0].a, pairs[0].b].includes(a.id));
});

test("同标题但 fact 几乎一样 → 不报（那是重复条目，该 merge，不是矛盾）", () => {
  const root = dir();
  const fact = "同一条事实原样写了第二遍，一个字都没改";
  const first2 = writeAnchor(root, draft({ title: "重复的结论", fact }), { allowFirstWithoutLinks: true });
  writeAnchor(root, draft({ title: "重复的结论", fact, links: [first2.id] }));
  assert.deepEqual(factConflicts(root), []);
});

test("共享 2 个触发词 + fact 相似度低 → medium；只共享 1 个 → 不报", () => {
  const root = dir();
  const first = writeAnchor(root, draft({ title: "安卓内核 requeue 结论", fact: "安卓内核的 requeue 次数为 3 时返回 1", triggers: ["requeue=3 返回 1", "chain3 不落"] }), { allowFirstWithoutLinks: true });
  writeAnchor(root, draft({ title: "宿主面板刷新结论", fact: "宿主侧完全不同的另一件事：面板刷新间隔五秒", triggers: ["requeue=3 返回 1", "chain3 不落"], links: [first.id] }));
  const pairs = factConflicts(root);
  assert.equal(pairs.length, 1, "两个触发词都撞上且 fact 完全不同，要报");
  assert.equal(pairs[0].severity, "medium");
  assert.ok(pairs[0].similarity < 0.3);

  const root2 = dir();
  const a2 = writeAnchor(root2, draft({ title: "甲结论条目", fact: "甲这边的第一件事", triggers: ["唯一共享词", "甲独有"] }), { allowFirstWithoutLinks: true });
  writeAnchor(root2, draft({ title: "乙结论条目", fact: "乙那边的第二件事", triggers: ["唯一共享词", "乙独有"], links: [a2.id] }));
  assert.deepEqual(factConflicts(root2), [], "只共享一个触发词不报（通用词会把它变成噪声）");
});

test("已推翻的锚点不参与矛盾检测（失效结论不该再指着别人说矛盾）", () => {
  const root = dir();
  const a = writeAnchor(root, draft({ title: "会被撤的结论", fact: "这条结论马上就要被撤掉", triggers: ["撤"] }), { allowFirstWithoutLinks: true });
  writeAnchor(root, draft({ title: "会被撤的结论", fact: "跟上面完全不同的另一种说法，差异很大", triggers: ["撤"], links: [a.id] }));
  assert.equal(factConflicts(root).length, 1, "撤之前要能报出来");
  supersedeAnchor(root, a.id, { reason: "实测推翻了这条结论，理由要够长才行" });
  assert.deepEqual(factConflicts(root), [], "撤掉之后不该继续报");
});

test("写锚点时把「同概念不同说法」记进 conflicts 字段（痕迹要落盘）", () => {
  const root = dir();
  const firstSide = writeAnchor(root, draft({ title: "侧栏页高度结论", fact: "main 槽外层高度限死，页面必须给 height 100%", triggers: ["侧栏页"] }), { allowFirstWithoutLinks: true });
  const second = writeAnchor(root, draft({ title: "侧栏页高度结论", fact: "另一种说法：宿主并没有限高，是 flex 子项收缩导致", triggers: ["侧栏页"], links: [firstSide.id] }));
  assert.ok(Array.isArray(second.conflicts) && second.conflicts.length === 1, `conflicts 应记 1 条，实际 ${JSON.stringify(second.conflicts)}`);
});

test("factSimilarity：同一句话为 1，完全不同接近 0", () => {
  assert.equal(factSimilarity("锚点入边索引现查不落盘", "锚点入边索引现查不落盘"), 1);
  assert.ok(factSimilarity("锚点入边索引", "gcc 交叉编译产物 646584 字节") < 0.1);
  assert.equal(factSimilarity("", "任意内容"), 0, "空串不该算出相似度");
});

test("consistency 也排除已推翻的锚点（第 5 处漏过滤）", () => {
  const root = dir();
  const a = writeAnchor(
    root,
    draft({ title: "chain3 结论", fact: "chain3 从未进入内核链走，za 探针 0 次、zc 356 次", triggers: ["chain3 不落", "requeue=3 返回 1"] }),
    { allowFirstWithoutLinks: true },
  );
  const b = writeAnchor(
    root,
    draft({ title: "requeue 悬念", fact: "requeue=3 只搬动一个 waiter，语义仍未解（保留悬念）", triggers: ["chain3 不落", "requeue=3 返回 1"], links: [a.id] }),
  );
  const before = consistency(root).length;
  assert.ok(before >= 1, `失效前应有 ≥1 对候选，实际 ${before}`);
  supersedeAnchor(root, b.id, { reason: "探针实测证明这条悬念的前提不成立，它不该再指认别人矛盾。" });
  const after = consistency(root).length;
  assert.equal(after, 0, `失效后不该再报冲突，实际 ${after}`);
  // 行为钉之外再钉源码：防止有人「优化」时把这层 filter 去掉。
  const src = fs.readFileSync(new URL("../lib/core/anchors.js", import.meta.url), "utf8");
  assert.ok(
    src.includes("const anchors = loadAnchors(stateRoot).filter((row) => !row.validUntil);"),
    "consistency 的候选池必须过滤 validUntil",
  );
});
