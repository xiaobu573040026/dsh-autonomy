// 缺口⑧：`hypotheses.jsonl` 这个名字把「判定账本」说成了「假设队列」。
// 反例是我自己：曾经拿它当未关闭假设读，统计出来的数字全是错的。
// 改名之外必须有迁移 —— 老用户目录里只有旧文件名，改名后读不到等于丢数据。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { LAYOUT, migrateLegacyFiles, readJsonl, appendJsonl } = await import("../lib/core/store.js");

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "legacy-"));
const OLD = "hypotheses.jsonl";

test("旧文件名会被迁移成新名字，内容一字不差", () => {
  const root = dir();
  fs.writeFileSync(path.join(root, OLD), '{"a":1}\n{"a":2}\n', "utf8");
  const moved = migrateLegacyFiles(root);
  assert.deepEqual(moved, [`${OLD} -> ${LAYOUT.evidenceLedger}`]);
  assert.equal(fs.existsSync(path.join(root, OLD)), false, "旧文件应已改名");
  assert.equal(readJsonl(path.join(root, LAYOUT.evidenceLedger)).rows.length, 2);
});

test("重复调用幂等：迁移过一次之后返回空数组", () => {
  const root = dir();
  fs.writeFileSync(path.join(root, OLD), '{"a":1}\n', "utf8");
  migrateLegacyFiles(root);
  assert.deepEqual(migrateLegacyFiles(root), []);
});

test("两份并存时合并去重：旧文件独有的行被追加，重复行不重复，旧文件删除", () => {
  const root = dir();
  fs.writeFileSync(path.join(root, OLD), '{"a":1}\n{"a":2}\n', "utf8");
  fs.writeFileSync(path.join(root, LAYOUT.evidenceLedger), '{"a":1}\n{"a":3}\n', "utf8");
  const moved = migrateLegacyFiles(root);
  assert.equal(moved.length, 1);
  assert.match(moved[0], /合并 1 行/);
  const rows = readJsonl(path.join(root, LAYOUT.evidenceLedger)).rows;
  assert.equal(rows.length, 3, "1 与 3 是新的，2 从旧文件补进来，1 不重复");
  assert.equal(fs.existsSync(path.join(root, OLD)), false, "合并完旧文件删除，否则下次还会分裂");
});

test("写入走新名字：appendJsonl(LAYOUT.evidenceLedger) 之后旧文件名不再出现", () => {
  const root = dir();
  appendJsonl(path.join(root, LAYOUT.evidenceLedger), { tool: "ops_bash", outcome: "ok" });
  assert.equal(fs.existsSync(path.join(root, OLD)), false);
  assert.equal(readJsonl(path.join(root, LAYOUT.evidenceLedger)).rows.length, 1);
});

test("传空/非字符串不抛异常（启动路径上不能因为参数怪就炸）", () => {
  assert.deepEqual(migrateLegacyFiles(""), []);
  assert.deepEqual(migrateLegacyFiles(undefined), []);
  assert.deepEqual(migrateLegacyFiles({}), []);
});
