// 只读判定必须认得 `ops_` 前缀（2026-11-30）。
// 缺口⑥原文：「名单外新工具默认按推进型」。查下去发现具体形态是：
// 真机工具名带 ops_ 前缀，而 OBSERVATIONAL / EXEMPT_READONLY 是硬名单，
// 于是 ops_grep / ops_glob / ops_inspect_local_file 这些纯只读工具
// 在有未决假设时被当成推进型 —— 看都看不清，就别想自救。
import test from "node:test";
// 注意：gateDecision 默认 options.enabled 为 undefined 就是放行（闸门要显式开启）。
// 测试都必须传 { enabled: true }，否则测的是"闸门没开"这条路径。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { auditGate, gateDecision, recordFailure, isExempt } = await import("../lib/core/gate.js");

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "gate-ops-"));
// 形状要可预测：invocationKey 用的是整份 arguments，多塞一个字段就变成另一次调用。
const exec = (name, command, id = "s1") => ({ name, arguments: command === undefined ? {} : { command }, agent: { session: { id } } });

/** 造一条 hard 级别的未决假设（同一形状失败 3 次 → occurrences=3）。 */
function hardState(root) {
  for (let i = 0; i < 3; i += 1) {
    recordFailure(root, {
      execution: { name: "ops_bash", arguments: { command: "npm run verify" }, callId: `c${i}` },
      outcome: "error",
      signals: ["exit:1"],
      text: "boom",
      sessionId: "s1",
    });
  }
}

test("hard 状态下 ops_ 前缀的只读工具仍然放行（ops_grep / ops_glob / ops_inspect_local_file）", () => {
  const root = dir();
  hardState(root);
  for (const name of ["ops_inspect_local_file", "ops_grep", "ops_glob"]) {
    const d = gateDecision(root, exec(name, "anything"), { enabled: true });
    assert.equal(d.kind, "allow", `${name} 是只读工具，不该被当成推进型拦下`);
  }
});

test("ops_bash 归一化成 bash 后仍算推进型：hard + 同一条命令要被拦", () => {
  const root = dir();
  hardState(root);
  const same = gateDecision(root, exec("ops_bash", "npm run verify"), { enabled: true });
  assert.equal(same.kind, "cancel", "原样重跑同一条失败命令不产生新信息，要拦");
  const changed = gateDecision(root, exec("ops_bash", "node --check lib/index.js"), { enabled: true });
  assert.equal(changed.kind, "allow", "换一条命令就是新样本，必须放行（否则连自救都做不了）");
});

test("名单外的未知工具不会被误杀：形状不同就放行", () => {
  const root = dir();
  hardState(root);
  const d = gateDecision(root, exec("mcp__github__search_repositories", "repo:foo/bar"), { enabled: true });
  assert.equal(d.kind, "allow", "不知道它是什么工具时，默认放行而不是默认拦（拦错的代价是整个 profile 变哑）");
});

test("isExempt 也认归一化名：ops_read_image / ops_grep 算豁免", () => {
  assert.equal(isExempt("ops_grep"), true);
  assert.equal(isExempt("ops_glob"), true);
  assert.equal(isExempt("ops_inspect_local_file"), true);
  assert.equal(isExempt("ops_bash"), false, "ops_bash 不是只读，不该因为前缀被豁免");
  assert.equal(isExempt("autonomy_resolve"), true, "autonomy_* 永远是逃生舱");
});

test("没有未决假设时一切放行（闸门不该凭空制造拦截）", () => {
  const root = dir();
  assert.equal(gateDecision(root, exec("ops_bash", "npm run verify"), { enabled: true }).kind, "allow");
});

// --- 自适应降噪（缺口⑥ 的后半条）---
// 同一形状拦过 N 次还是没新证据时，继续拦只是把工具链变成哑巴：
// 降成 level 放行一次，但在 reason 里写明拦过几次，让人看得见这件事发生过。
function seedCancel(root, command, times = 2) {
  for (let i = 0; i < times; i += 1) {
    auditGate(root, {
      kind: "cancel",
      level: "L2",
      reasons: ["unresolved-hypothesis"],
      tool: "ops_bash",
      callId: `seed${i}`,
      command,
    });
  }
}

test("首次同形状重跑仍要拦（还没到降噪阈值）", () => {
  const root = dir();
  hardState(root);
  const d = gateDecision(root, exec("ops_bash", "npm run verify"), { enabled: true });
  assert.equal(d.kind, "cancel");
});

test("同一命令被拦过 2 次后放行一次并写明次数（kind=level，不是静默 allow）", () => {
  const root = dir();
  hardState(root);
  seedCancel(root, "npm run verify", 2);
  const d = gateDecision(root, exec("ops_bash", "npm run verify"), { enabled: true });
  assert.equal(d.kind, "level", "降噪不是消失：要说得出拦过几次");
  assert.match(d.reason, /拦过 2 次/);
});

test("降噪只针对同一条命令：换一条仍按正常逻辑放行，不受计数影响", () => {
  const root = dir();
  hardState(root);
  seedCancel(root, "npm run verify", 5);
  const d = gateDecision(root, exec("ops_bash", "node --check lib/index.js"), { enabled: true });
  assert.equal(d.kind, "allow");
});

test("noiseAfter 可调：设成 99 时拦过 2 次也还是拦", () => {
  const root = dir();
  hardState(root);
  seedCancel(root, "npm run verify", 2);
  const d = gateDecision(root, exec("ops_bash", "npm run verify"), { enabled: true, noiseAfter: 99 });
  assert.equal(d.kind, "cancel");
});
