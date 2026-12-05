/**
 * 第 39 轮守卫：读缓存引入之后的「陈旧读」与并发边界。
 *
 * 第 38 轮把 readJsonl 的重复读盘治掉了，但引入了新的假设：
 *   「版本戳没变 ⇒ 内容没变」「缓存满了大不了不收新的」「写出口只有两个」。
 * 这一轮用真实文件把三条假设都打了一遍（取证脚本 work/tmp/audit-39.mjs
 * 与 work/tmp/audit-39b.mjs）：
 *   - audit-39b：mtime 被 fs.utimesSync 固定到整数毫秒 + 同 8 字节不同内容改写
 *     ⇒ `mtimeMs:size` 完全相同 ⇒ firstReadV=1 / secondReadV=1 / stale=true。
 *   - audit-39 c1：四个 9 MiB 文件，前三个占满 32 MiB 后第四个永远进不来，
 *     第二遍/第三遍每轮都重读 9 MB（先来先占饥饿）。
 *   - audit-39 b1：migrateLegacyFiles 直接 rename/append/rm 账本，
 *     是第三个写出口，却没调 invalidateReadCache。
 *
 * 修法（本守卫钉死）：
 *   ① 版本戳加 ctimeMs + ino（同路径改写 ctime 必变，rename 换 ino 必变）；
 *   ② archiveStats 的 stampOf 同款加固；
 *   ③ 迁移路径两个分支都补 invalidateReadCache(prevPath) / (nextPath)；
 *   ④ 缓存满改 LRU 驱逐 + 单文件超 1/4 预算不进常驻缓存（别让大归档片饿死小账本）；
 *   ⑤ 并发边界：readJsonl 全程同步 readFileSync，Node 单线程不存在两条路径同时 miss。
 *
 * 判据一句：缓存的是字节不是结论（A-DSH25 / A-DSH98），
 * 所以「戳相同」必须能证明「字节相同」，证不了就宁可多读一次。
 */
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import {
  JSONL_CACHE_MAX_BYTES,
  LAYOUT,
  clearReadCache,
  migrateLegacyFiles,
  readCacheStats,
  readJsonl,
} from "../lib/core/store.js";
import {
  archiveCacheStats,
  archiveStats,
  clearArchiveStatsCache,
} from "../lib/core/archive.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 临时状态目录一律落在项目内（AGENTS.md 第二十四原则），跑完清掉。 */
function tmpState(tag) {
  const base = path.join(ROOT, ".test-tmp", `read-staleness-${tag}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function clean(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** 同步小睡：让 ctimeMs 一定跨过文件系统的时间精度，不引入异步竞态。 */
function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 把 mtime 固定到整数毫秒，模拟备份还原 / 外部工具保留时间戳 / 时间精度截断。 */
function fixedMtime() {
  return new Date(Math.floor(Date.now() / 1000) * 1000 - 10000);
}

test("同 mtime + 同尺寸改写：版本戳必须靠 ctime/ino 认出来，不许读到旧行", (t) => {
  const dir = tmpState("same-stamp");
  t.after(() => clean(dir));
  const file = path.join(dir, "same-stamp.jsonl");
  const fixed = fixedMtime();
  // `{"v":1}\n` 与 `{"v":2}\n` 都是 8 字节 —— 只差一个字符，尺寸完全相同。
  const writeV = (v) => {
    fs.writeFileSync(file, `{"v":${v}}\n`, "utf8");
    fs.utimesSync(file, fixed, fixed);
  };

  writeV(1);
  clearReadCache();
  assert.equal(readJsonl(file).rows[0].v, 1, "第一次读没建立缓存，测试前提不成立");
  const before = fs.statSync(file);

  syncSleep(5);
  writeV(2);
  const after = fs.statSync(file);
  assert.equal(after.mtimeMs, before.mtimeMs, "mtime 没被固定住，这个用例的前提不成立");
  assert.equal(after.size, before.size, "两次写入尺寸不同，这个用例的前提不成立");
  assert.ok(
    after.ctimeMs !== before.ctimeMs || after.ino !== before.ino,
    "ctimeMs 与 ino 都没变 —— 版本戳加固在这个文件系统上失效，必须换判据而不是放宽断言",
  );

  const second = readJsonl(file).rows[0].v;
  assert.equal(second, 2, "同 mtime + 同尺寸改写之后仍读到 v=1 —— 陈旧读回来了");
  assert.ok(readCacheStats().reads >= 2, "第二次没有真的重读磁盘，可能在用别的假象糊弄断言");
});

test("archiveStats 同款加固：归档被同戳改写后行数/首条时刻必须更新", (t) => {
  const dir = tmpState("archive-stamp");
  t.after(() => clean(dir));
  clearArchiveStatsCache();
  const archive = path.join(dir, `${LAYOUT.gates}.archive.jsonl`);
  const fixed = fixedMtime();
  // 两行内容只差一个字符，字节数完全相同；首条 ts 从 00 变成 09。
  const line = (n) => `{"ts":"2026-12-01T00:00:0${n}.000Z","tool":"ops_bash"}\n`;
  const writeA = (n) => {
    fs.writeFileSync(archive, line(n), "utf8");
    fs.utimesSync(archive, fixed, fixed);
  };

  writeA(0);
  const first = archiveStats(dir, LAYOUT.gates);
  assert.equal(first.rows, 1);
  assert.equal(first.first, "2026-12-01T00:00:00.000Z");
  const before = fs.statSync(archive);

  syncSleep(5);
  writeA(9);
  const after = fs.statSync(archive);
  // 前提必须真钉住：mtime 与 size 都没变，才证明「同戳改写」这个场景成立。
  // （初版这里写成 after.mtimeMs === fs.statSync(archive).mtimeMs，是恒真断言 —— 假守卫。）
  assert.equal(after.mtimeMs, before.mtimeMs, "mtime 没被固定住，这个用例的前提不成立");
  assert.equal(after.size, before.size, "两次归档写入尺寸不同，这个用例的前提不成立");
  assert.ok(
    after.ctimeMs !== before.ctimeMs || after.ino !== before.ino,
    "ctimeMs 与 ino 都没变 —— stampOf 加固在这个文件系统上失效，必须换判据",
  );
  const second = archiveStats(dir, LAYOUT.gates);
  assert.equal(
    second.first,
    "2026-12-01T00:00:09.000Z",
    "归档内容变了却还报旧的首条时刻 —— stampOf 只靠 mtime+size 会被骗",
  );
  assert.ok(archiveCacheStats().misses >= 2, "第二次归档统计没有重新读盘");
});

test("migrateLegacyFiles 两份并存：合并后立刻读到新行，旧名不许留幽灵缓存", (t) => {
  const dir = tmpState("migrate-merge");
  t.after(() => clean(dir));
  clearReadCache();
  const nextPath = path.join(dir, "evidence-ledger.jsonl");
  const prevPath = path.join(dir, "hypotheses.jsonl");
  const r = (id) => `{"id":"${id}","kind":"observe","ts":"2026-12-01T00:00:00.000Z"}\n`;
  fs.writeFileSync(nextPath, r("new-1"), "utf8");
  fs.writeFileSync(prevPath, r("new-1") + r("old-2"), "utf8");

  // 先把新名读进缓存（缓存里只有 new-1）。
  assert.equal(readJsonl(nextPath).rows.length, 1);
  const cachedBefore = readCacheStats().files;
  assert.ok(cachedBefore >= 1, "迁移前没建立缓存，这个用例测不到失效路径");

  const moved = migrateLegacyFiles(dir);
  assert.equal(moved.length, 1, `迁移没发生：${JSON.stringify(moved)}`);
  assert.ok(moved[0].includes("合并 1 行"), `合并行数为 0，测试前提不成立：${moved[0]}`);

  const rows = readJsonl(nextPath).rows.map((row) => row.id);
  assert.deepEqual(rows.sort(), ["new-1", "old-2"], "合并之后没读到旧文件独有的行");
  assert.equal(fs.existsSync(prevPath), false, "旧文件没被删掉");
  assert.deepEqual(readJsonl(prevPath).rows, [], "旧名被删了却还返回缓存里的幽灵行");
});

test("migrateLegacyFiles rename 分支：旧名缓存被清，新名读到的是迁移后的内容", (t) => {
  const dir = tmpState("migrate-rename");
  t.after(() => clean(dir));
  clearReadCache();
  const nextPath = path.join(dir, "evidence-ledger.jsonl");
  const prevPath = path.join(dir, "hypotheses.jsonl");
  fs.writeFileSync(prevPath, '{"id":"legacy","kind":"observe"}\n', "utf8");

  assert.equal(readJsonl(prevPath).rows[0].id, "legacy");
  assert.ok(readCacheStats().files >= 1, "迁移前旧名没进缓存");

  const moved = migrateLegacyFiles(dir);
  assert.equal(moved.length, 1);
  assert.equal(fs.existsSync(nextPath), true, "rename 没发生");
  assert.equal(readJsonl(nextPath).rows[0].id, "legacy", "rename 之后新名读不到迁移内容");
  assert.deepEqual(readJsonl(prevPath).rows, [], "旧名已不存在，却还返回缓存里的行");
});

test("缓存装满不再先来先占：LRU 驱逐后小账本仍能进缓存并命中", (t) => {
  const dir = tmpState("lru");
  t.after(() => clean(dir));
  clearReadCache();
  const big = 7 * 1024 * 1024; // 7 MiB < 单文件上限 8 MiB，允许进缓存
  const blob = JSON.stringify({ blob: "x".repeat(big) }) + "\n";
  const files = Array.from({ length: 5 }, (_, i) => path.join(dir, `big-${i}.jsonl`));
  for (const f of files) fs.writeFileSync(f, blob, "utf8");
  const small = path.join(dir, "small.jsonl");
  fs.writeFileSync(small, '{"id":"small","kind":"observe"}\n', "utf8");

  // 5 × 7 MiB = 35 MiB > 32 MiB 预算，必然触发驱逐。
  for (const f of files) readJsonl(f);
  readJsonl(small);
  const afterWarm = readCacheStats();

  const before = readCacheStats();
  assert.equal(readJsonl(small).rows[0].id, "small");
  const after = readCacheStats();
  assert.equal(after.hits - before.hits, 1, "小账本第二轮没命中 —— 又被挤在缓存门外了");
  assert.equal(after.reads - before.reads, 0, "小账本第二轮又读盘了");
  assert.ok(afterWarm.evictions >= 1, "缓存满了却一次驱逐都没发生 —— 「超上限不收新的」回来了");
  assert.equal(afterWarm.oversized, 0, "7 MiB 文件被误判成超大单文件，驱逐守卫的前提变了");
  assert.ok(after.bytes <= JSONL_CACHE_MAX_BYTES, `缓存字节 ${after.bytes} 超了预算 ${JSONL_CACHE_MAX_BYTES}`);
});

test("超大单文件不占坑：9 MiB 归档片被记为 oversized，小账本照常命中", (t) => {
  const dir = tmpState("oversized");
  t.after(() => clean(dir));
  clearReadCache();
  const huge = path.join(dir, "huge.jsonl");
  fs.writeFileSync(huge, JSON.stringify({ blob: "y".repeat(9 * 1024 * 1024) }) + "\n", "utf8");
  const small = path.join(dir, "small.jsonl");
  fs.writeFileSync(small, '{"id":"small","kind":"observe"}\n', "utf8");

  readJsonl(huge);
  readJsonl(small);
  const warm = readCacheStats();
  assert.ok(warm.oversized >= 1, "9 MiB 文件没被记为 oversized —— 单文件上限被拆了");
  assert.ok(warm.bytes < 1024 * 1024, `超大文件把 ${warm.bytes} 字节塞进了常驻缓存`);

  const before = readCacheStats();
  assert.equal(readJsonl(small).rows[0].id, "small");
  const after = readCacheStats();
  assert.equal(after.hits - before.hits, 1, "超大文件把小账本挤走了 —— 先来先占饥饿又回来了");
  assert.equal(after.reads - before.reads, 0);
});

test("并发边界：交错读不重复读盘，且 readJsonl 不许换成异步 readFile", (t) => {
  const dir = tmpState("interleave");
  t.after(() => clean(dir));
  clearReadCache();
  const a = path.join(dir, "a.jsonl");
  const b = path.join(dir, "b.jsonl");
  fs.writeFileSync(a, '{"id":"a"}\n', "utf8");
  fs.writeFileSync(b, '{"id":"b"}\n', "utf8");

  // 模拟面板 5 秒轮询与后台 2 秒 stateTicker 交错读同一批账本。
  const before = readCacheStats();
  for (let i = 0; i < 3; i += 1) {
    readJsonl(a);
    readJsonl(b);
  }
  const after = readCacheStats();
  assert.equal(after.reads - before.reads, 2, "交错读把同一份账本重复读盘了");
  assert.equal(after.hits - before.hits, 4, "交错读没命中缓存");

  const coreDir = path.join(ROOT, "lib", "core");
  const store = fs.readFileSync(path.join(coreDir, "store.js"), "utf8");
  const rl = store.slice(store.indexOf("export function readJsonl"));
  assert.ok(!/\breadFile\s*\(/.test(rl), "readJsonl 里出现异步 readFile —— 两条读路径可能同时 miss");
  assert.ok(rl.includes("readFileSync"), "readJsonl 不再是同步磁盘读，并发边界的前提变了");
});

test("源码不许退化：版本戳、写出口覆盖、LRU 三处都钉死", () => {
  const coreDir = path.join(ROOT, "lib", "core");
  const read = (rel) => fs.readFileSync(path.join(coreDir, rel), "utf8");
  const store = read("store.js");
  const archive = read("archive.js");

  // ① 版本戳必须同时含 ctimeMs 与 ino（store 与 archive 两侧）。
  const stampBody = (src, start) => src.slice(src.indexOf(start), src.indexOf(start) + 400);
  const fileStampBody = stampBody(store, "function fileStamp(file)");
  assert.ok(fileStampBody.includes("ctimeMs") && fileStampBody.includes("ino"),
    "store.js 的 fileStamp 又被改回 mtime+size —— audit-39b 的陈旧读会复现");
  const stampOfBody = stampBody(archive, "function stampOf(file)");
  assert.ok(stampOfBody.includes("ctimeMs") && stampOfBody.includes("ino"),
    "archive.js 的 stampOf 没跟上 —— 归档统计会报旧条数");

  // ② 所有账本写出口都要主动失效（不依赖版本戳精度）。
  const fnAt = (src, index) => {
    let name = "(顶层)";
    for (const m of src.slice(0, index).matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/gm)) {
      name = m[1];
    }
    return name;
  };
  const WRITERS = new Set(["writeAtomic", "appendJsonl", "migrateLegacyFiles"]);
  const found = new Set();
  for (const rel of ["store.js"]) {
    const src = read(rel);
    for (const m of src.matchAll(/fs\.(?:writeFileSync|appendFileSync|renameSync)\(/g)) {
      const fn = fnAt(src, m.index);
      // withLockPath 的 renameSync 是「抢占僵死锁」：它搬的是锁文件，不是账本，
      // 不需要也不应该让账本读缓存失效（锁和账本没有任何共同的读缓存）。
      if (fn === "sweepStaleTemps" || fn === "withLock" || fn === "withLockPath" || fn === "(顶层)") continue;
      found.add(fn);
    }
  }
  assert.deepEqual([...found].sort(), [...WRITERS].sort(),
    `账本写出口集合变了（${[...found].join(",")}）—— 出现新的写路径却没补 invalidate`);
  for (const fn of WRITERS) {
    const body = store.slice(store.indexOf(`function ${fn}(`), store.indexOf(`function ${fn}(`) + 2600);
    assert.ok(body.includes("invalidateReadCache"), `${fn} 里没有主动失效 —— 写完读到旧值`);
  }

  // ③ LRU 不许被拆回「超上限不收新的」。
  const rl = store.slice(store.indexOf("export function readJsonl"));
  assert.ok(rl.includes("evictFor"), "readJsonl 不再驱逐 —— 先来先占饥饿会回来");
  assert.ok(store.includes("oversized"), "oversized 计数被删了，超大文件不进缓存会变成猜谜");
  assert.ok(store.includes("JSONL_CACHE_MAX_SINGLE_BYTES"), "单文件上限被拆了");

  // ④ 迁移的两个分支都要失效（rename 与 append/rm 两种路径）。
  const migrate = store.slice(store.indexOf("export function migrateLegacyFiles"));
  assert.ok(migrate.includes("invalidateReadCache(prevPath)"), "迁移没清旧名缓存");
  assert.ok(migrate.includes("invalidateReadCache(nextPath)"), "迁移没清新名缓存");
});
