/**
 * 只追加时增量续读（第 50 轮收口八，review-spec F1）。
 *
 * 为什么要有这条测试：增量读的失效模式是**读到旧内容却毫无征兆** —— 比慢 70ms 危险得多。
 * 所以这里钉的不是「变快了」，而是四条「什么时候必须退回全量」。
 *
 * 实测（evidence-ledger.jsonl 2.4 MB / 4000 行）：冷读 70ms → 命中缓存 4ms → 追加一行后
 * 由 73ms 降到 4ms。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonl, invalidateReadCache } from "../lib/core/store.js";

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-incr-"));
  return path.join(dir, name);
}

function lines(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

test("追加之后，增量读与全量读给出同一个答案", () => {
  const file = tmpFile("a.jsonl");
  fs.writeFileSync(file, lines([{ id: "a", n: 1 }, { id: "b", n: 2 }]));
  const first = readJsonl(file);
  assert.equal(first.rows.length, 2);

  fs.appendFileSync(file, lines([{ id: "c", n: 3 }, { id: "d", n: 4 }]));
  const incremental = readJsonl(file);

  invalidateReadCache(file);
  const full = readJsonl(file);

  assert.equal(incremental.rows.length, 4, "增量读必须看见新追加的两行");
  assert.deepEqual(incremental.rows, full.rows, "增量读与全量读必须逐字段一致");
  assert.equal(incremental.skipped, full.skipped);
  assert.deepEqual(incremental.badLines, full.badLines);
});

test("整份改写（换 inode）之后必须重读，不许拿旧缓存", () => {
  const file = tmpFile("b.jsonl");
  fs.writeFileSync(file, lines([{ id: "old-1" }, { id: "old-2" }]));
  assert.equal(readJsonl(file).rows.length, 2);

  // 原子写的真实形态：写 tmp 再 rename —— inode 会换。
  // 关键：新内容要**比旧的更长**。否则「size 增长」这个判据本身就能拦住增量，
  // 变异体（去掉 inode 检查）会被 size 检查兜住，测试就抓不到它（第 50 轮实测：首版写成 1 行，变异体仍绿）。
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, lines([{ id: "new-1" }, { id: "new-2" }, { id: "new-3" }]));
  fs.renameSync(tmp, file);

  const after = readJsonl(file);
  assert.equal(after.rows.length, 3, "rename 改写后必须读到新内容（只认 size 增长会把新旧拼在一起）");
  assert.equal(after.rows[0].id, "new-1");
});

test("上次读到半行时不许走增量（半行补全后必须看见完整行）", () => {
  const file = tmpFile("c.jsonl");
  const complete = JSON.stringify({ id: "complete" }) + "\n";
  const half = JSON.stringify({ id: "half", note: "x".repeat(20) });
  fs.writeFileSync(file, complete + half.slice(0, 10));

  const first = readJsonl(file);
  assert.equal(first.rows.length, 1);
  assert.equal(first.tailPartial, true, "半行要被标出来（而不是当成坏行吞掉）");

  // 把剩下的半行补完
  fs.appendFileSync(file, half.slice(10) + "\n");
  const second = readJsonl(file);
  assert.equal(second.rows.length, 2, "补全之后必须能读到那一行");
  assert.equal(second.rows[1].id, "half");
  assert.ok(second.tailPartial !== true, "没有半行了就不该再挂这个字段");
});

test("追加的坏行照常计数（增量读不许把坏行静默吞掉）", () => {
  const file = tmpFile("d.jsonl");
  fs.writeFileSync(file, lines([{ id: "ok-1" }]));
  assert.equal(readJsonl(file).rows.length, 1);

  fs.appendFileSync(file, "{not json}\n" + JSON.stringify({ id: "ok-2" }) + "\n");
  const after = readJsonl(file);
  assert.equal(after.rows.length, 2);
  assert.equal(after.skipped, 1, "坏行必须如实计数");
  assert.equal(after.badLines.length, 1);
});
