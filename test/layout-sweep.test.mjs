/**
 * 启动时清扫陈旧 .tmp（第 50 轮收口八，review-impl F6）。
 *
 * 为什么需要这条：`sweepStaleTemps` 写好了、有单测，但生产路径零调用 ——
 * 上次写盘被中断留下的 `<file>.<pid>.<ts>.tmp` 会一直躺在 .state 里。
 * 这是「清理逻辑只在测试里活着」的典型：测试绿，行为不存在。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LAYOUT, at, sweepLayoutTemps } from "../lib/core/store.js";

function freshRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sweep-"));
}

test("陈旧的 .tmp 会被清掉，并如实报出清了几条", () => {
  const root = freshRoot();
  const gates = at(root, LAYOUT.gates);
  fs.writeFileSync(gates, "");
  const stale = `${gates}.12345.abc.tmp`;
  fs.writeFileSync(stale, "{}");
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(stale, old, old);

  const removed = sweepLayoutTemps(root);
  assert.equal(removed, 1, "必须报出清了几条（静默清理等于不知道有没有清）");
  assert.equal(fs.existsSync(stale), false);
});

test("新鲜的 .tmp 是别人正在写的，不许动", () => {
  const root = freshRoot();
  const gates = at(root, LAYOUT.gates);
  fs.writeFileSync(gates, "");
  const live = `${gates}.999.xyz.tmp`;
  fs.writeFileSync(live, "{}");

  const removed = sweepLayoutTemps(root);
  assert.equal(removed, 0);
  assert.equal(fs.existsSync(live), true, "刚建的 tmp 可能正在被另一个进程写，清掉就是删别人的数据");
});

test("只清 LAYOUT 登记过的账本前缀，别人的 .tmp 不碰", () => {
  const root = freshRoot();
  const gates = at(root, LAYOUT.gates);
  fs.writeFileSync(gates, "");
  const unrelated = path.join(root, "someone-else.json.111.zzz.tmp");
  fs.writeFileSync(unrelated, "{}");
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(unrelated, old, old);

  sweepLayoutTemps(root);
  assert.equal(fs.existsSync(unrelated), true, "不在 LAYOUT 里的文件不属于这次清扫");
});

test("目录不存在时清扫不抛错（启动路径不许被清理拖垮）", () => {
  const root = path.join(os.tmpdir(), "dsh-sweep-missing-" + Date.now());
  assert.doesNotThrow(() => sweepLayoutTemps(root));
});
