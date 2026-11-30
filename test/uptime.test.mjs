// 运行跨度（uptime）的回归测试。
//
// 这个模块存在的理由：design.md 缺口⑦「真宿主长跑未验证」听上去需要一次实验，
// 实际上缺的是读数 —— 跨度多久、记了多少事件、注册快照是哪一版写的。
// 所以测试要钉住的不是"能不能算"，而是"每种读数对应什么结论"，
// 尤其是 unverified：注册快照缺工具时必须明说"真机跑的很可能是旧 bundle"，
// 而不是含糊地报"一切正常"。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EXPECTED_TOOLS, fmtSpan, renderSpan, runtimeSpan } from "../lib/core/uptime.js";

function makeState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-uptime-"));
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  return dir;
}

const writeJsonl = (file, rows) => {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), "utf8");
};

const NOW = new Date("2026-11-30T12:00:00.000Z");

test("空库：verdict=empty，跨度 0，不抛", () => {
  const dir = makeState();
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.verdict, "empty");
  assert.equal(span.events, 0);
  assert.equal(span.spanMs, 0);
  assert.equal(span.firstAt, null);
  assert.match(renderSpan(span), /还没有任何事件/);
});

test("跨度不足 1 小时：verdict=short（跑过，但够不上长跑证据）", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "events.jsonl"), [
    { ts: "2026-11-30T11:30:00.000Z", type: "a" },
    { ts: "2026-11-30T11:50:00.000Z", type: "b" },
  ]);
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.verdict, "short", renderSpan(span));
  assert.equal(span.events, 2);
  assert.match(renderSpan(span), /够不上「长跑」/);
});

test("跨度够长且注册覆盖全部期望工具：verdict=ok", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "events.jsonl"), [
    { ts: "2026-11-29T00:00:00.000Z", type: "a" },
    { ts: "2026-11-30T06:00:00.000Z", type: "b" },
  ]);
  fs.writeFileSync(
    path.join(dir, "registration.json"),
    JSON.stringify({ at: "2026-11-30T05:00:00.000Z", total: EXPECTED_TOOLS.length, ok: [...EXPECTED_TOOLS], failed: [] }),
    "utf8",
  );
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.verdict, "ok", renderSpan(span));
  assert.equal(span.registration.missing.length, 0);
  assert.match(renderSpan(span), new RegExp(`期望的 ${EXPECTED_TOOLS.length} 个都在`));
});

test("注册快照缺工具：verdict=unverified，并逐个点名缺谁", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "events.jsonl"), [
    { ts: "2026-11-29T00:00:00.000Z", type: "a" },
    { ts: "2026-11-30T06:00:00.000Z", type: "b" },
  ]);
  const partial = EXPECTED_TOOLS.slice(0, 8);
  fs.writeFileSync(
    path.join(dir, "registration.json"),
    JSON.stringify({ at: "2026-11-30T05:00:00.000Z", total: partial.length, ok: partial, failed: [] }),
    "utf8",
  );
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.verdict, "unverified", renderSpan(span));
  assert.deepEqual(span.registration.missing, EXPECTED_TOOLS.slice(8));
  assert.match(renderSpan(span), /真机当前跑的可能不是这份代码|旧 bundle/);
});

test("fmtSpan 三档可读，且事件条数与盘上一致", () => {
  assert.match(fmtSpan(30 * 60000), /分钟$/);
  assert.match(fmtSpan(5 * 3600000), /小时$/);
  assert.match(fmtSpan(50 * 3600000), /天/);
  assert.equal(fmtSpan(0), "0 分钟");
  assert.equal(fmtSpan(NaN), "0 分钟");

  const dir = makeState();
  writeJsonl(path.join(dir, "events.jsonl"), [{ ts: "2026-11-30T00:00:00.000Z" }, { ts: "2026-11-30T01:00:00.000Z" }]);
  writeJsonl(path.join(dir, "gates.jsonl"), [{ ts: "2026-11-30T00:30:00.000Z", kind: "allow" }]);
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.events, 2);
  assert.equal(span.gates, 1);
  assert.equal(span.firstAt, "2026-11-30T00:00:00.000Z");
  assert.equal(span.lastAt, "2026-11-30T01:00:00.000Z");
});

test("会话数只认真带标识的闸门行，样本量要说出来（不拿 turn 数冒充跨会话）", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "events.jsonl"), [{ ts: "2026-11-30T00:00:00.000Z" }, { ts: "2026-11-30T02:00:00.000Z" }]);
  writeJsonl(path.join(dir, "gates.jsonl"), [
    { ts: "2026-11-30T00:10:00.000Z", kind: "allow", sessionId: "s-a" },
    { ts: "2026-11-30T00:20:00.000Z", kind: "allow", sessionId: "s-a" },
    { ts: "2026-11-30T00:30:00.000Z", kind: "level", sessionId: "s-b" },
    { ts: "2026-11-30T00:40:00.000Z", kind: "allow" },              // 老记录：没有标识
    { ts: "2026-11-30T00:50:00.000Z", kind: "allow", sessionId: "" }, // 空串不算一个会话
  ]);
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.sessions.known, 2, "只有 s-a / s-b 两个会话");
  assert.equal(span.sessions.rows, 3, "带标识的行只有 3 条，必须把样本量说出来");
  const text = renderSpan(span);
  assert.match(text, /3 条带会话标识的闸门记录里，看到 2 个不同会话/);
});

test("一条带标识的都没有时，明说统计不出来，不许编一个数", () => {
  const dir = makeState();
  writeJsonl(path.join(dir, "events.jsonl"), [{ ts: "2026-11-30T00:00:00.000Z" }, { ts: "2026-11-30T02:00:00.000Z" }]);
  writeJsonl(path.join(dir, "gates.jsonl"), [{ ts: "2026-11-30T00:30:00.000Z", kind: "allow" }]);
  const span = runtimeSpan(dir, { now: NOW });
  assert.equal(span.sessions.known, 0);
  assert.match(renderSpan(span), /这一项不填/);
});
