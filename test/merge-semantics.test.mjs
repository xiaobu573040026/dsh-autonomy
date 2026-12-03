/**
 * 第 46 轮守卫：merge 的语义与「失效锚点不该继续影响新写入」。
 *
 * 两处实测缺陷（来自审计 state 反复报 8 对冲突却修不掉）：
 *   ① `mergeAnchor` 无条件 `${row.fact}\n+ ${addedFact}` —— 把已经写过的话再写一遍，
 *      实测 A-032 的同一段探针结论出现了两遍；而它又不删源锚点，于是冲突一直在。
 *   ② `associationsFor()` 的候选池没有过滤 `validUntil` —— 被 supersede 的锚点
 *      仍会被当成「候选 / 冲突」返回给写入方，让旧结论继续污染新锚点。
 *      其余三处消费方（factConflicts / 写入前联想 / report.js）早就过滤了，这一处是漏的。
 *
 * 判据一句：merge 是「合并」，不是「追加日志」；失效的结论不该再参与联想。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { associationsFor, mergeAnchor, rebuildIndex, supersedeAnchor, writeAnchor } from "../lib/core/anchors.js";
import { anchorFile } from "../lib/core/anchors.js";
import { appendJsonl } from "../lib/core/store.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

function freshRoot(tag) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_ROOT, `merge-semantics-${tag}-`));
  fs.mkdirSync(path.join(root, "anchors"), { recursive: true });
  const now = new Date().toISOString();
  appendJsonl(anchorFile(root, "general"), {
    id: "A-001",
    title: "基础锚点（供 links 用）",
    fact: "这是一条用于满足 links 必填要求的占位事实，不是结论。",
    triggers: ["占位"],
    links: [],
    domain: "general",
    kind: "fact",
    files: [],
    falsify: "如果 links 不再必填，这条锚点就没有存在必要",
    confidence: "probable",
    validFrom: now,
    validUntil: null,
    createdAt: now,
    updatedAt: now,
  });
  rebuildIndex(root);
  return root;
}

test("merge 同一段 fact：不追加、不增长，history 标 dedupedFact（否则同一段话会被写两遍）", () => {
  const root = freshRoot("dup");
  const record = writeAnchor(root, {
    title: "可合并的锚点",
    fact: "原始事实：某个值等于 42，测过三次都一样。",
    triggers: ["合并", "测试"],
    links: ["A-001"],
    falsify: "如果值不是 42 就作废",
  });
  const before = record.fact;
  const merged = mergeAnchor(root, record.id, { fact: before });
  assert.equal(merged.fact, before, "重复的 fact 不该被追加");
  assert.equal(merged.history.at(-1).addedFact, null);
  assert.equal(merged.history.at(-1).dedupedFact, before, "没追加也要留痕，否则「我 merge 了怎么没变」无从解释");
});

test("merge 新 fact：正常追加，history 记 addedFact（去重不能把真实增量吞掉）", () => {
  const root = freshRoot("grow");
  const record = writeAnchor(root, {
    title: "可增长的锚点",
    fact: "原始事实：某个值等于 42，测过三次都一样。",
    triggers: ["增长", "测试"],
    links: ["A-001"],
    falsify: "如果值不是 42 就作废",
  });
  const merged = mergeAnchor(root, record.id, { fact: "补充：第四次也是 42，换了一台机器。" });
  assert.ok(merged.fact.includes("第四次也是 42"), "真实增量必须进来");
  assert.equal(merged.history.at(-1).dedupedFact, null);
  assert.ok(merged.history.at(-1).addedFact.includes("第四次也是 42"));
});

test("被 supersede 的锚点不再出现在 associationsFor 的候选里（失效结论不该继续联想）", () => {
  const root = freshRoot("superseded");
  const live = writeAnchor(root, {
    title: "仍然有效的锚点",
    fact: "这个接口接受函数内偏移，六个偏移全部成功。",
    triggers: ["偏移", "接口"],
    links: ["A-001"],
    falsify: "如果任一偏移失败，这条就错了",
  });
  const dead = writeAnchor(root, {
    title: "将被推翻的锚点",
    fact: "这个接口不接受函数内偏移，这条路不成立。",
    triggers: ["偏移", "接口"],
    links: ["A-001"],
    falsify: "如果任一偏移成功，这条就错了",
    samples: ["0x00：EINVAL", "0x04：EINVAL", "0x08：EINVAL"],
  });

  const beforeIds = associationsFor(root, { title: "偏移接口", fact: "这个接口能不能用函数内偏移", triggers: ["偏移"], domain: "general" })
    .candidates.map((row) => row.id);
  assert.ok(beforeIds.includes(dead.id), "推翻之前它应该是候选");

  supersedeAnchor(root, dead.id, { reason: "六个偏移实测全部成功，旧的否定结论被推翻" });

  const afterIds = associationsFor(root, { title: "偏移接口", fact: "这个接口能不能用函数内偏移", triggers: ["偏移"], domain: "general" })
    .candidates.map((row) => row.id);
  assert.ok(!afterIds.includes(dead.id), "被 supersede 之后不该再当候选");
  assert.ok(afterIds.includes(live.id), "仍然有效的锚点必须还在候选里");
});
