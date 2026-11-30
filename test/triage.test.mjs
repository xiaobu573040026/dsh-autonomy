import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TRIAGE_REFUTED, renderTriage, triagePending } from "../lib/core/triage.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRIAGE_FILE = path.join(path.dirname(HERE), "lib", "core", "triage.js");
const SELFAUDIT_FILE = path.join(path.dirname(HERE), "lib", "core", "selfaudit.js");

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T20:00:00.000Z");

function hours(n) {
  return new Date(NOW - n * HOUR).toISOString();
}

function hypothesis(over = {}) {
  return {
    id: "H-001",
    tool: "ops_bash",
    status: "open",
    createdAt: hours(5),
    lastSeen: hours(5),
    occurrences: 1,
    ...over,
  };
}

test("创建之后同工具成功过 → 判 refuted，并带上成功样本数", () => {
  const result = triagePending({
    pending: [hypothesis()],
    gates: [
      { ts: hours(4), tool: "ops_bash", outcome: "ok" },
      { ts: hours(2), tool: "ops_bash", outcome: "ok" },
    ],
    now: NOW,
  });
  assert.equal(result.summary.refutable, 1);
  assert.equal(result.summary.escalate, 0);
  const item = result.autoResolvable[0];
  assert.equal(item.id, "H-001");
  assert.equal(item.verdict, TRIAGE_REFUTED);
  assert.equal(item.successes, 2);
  // 最近的成功时间是 2 小时前，不是 4 小时前那个
  assert.equal(item.lastSuccess, hours(2));
  assert.match(item.evidence, /成功调用 2 次/);
});

test("创建之前的成功样本不算：不能拿「以前好过」证明「这次不会坏」", () => {
  const result = triagePending({
    pending: [hypothesis({ createdAt: hours(3), lastSeen: hours(1) })],
    gates: [
      { ts: hours(9), tool: "ops_bash", outcome: "ok" },
      { ts: hours(4), tool: "ops_bash", outcome: "ok" },
    ],
    now: NOW,
  });
  assert.equal(result.summary.refutable, 0, "创建之前的成功不能用来关闭假设");
  assert.equal(result.summary.escalate, 1, "近期仍在复现且无成功样本 → 交给人");
});

test("一直没成功且仍在复现 → escalate，绝不自动 confirmed", () => {
  const result = triagePending({
    pending: [hypothesis({ createdAt: hours(6), lastSeen: hours(1), occurrences: 4 })],
    gates: [{ ts: hours(2), tool: "ops_bash", outcome: "error" }],
    now: NOW,
  });
  assert.equal(result.summary.escalate, 1);
  assert.equal(result.summary.refutable, 0);
  assert.equal(result.autoResolvable.length, 0);
  const item = result.escalate[0];
  assert.equal(item.occurrences, 4);
  assert.match(item.evidence, /需要人看现场/);
  assert.doesNotMatch(item.evidence, /confirmed/);
});

test("静默超过窗口 → stale，代价写在证据里", () => {
  const result = triagePending({
    pending: [hypothesis({ createdAt: hours(30), lastSeen: hours(20) })],
    gates: [],
    now: NOW,
  });
  assert.equal(result.summary.stale, 1);
  assert.equal(result.summary.escalate, 0);
  const item = result.stale[0];
  assert.equal(item.quietHours, 20);
  assert.match(item.evidence, /真要是隐藏问题/);
});

test("窗口边界：正好等于 windowMs 算过期，差一点不算", () => {
  const windowMs = 12 * HOUR;
  const atBoundary = triagePending({
    pending: [hypothesis({ createdAt: hours(20), lastSeen: hours(12) })],
    gates: [],
    now: NOW,
    windowMs,
  });
  assert.equal(atBoundary.summary.stale, 1, "quietMs == windowMs 应判过期（>=）");

  const justUnder = triagePending({
    pending: [hypothesis({ createdAt: hours(20), lastSeen: hours(11.9) })],
    gates: [],
    now: NOW,
    windowMs,
  });
  assert.equal(justUnder.summary.stale, 0);
  assert.equal(justUnder.summary.escalate, 1);
});

test("只处理 open：已关闭的假设不能重复分诊", () => {
  const result = triagePending({
    pending: [
      hypothesis({ id: "H-001", status: "refuted" }),
      hypothesis({ id: "H-002", status: "abandoned" }),
      hypothesis({ id: "H-003", status: "open" }),
    ],
    gates: [{ ts: hours(1), tool: "ops_bash", outcome: "ok" }],
    now: NOW,
  });
  assert.equal(result.summary.open, 1);
  assert.deepEqual(result.autoResolvable.map((x) => x.id), ["H-003"]);
});

test("不同工具的成功样本不能互相救：read 成功关不掉 ops_bash 的假设", () => {
  const result = triagePending({
    pending: [hypothesis({ tool: "ops_bash" })],
    gates: [
      { ts: hours(3), tool: "read", outcome: "ok" },
      { ts: hours(2), tool: "grep", outcome: "ok" },
    ],
    now: NOW,
  });
  assert.equal(result.summary.refutable, 0, "工具之间不共享成功证据");
  assert.equal(result.summary.escalate, 1);
});

test("null / undefined / 缺字段的输入不许抛：坏数据只能被跳过", () => {
  assert.doesNotThrow(() => triagePending({}));
  assert.doesNotThrow(() => triagePending({ pending: null, gates: null }));
  assert.doesNotThrow(() => triagePending({ pending: [null, undefined, {}], gates: [null, { tool: "x" }] }));
  const result = triagePending({ pending: [null, { id: "H-9" }], gates: [] });
  assert.equal(result.summary.open, 0, "缺 id/tool/createdAt 的行直接跳过");
});

test("渲染摘要：三种去处各自的措辞与计数", () => {
  const result = triagePending({
    pending: [
      hypothesis({ id: "H-001" }),
      hypothesis({ id: "H-002", tool: "pwsh", createdAt: hours(30), lastSeen: hours(20) }),
      hypothesis({ id: "H-003", tool: "read", createdAt: hours(6), lastSeen: hours(1) }),
    ],
    gates: [{ ts: hours(2), tool: "ops_bash", outcome: "ok" }],
    now: NOW,
  });
  const text = renderTriage(result);
  assert.match(text, /未决 3 条：可自动关闭 1 条 \/ 过期 1 条 \/ 要人看 1 条/);
  assert.match(text, /\[可关\] H-001/);
  assert.match(text, /\[过期\] H-002/);
  assert.match(text, /\[要人看\] H-003/);
  assert.equal(renderTriage({ summary: { open: 0, refutable: 0, stale: 0, escalate: 0 } }), "没有未决假设需要分诊。");
});

// ---- 放弃复核（abandoned review）----
// 语义：abandoned 不是结论，只是「这条路我暂时走不通」。时间一长它会被当成结论用，
// 所以要用客观事实（放弃之后同一工具又成功过几次）把它翻出来。

test("放弃复核：放弃之后成功 ≥3 次 → 可疑", async () => {
  const { abandonedReview } = await import("../lib/core/triage.js");
  const t0 = Date.parse("2026-11-20T00:00:00.000Z");
  const r = abandonedReview({
    pending: [{ id: "H-1", tool: "ops_bash", status: "abandoned", head: "x", resolution: { at: "2026-11-21T00:00:00.000Z" } }],
    gates: [
      { tool: "ops_bash", outcome: "ok", ts: "2026-11-22T00:00:00.000Z" },
      { tool: "ops_bash", outcome: "ok", ts: "2026-11-23T00:00:00.000Z" },
      { tool: "ops_bash", outcome: "ok", ts: "2026-11-24T00:00:00.000Z" },
    ],
    now: t0,
  });
  assert.equal(r.summary.abandoned, 1);
  assert.equal(r.summary.suspicious, 1);
  assert.equal(r.suspicious[0].successes, 3);
});

test("放弃复核：只成功 2 次不算可疑（阈值默认 3，可调）", async () => {
  const { abandonedReview } = await import("../lib/core/triage.js");
  const gates = [
    { tool: "pwsh", outcome: "ok", ts: "2026-11-22T00:00:00.000Z" },
    { tool: "pwsh", outcome: "ok", ts: "2026-11-23T00:00:00.000Z" },
  ];
  const base = {
    pending: [{ id: "H-1", tool: "pwsh", status: "abandoned", resolution: { at: "2026-11-21T00:00:00.000Z" } }],
    gates,
  };
  assert.equal(abandonedReview(base).summary.suspicious, 0);
  assert.equal(abandonedReview({ ...base, minSuccesses: 2 }).summary.suspicious, 1);
});

test("放弃复核：放弃之前的成功不算（前置成功说明不了后来又能用）", async () => {
  const { abandonedReview } = await import("../lib/core/triage.js");
  const r = abandonedReview({
    pending: [{ id: "H-1", tool: "edit", status: "abandoned", resolution: { at: "2026-11-21T00:00:00.000Z" } }],
    gates: [
      { tool: "edit", outcome: "ok", ts: "2026-11-20T00:00:00.000Z" },
      { tool: "edit", outcome: "ok", ts: "2026-11-20T01:00:00.000Z" },
      { tool: "edit", outcome: "ok", ts: "2026-11-20T02:00:00.000Z" },
    ],
  });
  assert.equal(r.summary.suspicious, 0);
});

test("放弃复核：只认 abandoned，open / refuted 不参与", async () => {
  const { abandonedReview } = await import("../lib/core/triage.js");
  const r = abandonedReview({
    pending: [
      { id: "H-1", tool: "ops_bash", status: "open", resolution: null },
      { id: "H-2", tool: "ops_bash", status: "refuted", resolution: { at: "2026-11-21T00:00:00.000Z" } },
      { id: "H-3", tool: "ops_bash", status: "abandoned", resolution: { at: "2026-11-21T00:00:00.000Z" } },
    ],
    gates: [{ tool: "ops_bash", outcome: "ok", ts: "2026-11-22T00:00:00.000Z" }],
  });
  assert.equal(r.summary.abandoned, 1);
});

test("回归（真 bug）：自检第 9 项必须用 includeClosed 读，否则永远报 0 条", async () => {
  const { selfAudit } = await import("../lib/core/selfaudit.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-audit-ab-"));
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(dir, "kb"), { recursive: true });
  const write = (file, rows) => fs.writeFileSync(path.join(dir, file), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  write("pending.jsonl", [
    { id: "H-1", tool: "ops_bash", status: "abandoned", head: "tool call aborted before dispatch", resolution: { at: "2026-11-21T00:00:00.000Z" } },
  ]);
  write("gates.jsonl", [
    { tool: "ops_bash", outcome: "ok", ts: "2026-11-22T00:00:00.000Z" },
    { tool: "ops_bash", outcome: "ok", ts: "2026-11-23T00:00:00.000Z" },
    { tool: "ops_bash", outcome: "ok", ts: "2026-11-24T00:00:00.000Z" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-25T00:00:00.000Z") }).checks.find((c) => c.id === "abandoned-suspicious");
  assert.ok(check, "第 9 项必须存在");
  assert.equal(check.count, 1, `loadPending 只读 open 时这里会是 0（自欺）：${check.detail}`);
});

test("要人看的假设必须提示「稍后重跑」：成功样本可能要等一会儿才产生", () => {
  // 2026-11-30 实测：H-261 第一次跑 triage 被判「1 次复现且无成功样本」，
  // 10 分钟后同一工具已有 18 次成功 → 再跑就自动关了。
  // 不提示这一句，人看到「要人看」会白跑一趟现场。
  const result = triagePending({
    pending: [hypothesis({ id: "H-900", createdAt: hours(0.17), lastSeen: hours(0.1) })],
    gates: [],
    records: [],
    now: NOW,
  });
  assert.equal(result.escalate.length, 1);
  assert.match(result.escalate[0].evidence, /稍后重跑/);
  assert.match(renderTriage(result), /稍后重跑/);
});

test("「静默多久」与「挂了多久」是两个量，默认值只能有一个来源（否则读者以为谁算错了）", () => {
  // 第十三轮审查的真缺陷：triage 用「静默 12 小时」判 stale（会真的关），
  // selfaudit 用「存活 3 天」提醒（只 warn）；两个量不同、后果不同，值不同是对的，
  // 但两处各写一遍默认值、标题又都叫「没人管」，读者只会以为其中一个算错了。
  const triageSrc = fs.readFileSync(TRIAGE_FILE, "utf8");
  const auditSrc = fs.readFileSync(SELFAUDIT_FILE, "utf8");

  assert.match(
    triageSrc,
    /export const DEFAULT_QUIET_MS = 12 \* 60 \* 60 \* 1000/,
    "静默窗口默认值必须在 triage.js 定义一次（DEFAULT_QUIET_MS）",
  );
  assert.match(
    triageSrc,
    /export const DEFAULT_STALE_DAYS = 3/,
    "存活时长默认值必须在 triage.js 定义一次（DEFAULT_STALE_DAYS）",
  );
  assert.match(triageSrc, /windowMs = DEFAULT_QUIET_MS/, "triagePending 的默认值要引用常量，不许再写字面量");
  assert.match(
    auditSrc,
    /opts\.staleDays \?\? DEFAULT_STALE_DAYS/,
    "selfaudit 必须 import 同一个常量，不许自己再写一个 3",
  );
  assert.doesNotMatch(
    auditSrc,
    /opts\.staleDays \?\? 3\b/,
    "selfaudit 里不许再出现字面量默认值（两处各写一遍就会漂移）",
  );
  // 文案上也要分得开：一个说「静默」，一个说「存活」。
  assert.match(triageSrc, /静默/, "triage 的措辞应当用「静默」（多久没再出现）");
  assert.match(auditSrc, /存活时长/, "selfaudit 的措辞应当用「存活时长」（从创建到现在）");
});

test("工具名两种写法必须归一化：ops_bash 的成功样本要能关掉 tool=bash 的假设", () => {
  // 第 14 轮审查抓到的真缺陷：triage 三处都裸取 row.tool，没走 judge.js 的 canonicalToolName。
  // 真机实测 pending 里同时有 ops_bash(97) 与 bash(2)，gates 里只有 ops_bash(2047) ——
  // 那 2 条永远匹配不到成功样本，会被判「要人看现场」，而实际上它们之后的成功调用有两千次。
  const pending = [
    { id: "H-alias", status: "open", tool: "bash", createdAt: "2026-11-30T00:00:00.000Z", lastSeen: "2026-11-30T00:00:00.000Z" },
  ];
  const gates = [
    { tool: "ops_bash", outcome: "ok", ts: "2026-11-30T01:00:00.000Z" },
    { tool: "ops_bash", outcome: "ok", ts: "2026-11-30T02:00:00.000Z" },
  ];

  const r = triagePending({ pending, gates, records: [], now: new Date("2026-11-30T03:00:00.000Z") });
  assert.equal(r.summary.refutable, 1, `ops_bash 的 2 次成功必须能关掉 tool=bash 的假设，实际 refutable=${r.summary.refutable}`);
  assert.equal(r.summary.escalate, 0, "归一化之后不该再落到「要人看现场」");
  assert.equal(r.autoResolvable[0].tool, "bash", "报出来的应是规范名（两种写法都归一成 bash）");

  // 反向也要成立：pending 写 ops_bash、gates 写 bash。
  const r2 = triagePending({
    pending: [{ id: "H-alias2", status: "open", tool: "ops_bash", createdAt: "2026-11-30T00:00:00.000Z" }],
    gates: [{ tool: "bash", outcome: "ok", ts: "2026-11-30T01:00:00.000Z" }],
    records: [],
    now: new Date("2026-11-30T03:00:00.000Z"),
  });
  assert.equal(r2.summary.refutable, 1, "反方向同样必须归一化");
});
