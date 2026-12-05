// 落盘耐久性守卫：rename 只切换目录项，不保证数据页落盘。
// 缺 fsync 时，断电可能留下「名字是新的、内容是空/半截」——比旧内容更糟。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

const store = await import("../lib/core/store.js");

function freshDir(name) {
  const dir = path.join(TMP_ROOT, `durability-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("writeAtomic 每次写都做一次 fsync（不是只写不 sync）", () => {
  const dir = freshDir("fsync");
  const file = path.join(dir, "a.json");
  const before = store.writeAtomicStats?.() ?? { fsyncCalls: 0, calls: 0 };
  assert.ok(store.writeAtomicStats, "store.js 必须导出 writeAtomicStats —— 不然「有没有 fsync」不可观测");

  for (let i = 0; i < 5; i += 1) {
    store.writeAtomic(file, JSON.stringify({ i }));
  }
  const after = store.writeAtomicStats();
  assert.equal(after.fsyncCalls - before.fsyncCalls, 5, "5 次原子写必须留下 5 次 fsync");
  assert.equal(after.calls - before.calls, 5, "5 次原子写必须留下 5 次调用计数");
});

test("writeAtomic 落盘内容与入参逐字节一致（含多字节 UTF-8）", () => {
  const dir = freshDir("utf8");
  const file = path.join(dir, "b.json");
  const text = JSON.stringify({ 中文: "锚点", emoji: "🧠", n: 42 });
  store.writeAtomic(file, text);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(fs.statSync(file).size, Buffer.byteLength(text, "utf8"));
});

test("writeAtomic 不再留下临时文件（改名成功即清理）", () => {
  const dir = freshDir("tmpclean");
  const file = path.join(dir, "c.jsonl");
  store.writeAtomic(file, "line\n");
  const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], `残留临时文件：${leftovers.join(",")}`);
});

test("原子写不产生 ENOENT 空窗（目标文件全程存在或不存在，不会中途消失）", () => {
  const dir = freshDir("nowindow");
  const file = path.join(dir, "d.jsonl");
  store.writeAtomic(file, "first\n");
  assert.ok(fs.existsSync(file));

  // 连续覆写期间持续探测：文件一旦存在过，就不能在覆写过程中变成不存在。
  let vanished = 0;
  for (let i = 0; i < 30; i += 1) {
    store.writeAtomic(file, `v${i}\n`);
    if (!fs.existsSync(file)) vanished += 1;
  }
  assert.equal(vanished, 0, `覆写过程中目标文件消失了 ${vanished} 次（空窗回来了）`);
});

test("fsync 不拖垮写入：100 次小文件原子写仍在 3 秒内", () => {
  const dir = freshDir("perf");
  const file = path.join(dir, "e.json");
  const t0 = Date.now();
  for (let i = 0; i < 100; i += 1) store.writeAtomic(file, JSON.stringify({ i, pad: "x".repeat(200) }));
  const cost = Date.now() - t0;
  assert.ok(cost < 3000, `100 次原子写耗时 ${cost}ms，超过 3 秒 —— fsync 策略需要重新评估`);
});

test("writeAtomicStats 反映真实计数，不是装饰品", () => {
  const stats = store.writeAtomicStats();
  assert.equal(typeof stats.calls, "number");
  assert.equal(typeof stats.fsyncCalls, "number");
  assert.equal(typeof stats.sizeMismatches, "number");
  assert.ok(stats.calls >= stats.fsyncCalls, "fsync 次数不可能多于写次数");
  assert.equal(stats.sizeMismatches, 0, `出现了 ${stats.sizeMismatches} 次落盘字节不一致`);
});

// ---- 第 46 轮：把「自报计数」换成「真实调用证据」 ----
// 背景：变异测试实测发现，删掉 `fs.fsyncSync(fd);` 之后这条守卫依然绿 —— 因为它数的是
// store.js 自己写在 fsync 之后那一行的 `writeStats.fsyncCalls += 1`。计数是自报的，
// 删掉真调用、计数照增。所以这里直接替换 fs.fsyncSync 计数。
test("fsync 是真的被调用过（spy 证据，不信自报计数）", () => {
  const dir = freshDir("fsync-spy");
  const file = path.join(dir, "c.json");
  const real = fs.fsyncSync;
  let realCalls = 0;
  fs.fsyncSync = (fd) => {
    realCalls += 1;
    return real(fd);
  };
  try {
    store.writeAtomic(file, JSON.stringify({ spy: true }));
  } finally {
    fs.fsyncSync = real;
  }
  assert.equal(realCalls, 1, "writeAtomic 必须真的调用 fs.fsyncSync —— 自报计数不能当证据");
});

test("落盘字节数与入参不符时必须报错（写一半不能当成功）", () => {
  const dir = freshDir("short-write");
  const file = path.join(dir, "d.json");
  const real = fs.writeSync;
  fs.writeSync = (fd, data, ...rest) => {
    // store.js 用的是 fs.writeSync(fd, payload, null, "utf8")；截一半模拟「磁盘写不满」。
    if (typeof data === "string") {
      const cut = Math.max(0, Math.floor(data.length / 2));
      return real(fd, data.slice(0, cut), ...rest);
    }
    return real(fd, data, ...rest);
  };
  try {
    assert.throws(
      () => store.writeAtomic(file, JSON.stringify({ long: "x".repeat(200) })),
      /原子写校验失败/,
      "落盘字节少于期望时必须抛，否则「写一半」会被当成功",
    );
  } finally {
    fs.writeSync = real;
  }
});

test("并发写同一个文件：两个写者都不许被误报成「写坏了」（第 50 轮 writeAtomic 校验位置）", async () => {
  const { spawn } = await import("node:child_process");
  const dir = path.join(import.meta.dirname, "..", ".test-tmp", `atomic-race-${process.pid}-${Date.now().toString(36)}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "shared.json");
  const worker = path.join(import.meta.dirname, "fixtures", "write-atomic-worker.mjs");
  const runAsync = (size) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [worker, target, String(size), "25"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (status) => resolve({ status, stderr }));
    });
  const [small, big] = await Promise.all([runAsync(120), runAsync(900)]);
  assert.equal(small.status, 0, `小写者被误报：${small.stderr}`);
  assert.equal(big.status, 0, `大写者被误报：${big.stderr}`);
  assert.ok(!/原子写校验失败/.test(small.stderr + big.stderr), "并发写不许报字节校验失败");
  fs.rmSync(dir, { recursive: true, force: true });
});
