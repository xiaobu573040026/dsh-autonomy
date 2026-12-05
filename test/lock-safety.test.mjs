/**
 * 锁的三条安全性质（第 50 轮外部审查 F5 的固化）。
 *
 * 旧实现有两个真缺陷：
 * 1. 判定僵死锁后 `rm` 再 `open("wx")` —— A 正持锁超过 30 秒时，B 会把锁删掉并进去，
 *    于是两个进程同时在锁内。现在要求「持有者 pid 确实不在了」才允许抢。
 * 2. `finally` 无条件 `rm` —— 锁被抢走重建后，A 退出时删的是 B 的锁。现在只删内容等于
 *    自己 nonce 的那把。
 *
 * 这些性质没法靠「跑一遍正常流程」测出来，只能直接构造锁文件现场。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { withLockPath } from "../lib/core/store.js";

const BASE = path.join(import.meta.dirname, "..", ".test-tmp", "lock-safety");

function fresh(name) {
  const dir = path.join(BASE, `${name}-${process.pid}-${Date.now().toString(36)}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeLock(lock, text, ageMs) {
  fs.writeFileSync(lock, text, "utf8");
  const past = new Date(Date.now() - ageMs);
  fs.utimesSync(lock, past, past);
}

const DEAD_PID = 999_999;

test("持锁期间锁文件写着持有者标识（pid 开头）", () => {
  const dir = fresh("holder");
  const lock = path.join(dir, ".lock");
  const seen = withLockPath(lock, () => fs.readFileSync(lock, "utf8"));
  assert.equal(seen.ran, true);
  assert.ok(
    seen.value.startsWith(`${process.pid}-`),
    `锁内容应以本进程 pid 开头，实际是 ${JSON.stringify(seen.value)}`,
  );
  assert.equal(fs.existsSync(lock), false, "退出后自己的锁要删掉");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("持有者还活着时，30 秒前的锁也不许抢", () => {
  const dir = fresh("alive");
  const lock = path.join(dir, ".lock");
  writeLock(lock, `${process.pid}-alive-holder`, 60_000);
  let ran = false;
  const result = withLockPath(lock, () => {
    ran = true;
  });
  assert.equal(ran, false, "持有者进程还活着，不能把自己的锁当僵死锁抢走");
  assert.deepEqual({ ran: result.ran, reason: result.reason }, { ran: false, reason: "locked" });
  assert.equal(fs.existsSync(lock), true, "别人的锁不许动");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("持有者进程已不存在时，僵死锁被抢占且退出后清掉", () => {
  const dir = fresh("stale");
  const lock = path.join(dir, ".lock");
  writeLock(lock, `${DEAD_PID}-dead-holder`, 60_000);
  let inner = null;
  const result = withLockPath(lock, () => {
    inner = fs.readFileSync(lock, "utf8");
    return "done";
  });
  assert.equal(result.ran, true, "pid 不在的锁是僵死锁，必须能抢");
  assert.equal(result.value, "done");
  assert.ok(inner?.startsWith(`${process.pid}-`), "抢到之后锁文件应写着新持有者");
  assert.equal(fs.existsSync(lock), false, "抢锁的进程退出后应清掉自己的锁");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("退出时只删自己的锁：被换过主人的锁不许删", () => {
  const dir = fresh("takeover");
  const lock = path.join(dir, ".lock");
  writeLock(lock, `${DEAD_PID}-dead-holder`, 60_000);
  const result = withLockPath(lock, () => {
    // 模拟「我的锁在我执行期间被判定僵死并换给了别人」
    fs.writeFileSync(lock, `${DEAD_PID}-someone-else`, "utf8");
    return "done";
  });
  assert.equal(result.ran, true);
  assert.equal(fs.existsSync(lock), true, "锁已经是别人的了，我的 finally 不许删它");
  assert.equal(fs.readFileSync(lock, "utf8"), `${DEAD_PID}-someone-else`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("锁文件内容读不出来时按「有人持有」处理（宁可多等）", () => {
  const dir = fresh("unreadable");
  const lock = path.join(dir, ".lock");
  writeLock(lock, "", 60_000);
  const result = withLockPath(lock, () => "never");
  assert.equal(result.ran, false, "读不出持有者就不能抢 —— 抢错比多等一轮更糟");
  assert.equal(result.reason, "locked");
  assert.equal(fs.existsSync(lock), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
