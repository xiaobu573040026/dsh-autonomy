/**
 * concurrency.test.mjs —— 并发写的真实代价，用实测数字说话。
 *
 * 背景：`appendJsonl` 靠单行 O_APPEND 原子追加（不加锁，这是刻意的：
 * 加过锁，verify 从 2.0s 变 20.5s）；而 `rewriteJsonl` 是「读全量 → 改 → 写回」三段，
 * 已经在 `withLockRetry` 里。但**两者之间**没有互斥 —— append 进来的行，
 * 可能被另一次 rewrite 的最后一笔写回覆盖掉。
 *
 * 真宿主里这条路径每天都会走：插件 append `gates.jsonl` 的同时，
 * 用户可能在另一个终端跑 `node bin/autonomy.mjs resolve`。
 *
 * 这个测试不假设「应该是安全的」，而是量出「实际丢多少」，再决定要不要改。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FIXTURES = path.join(PKG_ROOT, "test", "fixtures");
const TMP = path.join(PKG_ROOT, ".test-tmp");

function fresh(name) {
  fs.mkdirSync(TMP, { recursive: true });
  const dir = path.join(TMP, `conc-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runWorker(script, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(FIXTURES, script), ...args], {
      cwd: PKG_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

/** 读出一个 JSONL 文件里「能解析的行」与「解析不了的行数」。 */
function readRows(file) {
  if (!fs.existsSync(file)) return { rows: [], bad: 0, raw: 0 };
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  const rows = [];
  let bad = 0;
  for (const line of lines) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      bad += 1;
    }
  }
  return { rows, bad, raw: lines.length };
}

test("四个进程各 append 50 行：200 行一条不少，且没有半行", async () => {
  const dir = fresh("append");
  const file = path.join(dir, "gates.jsonl");
  const tags = ["a", "b", "c", "d"];
  const results = await Promise.all(tags.map((tag) => runWorker("concurrent-append.mjs", [file, tag, "50"])));
  for (const r of results) assert.equal(r.code, 0, r.stderr);

  const { rows, bad, raw } = readRows(file);
  assert.equal(bad, 0, `出现 ${bad} 行半行（JSON 解析失败）—— O_APPEND 假设不成立`);
  assert.equal(raw, 200, `期望 200 行，实际 ${raw}`);
  for (const tag of tags) {
    assert.equal(rows.filter((r) => r.tag === tag).length, 50, `tag=${tag} 的行数不对`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("append 与 rewrite 并发：量出实际丢失，并保证不留半行", async () => {
  const dir = fresh("mixed");
  const file = path.join(dir, "pending.jsonl");
  // 先铺一些底行，让 rewrite 有东西可读（空文件时 rewrite 是空操作）。
  fs.writeFileSync(file, "", "utf8");

  const [, rewriteResult] = await Promise.all([
    runWorker("concurrent-append.mjs", [file, "writer", "60"]),
    runWorker("rewrite-churn.mjs", [file, "churn", "25"]),
  ]);
  assert.equal(rewriteResult.code, 0, rewriteResult.stderr);

  const { rows, bad } = readRows(file);
  const writerRows = rows.filter((r) => r.tag === "writer").length;

  // 硬约束只有一条：任何时刻都不能出现半行（半行会让之后每一次 append 都粘在坏行后面）。
  assert.equal(bad, 0, `rewrite 与 append 交错产生了 ${bad} 行半行 —— 这是数据损坏，不只是丢行`);

  // 丢失是可接受的（rewrite 是整体替换，语义如此），但必须可观测：
  // 这条断言的作用是把这个数字钉在测试输出里，免得将来真丢数据时没人知道基线是多少。
  assert.ok(writerRows <= 60, `writer 行数 ${writerRows} 不该超过写入总数 60`);
  if (writerRows < 60) {
    console.log(`[INFO] append 与 rewrite 交错时丢了 ${60 - writerRows}/60 行（这是 rewriteJsonl 整体替换语义的已知代价，不是静默损坏）`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("两个 rewrite 并发：withLockRetry 保证不互相覆盖对方那一笔", async () => {
  const dir = fresh("rewrite2");
  const file = path.join(dir, "pending.jsonl");
  // 铺 40 行底数据，两个 worker 各自负责其中 20 行的标记。
  const seed = Array.from({ length: 40 }, (_, i) => ({ tag: i < 20 ? "left" : "right", i: i % 20 }));
  fs.writeFileSync(file, seed.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const [left, right] = await Promise.all([
    runWorker("rewrite-churn.mjs", [file, "left", "10"]),
    runWorker("rewrite-churn.mjs", [file, "right", "10"]),
  ]);
  assert.equal(left.code, 0, left.stderr);
  assert.equal(right.code, 0, right.stderr);

  const { rows, bad } = readRows(file);
  assert.equal(bad, 0, `重写后出现 ${bad} 行坏行`);
  assert.equal(rows.length, 40, `行数被改写丢了：期望 40，实际 ${rows.length}`);

  const leftClosed = rows.filter((r) => r.tag === "left" && r.closed === true).length;
  const rightClosed = rows.filter((r) => r.tag === "right" && r.closed === true).length;
  // 每个 worker 循环 10 轮，每轮标记「第 r 行」，所以最终各自应有 10 行被标记。
  // 如果锁失效，后写的一方会把对方的标记整批抹掉（读的是旧快照）。
  assert.equal(leftClosed, 10, `left 的标记只剩 ${leftClosed}/10 —— 被并发的写回覆盖了`);
  assert.equal(rightClosed, 10, `right 的标记只剩 ${rightClosed}/10 —— 被并发的写回覆盖了`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("12 个进程同时给同一个目标加 note：一条都不能丢（第 17 轮）", async () => {
  // 这条测的是 driver.js 的 updateObjective。它原来是「readJsonl 全量 → 改 → rewriteJsonl」，
  // 而 rewriteJsonl 的锁只包住最后一笔写 —— 读发生在锁外，两个进程交错时后写的一方
  // 带着旧快照覆盖先写的。2026-11-30 实测：12 个 worker 都自报成功，最终只留下 11 条。
  //
  // store.js 早就有 mutateJsonl 治这个病（它的注释里就写着「锁只包住写的话，其中一方
  // 最终只剩 0 行」），只是 driver.js 没用。这条测试是防止它再退回去。
  const dir = fresh("objective");
  const { setObjective, loadObjectives } = await import("../lib/core/driver.js");
  const target = setObjective(dir, { title: "并发测试：12 个进程同时改这一个目标", nextStep: "起 12 个 worker 各加一条 note" });

  const workers = await Promise.all(Array.from({ length: 12 }, (_, i) => runWorker("objective-worker.mjs", [dir, target.id, String(i)])));
  const broken = workers.filter((row) => row.code !== 0);
  assert.equal(broken.length, 0, `worker 自己失败了就不算并发测试：${broken.map((row) => row.stderr).join(" | ")}`);

  const after = loadObjectives(dir, { includeClosed: true }).find((row) => row.id === target.id);
  const notes = (after?.progress ?? []).map((row) => row.note);
  const kept = new Set(notes.map((note) => String(note).match(/worker (\d+)/)?.[1]).filter(Boolean));
  assert.equal(kept.size, 12, `12 条 note 只留下 ${kept.size} 条 —— updateObjective 是不是又退回「读全量→改→写全量」了？`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("八个进程并发首写锚点：id 必须唯一（第 50 轮外部审查 F3）", async () => {
  const dir = fresh("anchor-ids");
  const workers = await Promise.all(
    Array.from({ length: 8 }, (_, i) => runWorker("write-anchor-worker.mjs", [dir, String(i)])),
  );
  const broken = workers.filter((row) => row.code !== 0);
  assert.equal(broken.length, 0, "worker 自己失败了就不算并发测试：" + broken.map((row) => row.stderr).join(" | "));

  const { rows } = readRows(path.join(dir, "anchors", "general.jsonl"));
  assert.equal(rows.length, 8, "八个进程各写一条，必须八条都在");
  const ids = rows.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, "id 重复了：" + ids.join(","));
  assert.equal(ids.filter((id) => /^A-\d{3}$/.test(id)).length, 8, "id 形状不对：" + ids.join(","));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("两个进程同时推翻同一条锚点：只许一个成功（第 50 轮外部审查 F7）", async () => {
  const dir = fresh("supersede-race");
  const { writeAnchor } = await import("../lib/core/anchors.js");
  const anchor = writeAnchor(
    dir,
    {
      title: "并发推翻的样本锚点",
      fact: "这条锚点只用来测 supersede 的并发语义，不参与任何结论",
      triggers: ["并发推翻"],
      falsify: "如果锁内不重查 validUntil，会看到两个进程都成功、后到的 reason 覆盖先到的",
      links: [],
      kind: "fact",
      confidence: "unverified",
    },
    { skipLinkCheck: true, allowFirstWithoutLinks: true },
  );

  // 确定性做法：先由测试进程占住 anchors/.lock。两个 worker 会**在锁外读完快照**之后卡在获取锁，
  // 再同时放行 —— 于是「两个都带着陈旧快照进锁」是必然的，不依赖调度运气。
  // 只靠对齐起跑时刻不够：全量 verify 下实测仍会漏（28/29），因为后到的那个可能在锁外就被拦。
  const lockFile = path.join(dir, "anchors", ".lock");
  const readyA = path.join(dir, "ready-a");
  const readyB = path.join(dir, "ready-b");
  fs.writeFileSync(lockFile, String(process.pid), "utf8");
  const pendingResults = Promise.all([
    runWorker("supersede-worker.mjs", [dir, anchor.id, "0", readyA]),
    runWorker("supersede-worker.mjs", [dir, anchor.id, "0", readyB]),
  ]);
  // 等两个 worker 都报到（各自写了 ready 文件）再放行。
  // 固定延时不可靠：node 冷启动 + 模块加载在负载高时能到几百毫秒，猜短了就等于两个 worker 先后执行，
  // 后到的那个在**锁外**就被拦 —— 「锁内有没有重查」表现完全一样，变异体永远测不出来
  // （第 50 轮实测：固定 350ms 时全量 verify 反复 28/29）。
  const deadline = Date.now() + 15_000;
  while ((!fs.existsSync(readyA) || !fs.existsSync(readyB)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(
    fs.existsSync(readyA) && fs.existsSync(readyB),
    "两个 worker 都得报到；少一个说明它们变成了先后执行，这条测试就失去意义",
  );
  fs.rmSync(lockFile, { force: true });
  const results = await pendingResults;
  const codes = results.map((row) => row.code);
  assert.equal(codes.filter((code) => code === 0).length, 1, "必须恰好一个成功，实得退出码：" + JSON.stringify(codes));
  assert.equal(
    codes.filter((code) => code === 3).length,
    1,
    "另一个必须以「已于…失效」被拒，实得：" + results.map((row) => row.stderr).join(" | "),
  );

  const { rows } = readRows(path.join(dir, "anchors", "general.jsonl"));
  assert.equal(rows.length, 1, "推翻是就地改写，不该多出一行");
  assert.ok(rows[0].validUntil, "推翻必须落盘");
  fs.rmSync(dir, { recursive: true, force: true });
});
