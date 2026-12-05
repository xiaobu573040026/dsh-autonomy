/**
 * 第 50 轮守卫：变异体必须交代来历。
 *
 * 动机：`test/guard-vacuity.test.mjs` 的 12 个变异体是我手工挑的 ——
 * 「MKR = 12/12」只证明「我挑的那 12 处能被抓」，不证明「历史踩过的缺陷都有人守」。
 * 完全自动生成变异体不现实（要看懂「修复前/后」的语义），但至少可以让每个变异体
 * 显式回答三个问题：
 *   ① 它对应历史上哪一条教训（trap 锚点 id，或「无，第 N 轮修 XX」）；
 *   ② 它改的那行代码现在真的长这样吗（from 必须在目标文件里）；
 *   ③ 它的守卫真的在 verify 链里跑吗。
 *
 * 判据一句：变异体不是随手写的样本，是「守卫曾经在哪个真实缺陷上失明」的记录。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { loadAnchors } from "../lib/core/anchors.js";
import { MUTANTS } from "./fixtures/vacuity-variants.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const STATE = path.join(ROOT, ".state");
// 发布副本不带 .state（那是开发库的状态目录，不进包）。所以「锚点真的存在」这条
// 只能在开发库侧校验：副本里 skip 并说明原因，而不是让发布包去依赖开发环境，
// 也不是改用一份会过期的锚点快照（那等于自报）。
const HAS_STATE = fs.existsSync(path.join(STATE, "anchors"));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const verifyChain = String(pkg?.scripts?.verify ?? "");

test("每条变异体都显式登记了来历（有锚点给 id，没有锚点写清是哪一轮修的什么）", () => {
  assert.ok(MUTANTS.length >= 12, "变异体少于 12 条就说明这个套件被削弱过（数量本身不是契约，下限是）");
  for (const mutant of MUTANTS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(mutant, "anchorId"),
      `${mutant.id} 缺 anchorId 字段：找不到历史锚点也必须显式写 null，不能省略`,
    );
    assert.equal(typeof mutant.anchorNote, "string", `${mutant.id} 缺 anchorNote`);
    assert.ok(
      mutant.anchorNote.length >= 10,
      `${mutant.id} 的 anchorNote 太短（${mutant.anchorNote.length} 字符）：要说清「第几轮修了什么」`,
    );
    assert.match(
      mutant.anchorNote,
      /第\s*\d+\s*轮|A-\d+/,
      `${mutant.id} 的 anchorNote 没有指认来历（既没有「第 N 轮」，也没有锚点号）`,
    );
  }
});

test("声明了 anchorId 的变异体，那条锚点必须真的存在、是 trap、且仍然有效", {
  skip: HAS_STATE ? false : "发布副本不带 .state：锚点存在性在开发库（源包）侧校验",
}, () => {
  const anchors = loadAnchors(STATE);
  const byId = new Map(anchors.map((row) => [row.id, row]));
  const withAnchor = MUTANTS.filter((mutant) => mutant.anchorId !== null);
  assert.ok(withAnchor.length >= 1, "至少要有几条能追溯到真实锚点，否则这个机制等于没接");

  for (const mutant of withAnchor) {
    const anchor = byId.get(mutant.anchorId);
    assert.ok(anchor, `${mutant.id} 指向的 ${mutant.anchorId} 在库里不存在`);
    // 出处不必是「环境陷阱」：一条记着「第 N 轮修过什么缺陷」的 fact/decision 同样能交代来历。
    // 这里只要求它是真实存在、尚未被 supersede 的锚点 —— 硬要 trap 会把大部分修复记录挡在门外，
    // 结果是「宁可挂一条不相干的 trap」，那比写 null 更糟。
    assert.ok(
      ["trap", "fact", "decision"].includes(anchor.kind),
      `${mutant.id} 指向的 ${mutant.anchorId} 是 ${anchor.kind}，不是能交代来历的类型（trap/fact/decision）`,
    );
    assert.equal(anchor.validUntil ?? null, null, `${mutant.id} 指向的 ${mutant.anchorId} 已被 supersede，来历失效了`);
  }
});

test("变异体改的那行代码现在真的还在（from 必须在目标文件里逐字出现）", () => {
  for (const mutant of MUTANTS) {
    const file = path.join(ROOT, mutant.file);
    assert.ok(fs.existsSync(file), `${mutant.id} 的目标文件不存在：${mutant.file}`);
    const source = fs.readFileSync(file, "utf8");
    assert.ok(
      source.includes(mutant.from),
      `${mutant.id} 的 from 在 ${mutant.file} 里找不到 —— 代码改过了，变异体已经失效（它会变成空转）`,
    );
  }
});

test("每个变异体的守卫都在 verify 链里跑，且变异体 id 唯一", () => {
  const seen = new Set();
  for (const mutant of MUTANTS) {
    assert.ok(!seen.has(mutant.id), `变异体 id 重复：${mutant.id}`);
    seen.add(mutant.id);
    assert.ok(fs.existsSync(path.join(ROOT, mutant.guard)), `${mutant.id} 的守卫文件不存在：${mutant.guard}`);
    assert.ok(
      verifyChain.includes(mutant.guard),
      `${mutant.id} 的守卫 ${mutant.guard} 不在 scripts.verify 里 —— 它变红了也没人看见`,
    );
  }
});
