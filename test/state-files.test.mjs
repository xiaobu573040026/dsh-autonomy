// 第 15 轮审查：状态文件被写坏 / 被外部改动时，系统是响亮失败还是静默降级？
//
// 背景（2026-11-30）：`readJsonl` 一直老实返回 `{ rows, skipped }`，`bin/api-report.mjs`
// 的 API 文档也写着「`skipped > 0` 表示有坏行，**必须报出来**，静默跳过等于把损坏伪装成
// 干净」——但 14 个调用点全都把 `skipped` 解构掉了。于是半行 JSON 会让条目静默消失：
// 保真度算出假值、闸门少一条记录，而没有任何出口说过一句话。
//
// 这组测试锁的是「坏了以后有没有人知道」，不是「怎么修」。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { at, readJsonlHealth, LAYOUT } from "../lib/core/store.js";
import { selfAudit } from "../lib/core/selfaudit.js";

function tmpState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-state-"));
}

function put(root, name, text) {
  const file = at(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

test("全部干净时 ok=true、坏行 0，且真的检查了多个 JSONL", () => {
  const root = tmpState();
  // 造数必须给出 ROW_SHAPES 要求的全部字段：gates 要 tool/kind/ts。
  // 少了 ts 会被判形状异常（第 16 轮起的校验），这条测试第一版就漏了 ts 而红过。
  put(root, LAYOUT.pending, `{"id":"H-001","tool":"bash","status":"open"}\n`);
  put(root, LAYOUT.gates, `{"callId":"c1","tool":"bash","kind":"allow","ts":"2026-11-30T00:00:00.000Z"}\n`);

  const health = readJsonlHealth(root);
  assert.equal(health.ok, true);
  assert.equal(health.totalSkipped, 0);
  assert.equal(health.corrupt.length, 0);
  assert.ok(health.checked.length >= 5, `应覆盖多个 JSONL，实际只检查了 ${health.checked.length} 个`);
  // 缺文件的应该算「0 行可读」而不是坏
  const missing = health.checked.find((x) => x.file === LAYOUT.recallHits);
  assert.equal(missing.skipped, 0, "文件不存在不等于坏行");
});

test("三种坏行都算坏，且如实报出条数（半行 / 非 JSON / 好行仍保留）", () => {
  const root = tmpState();
  put(
    root,
    LAYOUT.gates,
    [
      `{"callId":"c1","tool":"bash"}`, // 好行
      `{"callId":"c2","to`, // 写一半被截断
      `not json at all`, // 手改坏
      `{"callId":"c3","tool":"edit"}`, // 好行
    ].join("\n") + "\n",
  );

  const health = readJsonlHealth(root);
  assert.equal(health.ok, false, "有坏行时 ok 必须是 false");
  const gates = health.corrupt.find((x) => x.file === LAYOUT.gates);
  assert.ok(gates, "gates.jsonl 应被判为有坏行");
  assert.equal(gates.skipped, 2, "坏行数要如实报，不能只报「有坏行」");
  assert.equal(gates.rows, 2, "两条好行仍要读出来：坏行不能拖累整份文件");
  assert.equal(health.totalSkipped, 2);
});

test("整个文件读不出来也算坏，并把错误原文带上", () => {
  const root = tmpState();
  // 把 events.jsonl 造成目录：readFileSync 会抛 EISDIR，不是 ENOENT。
  // 「读不出来」和「文件里没数据」是两件事，不能都当空处理。
  fs.mkdirSync(at(root, LAYOUT.events), { recursive: true });

  const health = readJsonlHealth(root);
  assert.equal(health.ok, false);
  const events = health.corrupt.find((x) => x.file === LAYOUT.events);
  assert.ok(events, "events.jsonl 应被判为坏");
  assert.match(String(events.error ?? ""), /EISDIR|illegal operation|directory/i, `错误原文要保留，实际：${events.error}`);
});

test("自检必须把坏行报成 bad，并指名是哪个文件", () => {
  const root = tmpState();
  put(root, LAYOUT.pending, `{"id":"H-001","tool":"bash","status":"open","createdAt":"2026-11-29T00:00:00.000Z"}\n`);
  put(root, LAYOUT.gates, `{"callId":"c1","tool":"bash","kind":"allow"}\n{"callId":"c2","to\n`);

  const result = selfAudit(root, { now: new Date("2026-11-30T00:00:00.000Z") });
  const check = result.checks.find((row) => row.id === "state-files-corrupt");
  assert.ok(check, "自检里必须有「状态文件有坏行」这一项");
  assert.equal(check.severity, "bad", "坏行属于 bad：它意味着已有数据不在任何统计里");
  assert.equal(check.count, 1);
  // 这条测试造的数据是「1 行半 JSON + 1 行 {}」：解析失败 1、形状不对 1。
  // 第 16 轮起两种坏法分开报（修法不同：前者查磁盘，后者查是谁写的）。
  assert.match(check.detail, /1 个文件有问题：1 行解析失败、1 行形状不对/);
  assert.equal(check.items[0].id, LAYOUT.gates, "要点名是哪个文件");
  assert.match(check.items[0].text, /解析失败 1 行 \/ 形状异常 1 行 \/ 可读 \d+ 行/);
  // 结论也要跟着变，不能「有 bad 项但 verdict 说清爽」
  assert.equal(result.verdict, "有必须处理的项目");
});

test("干净状态时自检这一项是 ok，不制造噪声", () => {
  const root = tmpState();
  put(root, LAYOUT.pending, `{"id":"H-001","tool":"bash","status":"open","createdAt":"2026-11-30T00:00:00.000Z"}\n`);

  const result = selfAudit(root, { now: new Date("2026-11-30T00:00:00.000Z") });
  const check = result.checks.find((row) => row.id === "state-files-corrupt");
  assert.equal(check.severity, "ok");
  assert.equal(check.count, 0);
  assert.match(check.detail, /个 JSONL 全部可读（解析失败 0、形状异常 0）/);
});

// 第 19 轮（2026-11-30）：轮转清单里写着一个不存在的键，被 `if (!fileName) continue` 静默跳过。
//
// 现场：lib/index.js 的 runMaintenance 写的是 ["gates", 4000], ["events", 1500],
// ["hypotheses", 4000] —— 而 hypotheses 早在改名时就变成 evidenceLedger 了。
// LAYOUT["hypotheses"] 是 undefined，于是 evidence-ledger.jsonl（当时 3913 行）从改名那天起
// 一次都没轮转过。gates / events 照常轮转，所有出口都显示「维护在跑」，看不出少了一件事。
//
// 这条测试盯的不是「轮转逻辑对不对」，而是「清单里的名字还对不对」——键名漂移比逻辑错误更安静。
test("轮转清单里的每个键都必须真的存在于 LAYOUT（键名漂移会被静默跳过）", () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, "../lib/index.js"), "utf8");
  const block = src.match(/for \(const \[key, keep\] of \[([\s\S]*?)\]\]\) \{/);
  assert.ok(block, "找不到 runMaintenance 里的轮转清单——如果它被重写了，这条守卫要跟着改");

  // 注意别要求结尾的 `]`：上面那次 capture 只到 `["evidenceLedger", 4000`（最后的 `]]` 被
  // 正则自己吃掉了），写成 `\[\s*"key"\s*,\s*\d+\s*\]` 会漏掉最后一项 —— 我第一版就是这么错的，
  // 于是断言「只解析出 2 项」，差点以为源码没改。
  const keys = [...block[1].matchAll(/"([A-Za-z0-9_]+)"\s*,\s*\d+/g)].map((m) => m[1]);
  assert.ok(keys.length >= 3, `清单只解析出 ${keys.length} 项：${keys.join("、")}`);

  for (const key of keys) {
    assert.ok(
      LAYOUT[key],
      `轮转清单里的键 "${key}" 在 LAYOUT 里不存在（现在叫：${Object.keys(LAYOUT).join(" / ")}）—— ` +
        `它会被 if (!fileName) continue 静默跳过，那一类文件从此只涨不减`,
    );
  }

  // evidence-ledger 是最容易被漏掉的那个：它改名过，而且涨得最快。
  assert.ok(
    keys.includes("evidenceLedger"),
    `轮转清单里没有 evidenceLedger（现为 ${keys.join("、")}）—— 判定账本只增不删，必须轮转`,
  );
});

// 第 19 轮（2026-11-30）：rotateJsonl 原来是「锁外读 → 再由 rewriteJsonl 取锁写」，
// 与 driver.js 那个丢更新同形。维护每 5 分钟跑一次，撞上别的进程 append 就会覆盖掉那一行。
// 这属于并发，纯单测测不出来，所以这里锁一条**结构**：已经在锁里的路径不许再自己去取锁。
test("rotateJsonl 整段在锁内，且不再嵌套调用会自己取锁的 rewriteJsonl", () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, "../lib/core/store.js"), "utf8");
  const start = src.indexOf("export function rotateJsonl(");
  assert.ok(start >= 0, "找不到 rotateJsonl");
  const end = src.indexOf("export function rewriteJsonl(", start);
  const block = src.slice(start, end < 0 ? src.length : end);

  assert.match(block, /withLockRetry\(/, "rotateJsonl 必须整段进锁（读也在锁内），否则并发 append 的行会被 rewrite 覆盖");
  assert.doesNotMatch(
    block,
    /^\s*rewriteJsonl\(/m,
    "rotateJsonl 里不许直接调 rewriteJsonl —— 它自己会取锁，而这里已经在锁里；且它写回的是一份旧快照",
  );
  assert.match(block, /rewriteJsonlUnlocked\(/, "锁内写回要用 rewriteJsonlUnlocked（不取锁的版本）");
});


test("轮转不能把坏行吃掉：解析失败的行必须原样留在文件里（第 22 轮）", async () => {
  const { rotateJsonl } = await import("../lib/core/store.js");
  const root = tmpState();
  const file = at(root, LAYOUT.events);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const good = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({ ts: new Date(Date.UTC(2026, 10, 30, 0, 0, i)).toISOString(), type: "tick", i }),
  );
  const bad = ['{"ts":"2026-11-30T00:00:00.000Z","type":"半行"', "这不是 JSON"];
  fs.writeFileSync(file, [...good, ...bad].join("\n") + "\n", "utf8");

  const r = rotateJsonl(file, { keep: 10 });
  assert.equal(r.rotated, 10, `应搬走 10 行，实际 ${r.rotated}`);
  assert.equal(r.badLines, 2, `应报出 2 条坏行，实际 ${r.badLines}`);

  const after = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(after.length, 12, `主文件应留 10 条好行 + 2 条坏行，实际 ${after.length} 行`);
  for (const line of bad) {
    assert.ok(after.includes(line), `坏行原文被吃掉了：${line}`);
  }
  const archived = fs.readFileSync(`${file}.archive.jsonl`, "utf8").trim().split("\n");
  assert.equal(archived.length, 10, "归档里应正好是搬走的 10 条好行，不该混进坏行");
});

test("mutateJsonl 不能把坏行吃掉：改完还要能继续报同一件事（第 22 轮）", async () => {
  const { mutateJsonl } = await import("../lib/core/store.js");
  const root = tmpState();
  const file = at(root, LAYOUT.gates);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const good = [
    JSON.stringify({ tool: "ops_bash", kind: "allow", ts: "2026-11-30T00:00:00.000Z" }),
    JSON.stringify({ tool: "ops_bash", kind: "allow", ts: "2026-11-30T00:00:01.000Z" }),
  ];
  const badLine = "{坏行";
  fs.writeFileSync(file, [...good, badLine].join("\n") + "\n", "utf8");

  const r = mutateJsonl(file, (rows) => rows.map((row) => ({ ...row, marked: true })));
  assert.equal(r.changed, true);
  assert.equal(r.count, 2, "参与改写的只有 2 条能解析的行");
  assert.equal(r.badLines, 1, "改完必须报出还有 1 条坏行");

  const after = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(after.length, 3, `应留 2 条好行 + 1 条坏行，实际 ${after.length} 行`);
  assert.ok(after.includes(badLine), "坏行原文被吃掉了");

  // 而且坏行仍然会被巡检报出来 —— 不然「留在文件里」只是自我安慰。
  const health = readJsonlHealth(root);
  assert.equal(health.ok, false, "有坏行时巡检必须报 bad");
  assert.equal(health.totalSkipped, 1);
});
