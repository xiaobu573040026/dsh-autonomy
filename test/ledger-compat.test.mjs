// 第 35 轮守卫：账本字段改名之后，旧行必须还能被新代码读。
//
// 为什么要有它：第 34 轮把判级理由的账本字段从 `reasons` 改成 `levelReasons`
// （与拦截理由 `reason` 区分），gates 行计数从 `open` 改成 `openHypotheses`。
// 改名的当天就漏了一处读侧 —— lib/tools.js 的「L2 级操作待补证据」列表仍读
// `row.reasons`，于是**新行的原因会静默变空**：不报错、不崩，只是不显示了。
// 静默丢失比报错更难发现，所以这类改名必须钉成断言。
//
// 守三条线：
//   ① 新格式行读得到；
//   ② 旧格式行（历史账本里真实存在的写法）也读得到；
//   ③ 源码里读判级理由的地方必须用兼容写法，不许出现裸 `row.reasons`。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { requiresEvidence, unresolvedL2 } from "../lib/core/gate.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = path.join(ROOT, ".test-tmp", "ledger-compat");

/** 造一个只含 gates.jsonl 的临时 state 目录。 */
function stateWith(rows, name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "gates.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf8",
  );
  return dir;
}

const NEW_ROW = {
  ts: "2026-12-02T02:20:00.000Z",
  kind: "level",
  level: "L2",
  levelReasons: ["irreversible"],
  evidenceRef: null,
  tool: "ops_bash",
  outcome: "error",
  callId: "call-new",
};
const OLD_ROW = { ...NEW_ROW, levelReasons: undefined, reasons: ["irreversible"], callId: "call-old" };
delete OLD_ROW.levelReasons;

test("新格式行（levelReasons）读得到，也算「必须留证据」那一类", () => {
  const dir = stateWith([NEW_ROW], "new");
  const rows = unresolvedL2(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].callId, "call-new");
  assert.equal(requiresEvidence(rows[0]), true, "新行必须被认成需补证据的 L2");
});

test("旧格式行（reasons）也读得到 —— 历史账本不能因为改名就作废", () => {
  const dir = stateWith([OLD_ROW], "old");
  const rows = unresolvedL2(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].callId, "call-old");
  assert.equal(requiresEvidence(rows[0]), true, "旧行的 reasons 也必须被认");
});

test("新旧两种行混在一起时，都能被认出来", () => {
  const dir = stateWith([NEW_ROW, OLD_ROW], "mixed");
  const rows = unresolvedL2(dir);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.callId).sort(), ["call-new", "call-old"]);
});

test("读判级理由的地方不许出现裸 row.reasons（必须两个名字都认）", () => {
  const targets = [
    path.join(ROOT, "lib", "tools.js"),
    path.join(ROOT, "lib", "core", "gate.js"),
    path.join(ROOT, "lib", "index.js"),
  ];
  for (const file of targets) {
    const src = fs.readFileSync(file, "utf8");
    const lines = src.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.includes("row.reasons")) return;
      assert.ok(
        line.includes("row.levelReasons"),
        `${path.basename(file)}:${i + 1} 裸读 row.reasons，改名后新行会静默丢理由：${line.trim()}`,
      );
    });
  }
});

test("改名必须在语义字典里登记（否则后来人只看到一半的世界）", () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs", "state-schema.md"), "utf8");
  assert.ok(doc.includes("levelReasons"), "字典里没有 levelReasons");
  assert.ok(doc.includes("openHypotheses"), "字典里没有 openHypotheses");
});
