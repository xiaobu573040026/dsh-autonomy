/**
 * 第 46 轮守卫：否定性断言的**证据强度**（不是「有没有样本」，是「样本够不够」）。
 *
 * 起因（外部先例 + 本仓库实测）：Rule of three —— n 次试验零失败时，真实发生率的
 * 95% 上界 ≈ 3/n。所以 n=3 的上界是 100%：那不是证据，只是「我只试了三次」。
 * 实测本仓库原有状态（`work/dsh-autonomy/.state/anchors/*.jsonl`）：
 *   42 条有效否定性锚点里 39 条 samples=0、3 条 samples=3 —— 100% 低于 6 条，
 *   即没有一条能支撑「这个能力真的不存在」这句话的分量。
 * 而 gate 层更松：`resolveHypothesis` 对 confirmed 只校验 evidence ≥12 字符，
 * 一句话就能把一条通道永久否掉。AGENTS.md 第二十原则那条事故
 * （probe_offset 试了 0xf8 就断言"内核拒绝函数内偏移"，实际 0x00~0x80 全部可用）
 * 就是这么被"合格"地写进库里的。
 *
 * 修法（本守卫钉死）：
 *   ① `negativeClaimBound(n)` 给出 n / upperBound / strong，n<6 一律 strong=false；
 *   ② 锚点写入时把 sampleBound 落盘（历史锚点不改写，但读侧能标注「弱否定」）；
 *   ③ 关闭 confirmed 要求 ≥6 个独立样本，否则明确拒绝并给两条出路；
 *   ④ 改判成 confirmed 同样要求 —— 改判推翻的是已经影响过决策的结论；
 *   ⑤ refuted / abandoned 不设样本门槛（它们不主张"能力不存在"）。
 *
 * 判据一句：把「暂时没找到」写成「这条路不成立」，代价是后来的自己连试都不试。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { anchorFile, negativeClaimBound, rebuildIndex, writeAnchor } from "../lib/core/anchors.js";
import { reopenHypothesis, resolveHypothesis } from "../lib/core/gate.js";
import { LAYOUT, appendJsonl, at } from "../lib/core/store.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

function freshRoot(tag) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_ROOT, `evidence-strength-${tag}-`));
  fs.mkdirSync(path.join(root, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(root, "kb"), { recursive: true });
  return root;
}

function seedAnchor(root) {
  // links 必填且必须指向**已存在**的锚点，所以先用最底层的方式铺一条库记录，
  // 再走正常写入路径 —— 这样测的是真实约束，不是在测试里开后门。
  const id = "A-001";
  appendJsonl(anchorFile(root, "general"), {
    id,
    title: "基础锚点（供其他锚点 links 用）",
    fact: "这是一条用于满足 links 必填要求的占位事实，不是结论。",
    triggers: ["占位", "基础锚点"],
    links: [],
    domain: "general",
    kind: "fact",
    files: [],
    falsify: "如果 links 不再必填，这条锚点就没有存在必要",
    confidence: "probable",
    validFrom: new Date().toISOString(),
    validUntil: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  rebuildIndex(root);
  return { id };
}

function seedPending(root, id = "H-001") {
  appendJsonl(at(root, LAYOUT.pending), {
    id,
    tool: "read_image",
    signals: ["isError:UNSUPPORTED"],
    status: "open",
    createdAt: new Date().toISOString(),
    fingerprint: id,
  });
}

test("negativeClaimBound：n=0/3 的上界是 1.0，n=6 是 0.5，n=15 是 0.2，只有 n≥6 才算 strong", () => {
  assert.deepEqual(negativeClaimBound(0), { n: 0, upperBound: 1, strong: false });
  assert.deepEqual(negativeClaimBound(3), { n: 3, upperBound: 1, strong: false });
  assert.deepEqual(negativeClaimBound(6), { n: 6, upperBound: 0.5, strong: true });
  assert.deepEqual(negativeClaimBound(15), { n: 15, upperBound: 0.2, strong: true });
  // 非法输入不该抛：它会出现在读侧汇总里，抛出就是把「统计」变成「故障」。
  assert.equal(negativeClaimBound(undefined).upperBound, 1);
  assert.equal(negativeClaimBound(-5).n, 0);
});

test("写一条 n=3 的否定性锚点：允许写入，但 sampleBound 必须标 strong=false（弱否定）", () => {
  const root = freshRoot("weak");
  const base = seedAnchor(root);
  const record = writeAnchor(root, {
    title: "某通道不可用（弱否定）",
    fact: "这条通道不成立，试了三条样本都没成功。",
    triggers: ["通道", "弱否定"],
    links: [base.id],
    falsify: "如果第四条样本成功了，这条断言就是错的",
    confidence: "probable",
    samples: [
      "样本 A：返回 EINVAL",
      "样本 B：返回 EACCES",
      "样本 C：返回 ETIMEDOUT",
    ],
  });
  assert.equal(record.negativeClaim, true);
  assert.equal(record.sampleBound.n, 3);
  assert.equal(record.sampleBound.upperBound, 1);
  assert.equal(record.sampleBound.strong, false);
});

test("写一条 n=6 的否定性锚点：sampleBound 必须 strong=true（上界 50%）", () => {
  const root = freshRoot("strong");
  const base = seedAnchor(root);
  const record = writeAnchor(root, {
    title: "某接口不接受偏移（强否定）",
    fact: "这个接口不接受函数内偏移（这条路不成立），六条不同偏移全部报错。",
    triggers: ["偏移", "强否定"],
    links: [base.id],
    falsify: "如果任一偏移成功，这条断言就是错的",
    confidence: "probable",
    samples: ["0x00：EINVAL", "0x04：EINVAL", "0x08：EINVAL", "0x10：EINVAL", "0x40：EINVAL", "0x80：EINVAL"],
  });
  assert.equal(record.sampleBound.n, 6);
  assert.equal(record.sampleBound.upperBound, 0.5);
  assert.equal(record.sampleBound.strong, true);
});

test("非否定性锚点不该带 sampleBound（避免把正常结论也标成弱证据）", () => {
  const root = freshRoot("plain");
  const base = seedAnchor(root);
  const record = writeAnchor(root, {
    title: "普通事实锚点",
    fact: "这条锚点陈述的是一个正面的、可直接复核的事实。",
    triggers: ["普通", "事实"],
    links: [base.id],
    falsify: "如果这个事实被反例推翻，这条锚点作废",
  });
  assert.equal(record.negativeClaim, null);
  assert.equal(record.sampleBound, null);
});

test("关闭 confirmed 但样本不足 6 条：必须拒绝，且文案要点明 3/n 上界与两条出路", () => {
  const root = freshRoot("confirm-weak");
  seedPending(root, "H-100");
  assert.throws(
    () =>
      resolveHypothesis(root, "H-100", "confirmed", {
        evidence: "同一工具三次都返回 IMAGE_UNSUPPORTED_FORMAT",
        samples: ["png：UNSUPPORTED", "jpg：UNSUPPORTED", "webp：UNSUPPORTED"],
      }),
    (error) => {
      assert.match(error.message, /≥6 个独立样本/);
      assert.match(error.message, /3\/n 上界/);
      assert.match(error.message, /abandoned/);
      return true;
    },
  );
});

test("关闭 confirmed 且样本够 6 条：成功，并在 resolution 里留下 bound（可追溯凭什么确认）", () => {
  const root = freshRoot("confirm-ok");
  seedPending(root, "H-101");
  const samples = ["png：UNSUPPORTED", "jpg：UNSUPPORTED", "webp：UNSUPPORTED", "gif：UNSUPPORTED", "bmp：UNSUPPORTED", "tiff：UNSUPPORTED"];
  const target = resolveHypothesis(root, "H-101", "confirmed", {
    evidence: "六种不同格式的图片全部返回同一个工具层错误，说明该工具不支持任何图片",
    samples,
  });
  assert.equal(target.status, "confirmed");
  assert.equal(target.resolution.bound.n, 6);
  assert.equal(target.resolution.bound.upperBound, 0.5);
  assert.equal(target.resolution.samples.length, 6);
});

test("refuted / abandoned 不设样本门槛（它们不主张「能力不存在」，卡住它们只会让账不结）", () => {
  const root = freshRoot("loose");
  seedPending(root, "H-200");
  seedPending(root, "H-201");
  const a = resolveHypothesis(root, "H-200", "refuted", { evidence: "重跑同一命令成功，说明上次只是参数写错" });
  const b = resolveHypothesis(root, "H-201", "abandoned", { evidence: "这条假设已无人复现，显式放弃并写明代价" });
  assert.equal(a.status, "refuted");
  assert.equal(b.status, "abandoned");
  assert.equal(a.resolution.bound, null);
});

test("改判成 confirmed 同样要 6 条样本（改判推翻的是已经影响过决策的结论）", () => {
  const root = freshRoot("reopen");
  seedPending(root, "H-300");
  resolveHypothesis(root, "H-300", "abandoned", { evidence: "当初先放下，没有继续查这条通道" });
  assert.throws(
    () =>
      reopenHypothesis(root, "H-300", "confirmed", {
        evidence: "后来六次独立复现都失败，说明这条路确实不通",
        reason: "当初放弃得太早，没有把样本补够就下了结论",
      }),
    /独立样本/,
  );
  const reopened = reopenHypothesis(root, "H-300", "confirmed", {
    evidence: "后来六次独立复现都失败，说明这条路确实不通",
    reason: "当初放弃得太早，没有把样本补够就下了结论",
    samples: ["偏移 0x00：EINVAL", "偏移 0x04：EINVAL", "偏移 0x08：EINVAL", "偏移 0x10：EINVAL", "偏移 0x40：EINVAL", "偏移 0x80：EINVAL"],
  });
  assert.equal(reopened.status, "confirmed");
  assert.equal(reopened.resolution.bound.upperBound, 0.5);
});
