// bi-temporal（D3）：假设不是"有/没有"，而是"在一段时间里成立"。
//
// 为什么要有这一层：Zep/Graphiti 把时间分成「事件发生的时间」(valid time) 与
// 「系统知道这件事的时间」(transaction time)。本项目此前只有后者 —— 一条假设被
// 判否之后，除了 status 变一下就什么都没留下，"它 11-28 那天成立过吗"这个问题
// 无法回答。补上 validFrom/validUntil 之后，关闭是**钉住区间右端**，不是删除。
//
// 外部先例：
//   - Zep / Graphiti 的 bi-temporal 数据模型（invalidated_at 而非 delete）
//   - SQL:2011 的 system-versioned tables（PERIOD FOR SYSTEM_TIME）
//   - Datomic 的 datoms（每次断言带 tx，历史不可变、只追加）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { isValidAt, validityOf, validitySpan } from "../lib/core/gate.js";
import { isValidAt as gateIsValidAt } from "../lib/core/gate.js";
import { recordFailure, resolveHypothesis } from "../lib/core/gate.js";

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "dsh-bitemporal-"));
const exec = (command) => ({ name: "pwsh", callId: "c1", arguments: { command } });

test("新建假设带 validFrom，且 validUntil 为空（区间右端敞开）", () => {
  const dir = tempRoot();
  const { record } = recordFailure(dir, {
    execution: exec("node build/x.mjs"),
    outcome: "error",
    signals: ["exit:1"],
    text: "boom",
    sessionId: "s1",
  });
  assert.ok(record.validFrom, "新建时必须有 validFrom");
  assert.equal(record.validUntil, null, "没关闭就必须是 null，不能填个未来时间来假装有区间");
  assert.equal(record.validFrom, record.createdAt, "正常情况下两者同值");
  const span = validityOf(record);
  assert.equal(span.open, true);
});

test("关闭是钉住区间右端，不是删除记录（记录仍在库里）", () => {
  const dir = tempRoot();
  const { record } = recordFailure(dir, {
    execution: exec("node build/y.mjs"),
    outcome: "error",
    signals: ["exit:1"],
    text: "boom",
    sessionId: "s1",
  });
  resolveHypothesis(dir, record.id, "refuted", { evidence: "之后同一命令跑了 30 次都通过" });

  const rows = fs
    .readFileSync(path.join(dir, "pending.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const closed = rows.find((row) => row.id === record.id);
  assert.ok(closed, "关闭后记录必须还在 —— 删掉就再也回答不了「它当时成立过吗」");
  assert.equal(closed.status, "refuted");
  assert.ok(closed.validUntil, "关闭必须钉住 validUntil");
  assert.equal(closed.validUntil, closed.resolution.at, "区间右端应与关闭时刻一致");
});

test("区间左闭右开：成立那一刻算成立，关闭那一刻已不成立", () => {
  const row = {
    createdAt: "2026-11-28T12:00:00.000Z",
    validFrom: "2026-11-28T12:00:00.000Z",
    validUntil: "2026-11-29T12:00:00.000Z",
    status: "refuted",
  };
  assert.equal(isValidAt(row, "2026-11-28T12:00:00.000Z"), true, "左端当刻成立");
  assert.equal(isValidAt(row, "2026-11-29T11:59:59.000Z"), true, "右端前一毫秒成立");
  assert.equal(isValidAt(row, "2026-11-29T12:00:00.000Z"), false, "右端当刻不成立（左闭右开）");
  assert.equal(isValidAt(row, "2026-11-27T00:00:00.000Z"), false, "左端之前不成立");
});

test("未关闭的假设在任意未来时刻都成立", () => {
  const row = { createdAt: "2026-11-28T12:00:00.000Z", validFrom: "2026-11-28T12:00:00.000Z", validUntil: null };
  assert.equal(isValidAt(row, "2030-01-01T00:00:00.000Z"), true);
});

test("老记录（没有 validFrom/validUntil）用 createdAt 与 resolution.at 兜底", () => {
  const legacy = {
    createdAt: "2026-11-28T12:00:00.000Z",
    status: "refuted",
    resolution: { at: "2026-11-29T12:00:00.000Z", evidence: "老数据" },
  };
  const span = validityOf(legacy);
  assert.equal(span.from, legacy.createdAt);
  assert.equal(span.until, legacy.resolution.at);
  assert.equal(isValidAt(legacy, "2026-11-29T06:00:00.000Z"), true, "老记录也要能算区间，否则历史成了黑洞");
  assert.equal(isValidAt(legacy, "2026-11-30T00:00:00.000Z"), false);
});

test("validitySpan：open 算到现在，已关闭算到右端", () => {
  const closed = { validFrom: "2026-11-28T00:00:00.000Z", validUntil: "2026-11-29T00:00:00.000Z" };
  assert.equal(validitySpan(closed) / 3600000, 24);

  const open = { validFrom: "2026-11-28T00:00:00.000Z", validUntil: null };
  const twoDaysLater = new Date("2026-11-30T00:00:00.000Z");
  assert.equal(validitySpan(open, twoDaysLater) / 3600000, 48, "open 的时长要随 now 走，不能写死");
});

test("坏数据不抛：没有时间戳的返回 null / false，让上层照常渲染", () => {
  assert.equal(validityOf({}).from, null);
  assert.equal(validityOf(null).from, null);
  assert.equal(isValidAt({}, new Date()), false);
  assert.equal(validitySpan({}), null);
  assert.equal(isValidAt({ validFrom: "不是时间" }, new Date()), false);
});

test("gate.js 导出的 isValidAt 与自身一致（防止两处各算一遍导致面板与闸门对不上）", () => {
  const row = { validFrom: "2026-11-28T00:00:00.000Z", validUntil: "2026-11-29T00:00:00.000Z" };
  assert.equal(isValidAt(row, "2026-11-28T12:00:00Z"), gateIsValidAt(row, "2026-11-28T12:00:00Z"));
});
