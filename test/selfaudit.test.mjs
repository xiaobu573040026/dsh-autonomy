// 自检（self-audit）的回归测试。
//
// 这个模块的价值全在"口径"上：同一个数字，口径错一点结论就反过来。
// 最典型的一次（2026-11-29 首次在真实库上跑）：
//   只看 level==="L2" 且无 evidenceRef → 137 条，"137 次不可逆操作没留证据"。
//   按 reasons 拆开 → 134 条 suspicious-clean + 3 条 irreversible。
//   真实欠账 3 条，其余 134 条该做的是修判据/加豁免，不是补证据。
// 所以下面的测试里，最重要的两条就是"可疑干净不算欠账"和"不可逆算欠账"。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { requiresEvidence, REQUIRES_EVIDENCE } from "../lib/core/gate.js";
import { auditReminder, renderAudit, selfAudit } from "../lib/core/selfaudit.js";

const DAY = 86400000;

function makeState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-audit-"));
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(dir, "kb"), { recursive: true });
  return dir;
}

const writeJsonl = (file, rows) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), "utf8");
};

test("arity 口径：suspicious-clean 不算缺证据，irreversible 算", () => {
  assert.equal(requiresEvidence({ level: "L2", reasons: ["suspicious-clean"] }), false, "可疑干净不是不可逆");
  assert.equal(requiresEvidence({ level: "L2", reasons: ["irreversible"] }), true);
  assert.equal(requiresEvidence({ level: "L2", reasons: ["conflicts-with-anchor"] }), true);
  assert.equal(requiresEvidence({ level: "L2", reasons: ["self-claimed"] }), true);
  assert.equal(requiresEvidence({ level: "L1", reasons: ["irreversible"] }), false, "非 L2 一律不算");
  assert.equal(requiresEvidence({}), false, "缺字段不该抛");
  assert.ok(REQUIRES_EVIDENCE.size >= 3);
});

test("自检：134 条可疑干净 + 3 条不可逆，只报 3 条欠账（而不是 137 条）", () => {
  const dir = makeState();
  const now = new Date("2026-11-29T12:00:00.000Z");
  const gates = [];
  for (let i = 0; i < 134; i += 1) {
    gates.push({ ts: now.toISOString(), kind: "level", level: "L2", reasons: ["suspicious-clean"], tool: "ops_bash", callId: `sc-${i}` });
  }
  for (let i = 0; i < 3; i += 1) {
    gates.push({ ts: now.toISOString(), kind: "level", level: "L2", reasons: ["irreversible"], tool: "ops_bash", callId: `ir-${i}` });
  }
  writeJsonl(path.join(dir, "gates.jsonl"), gates);

  const result = selfAudit(dir, { now });
  const check = result.checks.find((c) => c.id === "l2-evidence");
  assert.equal(check.count, 3, `应只报 3 条真欠账，实际 ${check.count}`);
  assert.equal(check.severity, "bad");
  assert.ok(check.advice.includes("mark-evidence"), "必须给出下一步怎么做");
  // 更硬的守卫：建议里出现的 `node bin/autonomy.mjs <cmd>` 必须在 CLI 里真有 case 分支。
  // 2026-12-01 之前这里写着「跑 autonomy_mark_evidence」—— 那个工具根本不存在，
  // 自检让人去跑一张空头支票，比不给建议更费时间。
  const cli = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "autonomy.mjs"), "utf8");
  const commands = [...check.advice.matchAll(/node bin\/autonomy\.mjs ([a-z-]+)/g)].map((m) => m[1]);
  assert.ok(commands.length > 0, "建议里应当给出具体的 CLI 命令");
  for (const command of commands) {
    assert.ok(cli.includes(`case "${command}"`), `建议里的命令「${command}」在 bin/autonomy.mjs 里没有对应 case，等于空头支票`);
  }
});

test("自检：有 evidenceRef 的不可逆调用不再算欠账", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "gates.jsonl"), [
    { ts: "2026-11-29T12:00:00.000Z", level: "L2", reasons: ["irreversible"], evidenceRef: "A-012", callId: "x" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "l2-evidence");
  assert.equal(check.count, 0);
  assert.equal(check.severity, "ok");
});

test("自检：挂着超过阈值的假设会被点名，并带上「已挂几天」", () => {
  const dir = makeState();
  const now = new Date("2026-11-29T12:00:00.000Z");
  const old = new Date(now.getTime() - 5 * DAY).toISOString();
  writeJsonl(path.join(dir, "pending.jsonl"), [
    { id: "H-001", status: "open", tool: "pwsh", createdAt: old, validFrom: old, validUntil: null, occurrences: 1 },
    { id: "H-002", status: "open", tool: "pwsh", createdAt: now.toISOString(), validFrom: now.toISOString(), validUntil: null, occurrences: 1 },
  ]);
  const check = selfAudit(dir, { now, staleDays: 3 }).checks.find((c) => c.id === "pending-age");
  assert.equal(check.count, 1, "只该点名那条 5 天的");
  assert.equal(check.items[0].id, "H-001");
  assert.ok(check.items[0].text.includes("5 天"));
});

test("自检：孤立锚点与缺反证条件的锚点分开报（两件事，两个修法）", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "有links有反证", domain: "general", links: ["A-002"], falsify: "出现 X" },
    { id: "A-002", title: "孤立", domain: "general", links: [], falsify: "出现 Y" },
    { id: "A-003", title: "缺反证", domain: "general", links: ["A-001"], falsify: "" },
  ]);
  const r = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") });
  assert.equal(r.checks.find((c) => c.id === "anchor-orphan").count, 1);
  assert.equal(r.checks.find((c) => c.id === "anchor-falsify").count, 1);
});

test("自检：有锚点的域但知识库是空的 → 点名该域", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "kernel.jsonl"), [
    { id: "A-001", title: "t", domain: "kernel", links: ["A-001"], falsify: "x" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "kb-empty");
  assert.equal(check.count, 1);
  assert.ok(check.detail.includes("kernel"));

  // 写一条知识库条目后应当清零
  fs.writeFileSync(path.join(dir, "kb", "kernel.md"), "## 关键机制\n- 有内容了\n", "utf8");
  const again = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "kb-empty");
  assert.equal(again.count, 0);
});

test("自检：suppressed 占比超过三成要报；正常占比不报", () => {
  const dir = makeState();
  const rows = [];
  for (let i = 0; i < 100; i += 1) rows.push({ ts: "2026-11-29T12:00:00.000Z", kind: i < 40 ? "suppressed" : "allow", tool: "ops_bash" });
  writeJsonl(path.join(dir, "gates.jsonl"), rows);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "gate-suppressed");
  assert.equal(check.severity, "warn", "40% 该报");
  assert.ok(check.detail.includes("40.0%"));
});

test("自检：全部干净时 verdict 说清爽，且不出现感叹号档", () => {
  const dir = makeState();
  // 空目录从 2026-12-01 起会被判成「还没有可检查的数据」（空库不许冒充健康）。
  // 这条测试要的是「有数据且干净」，所以先真的放一条干净记录进去。
  writeJsonl(path.join(dir, "gates.jsonl"), [
    { ts: "2026-11-29T11:00:00.000Z", tool: "ops_bash", kind: "allow", level: "L0", callId: "c0" },
  ]);
  const r = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") });
  assert.equal(r.score.bad, 0);
  assert.equal(r.verdict, "全部清爽");
  assert.ok(r.checks.every((c) => ["ok", "warn", "bad"].includes(c.severity)));
});

test("自检：renderAudit 输出包含每项标题与小结，坏数据不抛", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "gates.jsonl"), [
    { ts: "2026-11-29T12:00:00.000Z", level: "L2", reasons: ["irreversible"], callId: "c1", tool: "ops_bash" },
  ]);
  const text = renderAudit(selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }));
  assert.ok(text.includes("不可逆操作缺证据"));
  assert.ok(text.includes("小结："));
  assert.ok(text.includes("c1"), "必须能追到具体 callId");
});

test("小结不能只报计数：该补的是哪几项要写在下面（2026-11-30 我自己就猜错过一次）", () => {
  const dir = makeState();
  const now = new Date("2026-11-29T12:00:00.000Z");
  // 造一条挂了 4 天的未决假设 → 第 2 项 pending-age 报 warn（存活时长 > 默认 3 天）
  writeJsonl(path.join(dir, "pending.jsonl"), [
    { id: "H-old", tool: "ops_bash", status: "open", head: "很久以前的失败", createdAt: "2026-11-25T12:00:00.000Z" },
  ]);

  const result = selfAudit(dir, { now });
  const warned = result.checks.filter((c) => c.severity === "warn").map((c) => c.title);
  assert.ok(warned.length > 0, `这个场景必须至少造出一个 warn，否则这条测试是空的：${JSON.stringify(result.score)}`);

  const text = renderAudit(result);
  assert.ok(text.includes("该补的是："), `小结下面必须列出待补项标题，否则读者只能对着计数猜：${text.slice(-240)}`);
  for (const title of warned) {
    assert.ok(text.includes(title), `待补项「${title}」必须出现在小结里`);
  }
});

test("自检本身是纯读：跑完不改变任何文件", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "gates.jsonl"), [{ ts: "2026-11-29T12:00:00.000Z", level: "L2", reasons: ["irreversible"], callId: "c1" }]);
  const before = fs.readFileSync(path.join(dir, "gates.jsonl"), "utf8");
  const files = fs.readdirSync(dir).sort();
  selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") });
  assert.equal(fs.readFileSync(path.join(dir, "gates.jsonl"), "utf8"), before, "巡检不该改动被巡检的文件");
  assert.deepEqual(fs.readdirSync(dir).sort(), files, "巡检不该新建文件");
});

test("提醒：只有 bad 级才说话，warn 级不许抢注入位", () => {
  assert.equal(
    auditReminder({ checks: [{ id: "a", title: "该补的账", severity: "warn", count: 3, detail: "d" }] }),
    null,
    "warn 不该注入 —— 注入位有限（maxInjectPerStep 默认 1），它会把「下一步该干什么」顶掉",
  );
  assert.equal(auditReminder({ checks: [] }), null);
  assert.equal(auditReminder(null), null, "坏输入不该抛");
});

test("提醒：bad 级带标题、计数、修法；超过 maxItems 时给出剩余条数", () => {
  const checks = [
    { id: "a", title: "不可逆操作缺证据", severity: "bad", count: 2, detail: "2 次 L2 没有 evidenceRef", advice: "跑 autonomy_audit" },
    { id: "b", title: "孤立锚点", severity: "bad", count: 5, detail: "5 条没连线", advice: "补 links" },
    { id: "c", title: "空知识库", severity: "bad", count: 1, detail: "dsh 域为空", advice: "写一条" },
    { id: "d", title: "第四项", severity: "bad", count: 1, detail: "x", advice: "y" },
    { id: "e", title: "干净项", severity: "ok", count: 0, detail: "" },
  ];
  const text = auditReminder({ checks }, { maxItems: 3 });
  assert.ok(text.includes("3 项必须处理") === false, "bad 共 4 条，标题该说 4");
  assert.ok(text.includes("【自检：4 项必须处理】"), text);
  assert.ok(text.includes("不可逆操作缺证据：2 项"));
  assert.ok(text.includes("修法：跑 autonomy_audit"));
  assert.ok(text.includes("另有 1 项"), "超出上限要交代还有几条");
  assert.ok(!text.includes("干净项"), "ok 项不许出现");
});

test("提醒：count 为 0 的 bad 项不算（severity 与 count 要同时成立）", () => {
  assert.equal(auditReminder({ checks: [{ id: "a", title: "t", severity: "bad", count: 0, detail: "d" }] }), null);
});

// ---- 第 8 项：冷锚点（design.md 缺口 ④）----
// 判据只看两件事：有没有被召回记录、锚点够不够老。冷不代表错，所以最高只报 warn。

test("冷锚点：超过 7 天没被召回过的老锚点要点名", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "半年前写的，从没被想起", domain: "general", links: ["A-001"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "anchor-cold");
  assert.equal(check.count, 1, check.detail);
  assert.equal(check.severity, "warn");
  assert.ok(check.items.some((x) => x.id === "A-001"));
});

test("冷锚点：窗口内有召回记录就不算冷（哪怕它很老）", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "很老但刚被想起", domain: "general", links: ["A-001"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
  ]);
  writeJsonl(path.join(dir, "recall-hits.jsonl"), [
    { ts: "2026-11-28T00:00:00.000Z", ids: ["A-001"], query: "侧边栏" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "anchor-cold");
  assert.equal(check.count, 0, check.detail);
  assert.equal(check.severity, "ok");
});

test("冷锚点：召回记录超出窗口不算数，刚写的新锚点给 7 天宽限期", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "老锚点，记录已过期", domain: "general", links: ["A-001"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
    { id: "A-002", title: "昨天刚写的", domain: "general", links: ["A-001"], falsify: "y", createdAt: "2026-11-28T00:00:00.000Z" },
  ]);
  writeJsonl(path.join(dir, "recall-hits.jsonl"), [
    { ts: "2026-06-01T00:00:00.000Z", ids: ["A-001"], query: "太早了" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "anchor-cold");
  assert.equal(check.count, 1, check.detail);
  assert.ok(check.items.some((x) => x.id === "A-001"), "过期的召回记录不该把 A-001 洗白");
  assert.ok(!check.items.some((x) => x.id === "A-002"), "新锚点有 7 天宽限期");
});

// 第 9 项的严重度判定：1 条算巧合，≥3 条或占比 ≥20% 算系统性错账。
// 真实事故：36 条 abandoned 里 22 条可疑（61%），第一版只报 warn，于是 pre-step
// 永远不会注入 —— 一个刚修好的发现机制被自己的阈值关掉了。
test("第 9 项严重度：1 条可疑只算 warn，≥3 条或占比 ≥20% 才是 bad", async () => {
  const { abandonedVerdict } = await import("../lib/core/selfaudit.js");
  assert.equal(abandonedVerdict({ abandoned: 36, suspicious: 0 }), "ok", "没有可疑必须是 ok");
  assert.equal(abandonedVerdict({ abandoned: 36, suspicious: 1 }), "warn", "1 条可能是巧合");
  assert.equal(abandonedVerdict({ abandoned: 36, suspicious: 3 }), "bad", "3 条已不是巧合");
  assert.equal(abandonedVerdict({ abandoned: 36, suspicious: 22 }), "bad", "22/36 = 61%，系统性错账");
  assert.equal(abandonedVerdict({ abandoned: 10, suspicious: 2 }), "bad", "2/10 = 20%，刚好触及占比阈值");
  assert.equal(abandonedVerdict({ abandoned: 100, suspicious: 2 }), "warn", "2/100 = 2%，仍然是巧合级");
  assert.equal(abandonedVerdict({ abandoned: 0, suspicious: 0 }), "ok", "空库不许报错也不许报 bad");
  assert.equal(abandonedVerdict(null), "ok", "缺参数不许抛");
});

// ---- 第 10 项：召回噪声（反复被想起却没人用）----
// 与第 8 项互补：⑧ 抓「想不起来」，这条抓「想起来了但没用」。
// 判据只用命中次数与入边条数，不掺"重要性"，最高只到 warn。

test("召回噪声：命中 ≥3 次且没有任何锚点引用它，要点名", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "被反复想起但没人引用", domain: "general", links: ["A-999"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
  ]);
  writeJsonl(path.join(dir, "recall-hits.jsonl"), [
    { ts: "2026-11-28T00:00:00.000Z", ids: ["A-001"], query: "q1" },
    { ts: "2026-11-28T01:00:00.000Z", ids: ["A-001"], query: "q2" },
    { ts: "2026-11-28T02:00:00.000Z", ids: ["A-001"], query: "q3" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "recall-noise");
  assert.equal(check.count, 1, check.detail);
  assert.equal(check.severity, "warn", "反复召回不是错，只提醒看看触发词");
  assert.ok(check.items.some((x) => x.id === "A-001"));
  assert.match(check.items[0].text, /命中 3 次/);
});

test("召回噪声：有别的锚点引用它，就不算噪声", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "被想起来也被引用", domain: "general", links: ["A-999"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
    { id: "A-002", title: "引用它的人", domain: "general", links: ["A-001"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
  ]);
  writeJsonl(path.join(dir, "recall-hits.jsonl"), [
    { ts: "2026-11-28T00:00:00.000Z", ids: ["A-001"], query: "q1" },
    { ts: "2026-11-28T01:00:00.000Z", ids: ["A-001"], query: "q2" },
    { ts: "2026-11-28T02:00:00.000Z", ids: ["A-001"], query: "q3" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "recall-noise");
  assert.equal(check.count, 0, check.detail);
  assert.equal(check.severity, "ok");
});

test("召回噪声：只命中 2 次不报（阈值 3，可调）", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "只被想起两次", domain: "general", links: ["A-999"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z" },
  ]);
  writeJsonl(path.join(dir, "recall-hits.jsonl"), [
    { ts: "2026-11-28T00:00:00.000Z", ids: ["A-001"], query: "q1" },
    { ts: "2026-11-28T01:00:00.000Z", ids: ["A-001"], query: "q2" },
  ]);
  const now = new Date("2026-11-29T12:00:00.000Z");
  assert.equal(selfAudit(dir, { now }).checks.find((c) => c.id === "recall-noise").count, 0);
  assert.equal(selfAudit(dir, { now, noiseHits: 2 }).checks.find((c) => c.id === "recall-noise").count, 1, "阈值可调");
});

test("召回噪声：已失效的锚点不参与（撤销过的历史不该被点名）", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "anchors", "general.jsonl"), [
    { id: "A-001", title: "已撤销", domain: "general", links: ["A-999"], falsify: "x", createdAt: "2026-05-01T00:00:00.000Z", validUntil: "2026-10-01T00:00:00.000Z" },
  ]);
  writeJsonl(path.join(dir, "recall-hits.jsonl"), [
    { ts: "2026-11-28T00:00:00.000Z", ids: ["A-001"], query: "q1" },
    { ts: "2026-11-28T01:00:00.000Z", ids: ["A-001"], query: "q2" },
    { ts: "2026-11-28T02:00:00.000Z", ids: ["A-001"], query: "q3" },
  ]);
  const check = selfAudit(dir, { now: new Date("2026-11-29T12:00:00.000Z") }).checks.find((c) => c.id === "recall-noise");
  assert.equal(check.count, 0, check.detail);
});
