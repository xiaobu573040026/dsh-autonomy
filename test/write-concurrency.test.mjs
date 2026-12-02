// 第 40 轮：写侧并发与丢数据边界的守卫。
// 取证来源 work/tmp/audit-40.mjs / work/tmp/audit-40-after.log：
//   (a) 8×100 并发 append 零坏行（半行种子只保留预置的那一条坏行）；
//   (b) 旧 writeAtomic 先 rmSync 目标再 rename，空窗里 3 行账本被读成 0 行；
//   (c) markRecallUsed 双进程 expectedUsed=2 / actualUsed=1；
//   (d) 无 exit hook 时 process.exit(0) 丢掉 3 次工具观测统计。
// 修法：写侧不制造空窗、读侧认「刚才还在」、读-改-写整段进 mutateJsonl 锁、
//       catalog 注册 process.once("exit") 强制 flush、迁移进锁。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  LAYOUT,
  appendJsonl,
  clearReadCache,
  migrateLegacyFiles,
  readJsonl,
  writeAtomic,
} from "../lib/core/store.js";
import { markCovered } from "../lib/core/economics.js";
import { markRecallUsed } from "../lib/core/recalllog.js";
import { flushCatalog, observeToolCall } from "../lib/core/catalog.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// worker 用环境变量传参，避免新增脚本被 verify-coverage 当成「写了不跑」的场景。
// String.raw 保持 worker 源码里的 \n 转义；worker 里一律不用模板字符串（避免 ${} 被插值）。
const WORKER = String.raw`
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const root = process.env.WC_ROOT;
const core = (name) => import(pathToFileURL(path.join(root, "lib", "core", name)).href);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const barrier = process.env.WC_BARRIER;
const waitBarrier = () => {
  for (let i = 0; i < 2000; i += 1) {
    if (fs.existsSync(barrier)) return;
    sleepSync(2);
  }
  throw new Error("barrier timeout");
};
if (process.env.WC_SLOW === "1") {
  const real = fs.readFileSync;
  let done = false;
  fs.readFileSync = function (p, ...rest) {
    const r = real.call(this, p, ...rest);
    if (!done && String(p).includes("evidence-ledger.jsonl")) { done = true; sleepSync(120); }
    return r;
  };
}
const mode = process.env.WC_MODE;
if (mode === "append") {
  const { appendJsonl } = await core("store.js");
  await waitBarrier();
  const file = process.env.WC_FILE;
  const n = Number(process.env.WC_COUNT);
  for (let i = 0; i < n; i += 1) {
    appendJsonl(file, { wid: process.env.WC_WID, i, pad: "z".repeat(256) });
  }
} else if (mode === "covered") {
  const { markCovered } = await core("economics.js");
  await waitBarrier();
  const r = markCovered(process.env.WC_DIR, {
    callId: process.env.WC_ID, pins: [], anchorId: process.env.WC_TAG,
  });
  process.stdout.write(JSON.stringify(r));
} else if (mode === "recall") {
  const { markRecallUsed } = await core("recalllog.js");
  await waitBarrier();
  const r = markRecallUsed(process.env.WC_DIR, [process.env.WC_ID], process.env.WC_TAG);
  process.stdout.write(JSON.stringify(r));
} else if (mode === "exit") {
  const { observeToolCall } = await core("catalog.js");
  const dir = process.env.WC_DIR;
  for (let i = 0; i < 3; i += 1) observeToolCall(dir, { name: "exit_probe_tool", arguments: {} });
  process.exit(0);
} else {
  throw new Error("unknown WC_MODE " + mode);
}
`;

function tmpState(t, tag) {
  const dir = path.join(ROOT, ".test-tmp", `write-concurrency-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawnWorker(env) {
  return spawn(process.execPath, ["--input-type=module", "-e", WORKER], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
}

function waitKids(kids) {
  return new Promise((resolve, reject) => {
    let left = kids.length;
    for (const k of kids) {
      k.on("error", reject);
      k.on("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exit=${code}`));
        left -= 1;
        if (left === 0) resolve();
      });
    }
  });
}

function go(barrier) {
  fs.writeFileSync(barrier, "go");
}

function countLines(file) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  let good = 0;
  let bad = 0;
  for (const line of lines) {
    try { JSON.parse(line); good += 1; } catch { bad += 1; }
  }
  return { total: lines.length, good, bad };
}

function fnBody(src, signature, span = Infinity) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `找不到函数 ${signature}`);
  // 精确切到顶格函数尾，别用固定字符跨度把后面的注释/别的函数也算进来。
  const endAt = src.indexOf("\n}\n", start);
  const end = endAt < 0 ? src.length : endAt + 3;
  // 守卫要判的是「代码里还有没有旧写法」，注释里引用旧代码不算数：
  // 第 38 轮被注释里的 `traps: "traps.jsonl"` 骗过，第 40 轮又被注释里的
  // `fs.rmSync(file)` 骗过。这里统一剥掉整行注释再返回，所有调用点一起受益。
  return stripLineComments(src.slice(start, Math.min(end, start + span)));
}

function stripLineComments(src) {
  // 只剥「行首可选空白 + //」的注释行；不动字符串里的 //。
  // 第 38 轮 v0.3.50 复核就吃过「注释里的 traps: 被当成代码」的亏。
  return src.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
}

test("并发 append 不撕裂半行、不丢行；半行种子只保留预置那一条坏行", async (t) => {
  const dir = tmpState(t, "append");
  const N = 4;
  const PER = 25;
  const run = async (label, seed) => {
    const file = path.join(dir, `${label}.jsonl`);
    fs.writeFileSync(file, seed);
    const barrier = path.join(dir, `${label}-go`);
    const kids = [];
    for (let w = 0; w < N; w += 1) {
      kids.push(spawnWorker({
        WC_MODE: "append", WC_ROOT: ROOT, WC_BARRIER: barrier,
        WC_FILE: file, WC_WID: `w${w}`, WC_COUNT: String(PER),
      }));
    }
    go(barrier);
    await waitKids(kids);
    return countLines(file);
  };
  const clean = await run("clean", "");
  assert.equal(clean.good, N * PER, "并发 append 把行写丢了");
  assert.equal(clean.bad, 0, "并发 append 撕出了半行");
  const half = await run("half", '{"wid":"seed","i":-1,"pad":"');
  assert.equal(half.good, N * PER, "半行种子后面的记录没写全");
  assert.equal(half.bad, 1, "补换行逻辑把预置半行吞了，或者又撕出新坏行");
});

test("从未存在的账本可以是空；曾经存在的账本被删后必须抛错，不许假装空", (t) => {
  const dir = tmpState(t, "enoent");
  clearReadCache();
  const fresh = path.join(dir, "never.jsonl");
  assert.deepEqual(readJsonl(fresh), { rows: [], skipped: 0, badLines: [] },
    "新状态目录里的空账本不该被当成错误");

  const existed = path.join(dir, "existed.jsonl");
  fs.writeFileSync(existed, '{"i":1}\n');
  assert.equal(readJsonl(existed).rows.length, 1, "预热失败");
  fs.rmSync(existed); // 模拟原子写窗口 / 外部删除
  assert.throws(
    () => readJsonl(existed),
    /账本读取时消失，拒绝当作空账本/,
    "A-172：读失败 ≠ 不存在，旧实现会在这里静默返回 0 行",
  );
});

test("writeAtomic 覆盖已存在文件时不删目标、不制造 ENOENT 空窗", (t) => {
  const dir = tmpState(t, "write");
  const file = path.join(dir, "gates.jsonl");
  fs.writeFileSync(file, '{"i":1}\n');
  clearReadCache();
  assert.equal(readJsonl(file).rows.length, 1);

  const realRm = fs.rmSync;
  const removed = [];
  fs.rmSync = function (p, ...rest) {
    removed.push(String(p));
    return realRm.call(this, p, ...rest);
  };
  try {
    writeAtomic(file, '{"i":2}\n');
  } finally {
    fs.rmSync = realRm;
  }
  assert.ok(!removed.includes(file), `writeAtomic 又删了目标文件：${removed.join(", ")}`);
  assert.equal(readJsonl(file).rows[0].i, 2, "写完立刻读到的不是新值");
});

test("markCovered 两个进程并发认领不同 callId，不许后写覆盖先写", async (t) => {
  const dir = tmpState(t, "covered");
  const file = path.join(dir, LAYOUT.evidenceLedger);
  fs.writeFileSync(file, [1, 2]
    .map((i) => JSON.stringify({ callId: `c${i}`, pins: [], coveredBy: null }))
    .join("\n") + "\n");
  const barrier = path.join(dir, "go");
  const kids = [1, 2].map((i) => spawnWorker({
    WC_MODE: "covered", WC_ROOT: ROOT, WC_BARRIER: barrier, WC_DIR: dir,
    WC_ID: `c${i}`, WC_TAG: `A-${i}`, WC_SLOW: "1",
  }));
  go(barrier);
  await waitKids(kids);
  const rows = readJsonl(file).rows.filter((r) => r.coveredBy);
  assert.equal(rows.length, 2, "两个进程各带旧快照，后写把先写的覆盖标记抹掉了");
  assert.deepEqual(rows.map((r) => r.coveredVia).sort(), ["callId", "callId"]);
});

test("markRecallUsed 两个进程并发回填不同命中，最终两条都要在", async (t) => {
  const dir = tmpState(t, "recall");
  const file = path.join(dir, LAYOUT.recallHits);
  fs.writeFileSync(file, [1, 2]
    .map((i) => JSON.stringify({ ts: `2026-12-01T00:00:0${i}.000Z`, ids: [`A-${i}`], query: `q${i}` }))
    .join("\n") + "\n");
  const barrier = path.join(dir, "go");
  const kids = [1, 2].map((i) => spawnWorker({
    WC_MODE: "recall", WC_ROOT: ROOT, WC_BARRIER: barrier, WC_DIR: dir,
    WC_ID: `A-${i}`, WC_TAG: `tag${i}`,
  }));
  go(barrier);
  await waitKids(kids);
  const used = readJsonl(file).rows.filter((r) => r.usedAt);
  assert.equal(used.length, 2, "audit-40 c2 的丢更新又回来了（expectedUsed=2 / actualUsed=1）");
  // 顺带钉住「不抹掉坏行」：写回时 badLines 必须原样留着。
  fs.appendFileSync(file, "THIS-IS-NOT-JSON\n");
  const beforeBad = readJsonl(file).badLines.length;
  markRecallUsed(dir, ["A-3"]);
  assert.equal(readJsonl(file).badLines.length, beforeBad, "回填把解析失败的行抹掉了");
});

test("process.exit(0) 不丢 catalog 节流里未落盘的统计", async (t) => {
  const dir = tmpState(t, "exit");
  // 同进程对照组：显式 flush 与退出钩子必须给出同一个数字。
  const local = path.join(dir, "local");
  fs.mkdirSync(local, { recursive: true });
  for (let i = 0; i < 3; i += 1) observeToolCall(local, { name: "local_probe_tool", arguments: {} });
  flushCatalog(local, { force: true });
  const localCalls = JSON.parse(fs.readFileSync(path.join(local, "tools.json"), "utf8"))
    .entries?.local_probe_tool?.calls ?? 0;
  assert.equal(localCalls, 3, "同进程显式 flush 对照组不对");

  const childDir = path.join(dir, "child");
  fs.mkdirSync(childDir, { recursive: true });
  await waitKids([spawnWorker({ WC_MODE: "exit", WC_ROOT: ROOT, WC_DIR: childDir })]);
  const disk = path.join(childDir, "tools.json");
  assert.ok(fs.existsSync(disk), "退出钩子没有落盘");
  const calls = JSON.parse(fs.readFileSync(disk, "utf8")).entries?.exit_probe_tool?.calls ?? 0;
  assert.equal(calls, 3, "3 次观测被 process.exit 丢掉了（旧实现 noFlush_onDisk=0）");
});

test("migrateLegacyFiles 进锁后不残留 .lock，两份并存仍合并去重", (t) => {
  const dir = tmpState(t, "migrate");
  const next = path.join(dir, "evidence-ledger.jsonl");
  const prev = path.join(dir, "hypotheses.jsonl");
  fs.writeFileSync(next, '{"i":1}\n');
  fs.writeFileSync(prev, '{"i":1}\n{"i":2}\n');
  clearReadCache();
  const moved = migrateLegacyFiles(dir);
  assert.equal(moved.length, 1, "迁移没发生");
  assert.equal(fs.existsSync(prev), false, "旧文件没删");
  assert.equal(fs.existsSync(path.join(dir, ".lock")), false, "锁文件没被清掉");
  const rows = readJsonl(next).rows;
  assert.equal(rows.length, 2, "合并去重结果不对");
  assert.deepEqual(migrateLegacyFiles(dir), [], "重复调用不幂等");
});

test("源码不许退化：写侧去空窗、读侧认存在、读改写进锁、退出钩子、迁移进锁", () => {
  const core = path.join(ROOT, "lib", "core");
  const read = (name) => fs.readFileSync(path.join(core, name), "utf8");
  const store = read("store.js");
  const catalog = read("catalog.js");
  const economics = read("economics.js");
  const recalllog = read("recalllog.js");

  // ① writeAtomic 不许再「rename 失败 → rmSync(file) → 再 rename」。
  const writeBody = fnBody(store, "export function writeAtomic");
  assert.ok(writeBody.includes("WRITE_RENAME_RETRIES"), "写侧重试被拆了");
  assert.ok(!/fs\.rmSync\(file/.test(writeBody), "writeAtomic 又在删目标，ENOENT 空窗会回来");

  // ② readJsonl 必须记住「刚才还在」，并把窗口里的 ENOENT 抛出去。
  const readBody = fnBody(store, "export function readJsonl");
  assert.ok(readBody.includes("wasPresent"), "读侧不再区分『从来没有』与『读的时候消失』");
  assert.ok(readBody.includes("账本读取时消失"), "读侧又把 ENOENT 吞成空账本了");
  assert.ok(readBody.includes("READ_ENOENT_RETRIES"), "读侧重试被拆了");

  // ③ 两个读-改-写模块必须用 mutateJsonl，且函数体里不许残留旧写出口。
  const coveredBody = fnBody(economics, "export function markCovered");
  assert.ok(coveredBody.includes("mutateJsonl("), "markCovered 退回锁外读改写了");
  assert.ok(!coveredBody.includes("rewriteJsonl("), "markCovered 又用锁只包写的 rewriteJsonl");
  const recallBody = fnBody(recalllog, "export function markRecallUsed");
  assert.ok(recallBody.includes("mutateJsonl("), "markRecallUsed 退回无锁读改写了");
  assert.ok(!recallBody.includes("writeAtomic("), "markRecallUsed 又整份覆盖并抹掉 badLines");

  // ④ 退出钩子：没有它，process.exit(0) 会丢掉最近 ≤20 次观测。
  assert.ok(catalog.includes('process.once("exit", flushAllCatalogs)'), "catalog 的退出钩子被删了");
  const flushBody = fnBody(catalog, "function flushAllCatalogs", 1200);
  assert.ok(flushBody.includes("pending.keys()") && flushBody.includes("flushCatalog"),
    "退出钩子不再遍历所有待落盘状态根");

  // ⑤ 迁移进锁，且两个分支都清缓存。
  const migrateBody = fnBody(store, "export function migrateLegacyFiles", 4000);
  assert.ok(migrateBody.includes('withLockRetry(path.join(stateRoot, ".lock")'), "迁移又在锁外与启动流程竞争");
  assert.ok(migrateBody.includes("invalidateReadCache(prevPath)"), "迁移没清旧名缓存");
  assert.ok(migrateBody.includes("invalidateReadCache(nextPath)"), "迁移没清新名缓存");
});
