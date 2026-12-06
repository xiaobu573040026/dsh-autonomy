import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readJsonl, invalidateReadCache } from "../lib/core/store.js";

/**
 * 第 50 轮收口六（review-impl F9）：账本末行可能正被 append 写到一半。
 *
 * `appendJsonl` 刻意不加锁（加锁让 verify 从 2.0s 变 20.5s），而写一整行
 * 也不保证对读者原子 —— 读者可能读到 `{"id":"H-0` 这样的半截。
 * 把这种半截算成「坏行」，会让面板红条显示「账本坏了」，而真相是「别人在写」。
 *
 * 判据只有一条：末行没有换行符且解析失败 → 单列 `tailPartial`，
 * 既不算坏行、也不抛；坏行（有换行结尾 / 不在末行）照旧如实计数。
 */

const DIR = path.join(
  process.cwd(),
  ".test-tmp",
  `jsonl-tail-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
);

function fresh(name) {
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, name);
  fs.rmSync(file, { force: true });
  invalidateReadCache(file);
  return file;
}

test("末行是半截 JSON 且文件不以换行结尾：照计坏行，另标 tailPartial", () => {
  const file = fresh("half-tail.jsonl");
  fs.writeFileSync(file, `{"id":"A-001"}\n{"id":"A-002"}\n{"id":"H-0`);
  const got = readJsonl(file);
  assert.equal(got.rows.length, 2, "完整行必须读出来");
  assert.equal(got.skipped, 1, "有一行读不出来是事实，不许因为「也许在写」就不计数");
  assert.equal(got.badLines.length, 1);
  assert.equal(got.tailPartial, true, "另标 tailPartial，让上层能解释成因");
});

test("坏行在中间（文件以换行结尾）：照旧如实算坏行", () => {
  const file = fresh("bad-middle.jsonl");
  fs.writeFileSync(file, `{"id":"A-001"}\nnot-json\n{"id":"A-002"}\n`);
  const got = readJsonl(file);
  assert.equal(got.rows.length, 2);
  assert.equal(got.skipped, 1);
  assert.deepEqual(got.badLines, ["not-json"]);
  assert.ok(got.tailPartial !== true, "未置位：只在有半行时才挂这个字段");
});

test("坏行在末行但文件以换行结尾：它是完整的坏行，不是 in-flight", () => {
  const file = fresh("bad-tail-closed.jsonl");
  fs.writeFileSync(file, `{"id":"A-001"}\n{"id":\n`);
  const got = readJsonl(file);
  assert.equal(got.rows.length, 1);
  assert.equal(got.skipped, 1, "有换行结尾说明这一行写完了，只是内容是坏的");
  assert.ok(got.tailPartial !== true, "未置位：只在有半行时才挂这个字段");
});

test("并发追加：写一半时读到 tailPartial，写完再读就看见整行", () => {
  const file = fresh("concurrent-append.jsonl");
  fs.writeFileSync(file, `{"id":"A-001"}\n`);
  // 模拟 appendJsonl 的第一段：只写了半行。
  fs.appendFileSync(file, `{"id":"A-0`);
  invalidateReadCache(file);
  const during = readJsonl(file);
  assert.equal(during.rows.length, 1);
  assert.equal(during.tailPartial, true);
  assert.equal(during.skipped, 1, "半行照计，但成因是「正在写」而不是「数据坏了」");

  // 第二段：把剩下的字节补上。
  fs.appendFileSync(file, `02"}\n`);
  invalidateReadCache(file);
  const after = readJsonl(file);
  assert.equal(after.rows.length, 2, "追加完成后必须看见整行");
  assert.ok(after.tailPartial !== true, "未置位：只在有半行时才挂这个字段");
  assert.equal(after.rows[1].id, "A-002");
});

test("空文件与只有空行：不报 tailPartial", () => {
  const file = fresh("empty.jsonl");
  fs.writeFileSync(file, "");
  const got = readJsonl(file);
  assert.equal(got.rows.length, 0);
  assert.ok(got.tailPartial !== true, "未置位：只在有半行时才挂这个字段");
});
