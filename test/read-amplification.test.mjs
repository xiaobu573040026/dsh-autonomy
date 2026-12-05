/**
 * 第 38 轮守卫：面板 5 秒轮询路径上的读放大。
 *
 * 事故背景（2026-12-02 实测）：一次 buildState 要读 56 次文件、合计 24.6 MB、
 * 耗时 1339 ms —— evidence-ledger 被读 5 遍、gates 4 遍、pending 3 遍、
 * 每个锚点分片 3 遍（buildState / selfAudit / kb 各读一遍）。乘上 5 秒轮询：
 * 每分钟 289 MB、每小时 16.9 GB，而屏幕上其实只有一行数字变了。
 * 另外 archiveStats 每次把三个归档文件共 4.9 MB 读进内存再 split 成上万行，
 * 只为了数行数、看首尾时间戳 —— 每分钟白读 58 MB。
 *
 * 所以守卫要钉住四件事：
 *  ① 同一份账本在一次构建里只从磁盘读一次（热读必须命中缓存）；
 *  ② 写完立刻读到新值（写路径主动失效，不许拿旧答案糊弄）；
 *  ③ 缓存交出去的是隔离副本（调用方改行不许污染下一次读）；
 *  ④ 外部进程改动文件同样认（版本戳 = mtime + size，不是 TTL）。
 * 再加一条源码守卫，防止下一轮改代码把优化退化掉。
 */
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import {
  JSONL_CACHE_MAX_BYTES,
  LAYOUT,
  appendJsonl,
  clearReadCache,
  readCacheStats,
  readJsonl,
  writeAtomic,
} from "../lib/core/store.js";
import {
  archiveCacheStats,
  archiveStats,
  clearArchiveStatsCache,
} from "../lib/core/archive.js";
import { buildState } from "../lib/core/state.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 临时状态目录一律落在项目内（AGENTS.md 第二十四原则），跑完清掉。 */
function tmpState(tag) {
  const base = path.join(ROOT, ".test-tmp", `read-amplification-${tag}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function clean(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** 往临时目录里放一批真实账本行，模拟「面板正在看的库」。 */
function seedLedgers(dir) {
  const rows = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ id: `H-${i}`, tool: "ops_bash", status: "open", kind: "observe", ts: `2026-12-01T0${i % 10}:00:00.000Z`, outcome: "ok", type: "hypothesis/open" })).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, LAYOUT.gates), rows(30), "utf8");
  fs.writeFileSync(path.join(dir, LAYOUT.events), rows(30), "utf8");
  fs.writeFileSync(path.join(dir, LAYOUT.pending), rows(3), "utf8");
  fs.writeFileSync(path.join(dir, LAYOUT.evidenceLedger), rows(30), "utf8");
  fs.writeFileSync(path.join(dir, LAYOUT.objectives), rows(2), "utf8");
  const anchors = path.join(dir, LAYOUT.anchors);
  fs.mkdirSync(anchors, { recursive: true });
  fs.writeFileSync(path.join(anchors, "dsh.jsonl"), rows(4), "utf8");
}

test("同一份账本冷读一次、热读命中：磁盘读次数不再随调用次数涨", (t) => {
  const dir = tmpState("hit");
  t.after(() => clean(dir));
  clearReadCache();
  const file = path.join(dir, LAYOUT.gates);
  fs.writeFileSync(file, '{"tool":"ops_bash","kind":"observe","ts":"2026-12-01T00:00:00.000Z"}\n', "utf8");

  const before = readCacheStats();
  for (let i = 0; i < 25; i += 1) {
    const { rows } = readJsonl(file);
    assert.equal(rows.length, 1, "热读丢了数据");
  }
  const after = readCacheStats();
  assert.equal(after.reads - before.reads, 1, `25 次读应该只有 1 次磁盘读，实际 ${after.reads - before.reads}`);
  assert.ok(after.hits - before.hits >= 24, `应该有 ≥24 次缓存命中，实际 ${after.hits - before.hits}`);
  assert.ok(after.bytes <= JSONL_CACHE_MAX_BYTES, "缓存字节数超出预算");
});

test("buildState 连续两次：第二次不再产生新的 JSONL 磁盘读", (t) => {
  const dir = tmpState("buildstate");
  t.after(() => clean(dir));
  clearReadCache();
  clearArchiveStatsCache();
  seedLedgers(dir);

  const first = buildState(dir);
  const afterFirst = readCacheStats();
  assert.ok(afterFirst.reads > 0, "冷启动必须真的读过盘（否则这条守卫在测空气）");
  const hotBefore = { ...readCacheStats() };

  const second = buildState(dir);
  const afterSecond = readCacheStats();

  assert.equal(afterSecond.reads - hotBefore.reads, 0, `第二次 buildState 又读了 ${afterSecond.reads - hotBefore.reads} 次盘`);
  assert.ok(afterSecond.hits - hotBefore.hits >= 6, `第二次应该命中已缓存的账本，实际只多了 ${afterSecond.hits - hotBefore.hits} 次命中`);
  // 同一份数据，两次答案必须一样（A-DSH98：一个系统对同一个问题只该有一个答案）。
  assert.equal(second.gateCount, first.gateCount);
  assert.equal(second.anchorCount, first.anchorCount);
  assert.equal(second.stateRoot, first.stateRoot);
  // 归档统计也走缓存：三次 archiveStats 在第二次应全部命中。
  const ac = archiveCacheStats();
  assert.ok(ac.hits >= 3, `归档统计缓存没生效，hits=${ac.hits}`);
});

test("写路径主动失效：appendJsonl / writeAtomic 之后立刻读到的必须是新值", (t) => {
  const dir = tmpState("invalidate");
  t.after(() => clean(dir));
  clearReadCache();
  const file = path.join(dir, LAYOUT.gates);
  writeAtomic(file, '{"tool":"ops_bash","kind":"observe","ts":"2026-12-01T00:00:00.000Z"}\n');

  assert.equal(readJsonl(file).rows.length, 1, "第一次读应该把它缓存下来");
  appendJsonl(file, { tool: "ops_bash", kind: "observe", ts: "2026-12-01T00:00:01.000Z" });
  const rowsAfterAppend = readJsonl(file).rows;
  assert.equal(rowsAfterAppend.length, 2, `append 之后读到 ${rowsAfterAppend.length} 行 —— 缓存没失效`);

  writeAtomic(file, '{"tool":"edit","kind":"observe","ts":"2026-12-01T00:00:02.000Z"}\n');
  const rowsAfterWrite = readJsonl(file).rows;
  assert.equal(rowsAfterWrite.length, 1, "writeAtomic 之后读到的还是旧值");
  assert.equal(rowsAfterWrite[0].tool, "edit", "writeAtomic 之后读到的不是新内容");
});

test("外部进程改动文件同样认：mtime + size 变了就作废缓存", (t) => {
  const dir = tmpState("external");
  t.after(() => clean(dir));
  clearReadCache();
  const file = path.join(dir, LAYOUT.events);
  fs.writeFileSync(file, '{"ts":"2026-12-01T00:00:00.000Z","type":"anchor/write"}\n', "utf8");
  assert.equal(readJsonl(file).rows.length, 1);

  // 模拟另一个进程：直接写盘并显式推进 mtime（Windows 上亚毫秒 mtime 可能撞车）。
  fs.writeFileSync(file, '{"ts":"2026-12-01T00:00:00.000Z","type":"anchor/write"}\n{"ts":"2026-12-01T00:00:09.000Z","type":"objective/set"}\n', "utf8");
  const future = new Date(Date.now() + 3000);
  fs.utimesSync(file, future, future);

  const rows = readJsonl(file).rows;
  assert.equal(rows.length, 2, `外部改动没被认出来，还读到 ${rows.length} 行`);
  assert.equal(rows[1].type, "objective/set");
});

test("缓存交出去的是隔离副本：改行不许污染下一次读", (t) => {
  const dir = tmpState("copy");
  t.after(() => clean(dir));
  clearReadCache();
  const file = path.join(dir, LAYOUT.pending);
  fs.writeFileSync(file, '{"id":"H-001","tool":"ops_bash","status":"open"}\n', "utf8");

  const a = readJsonl(file).rows;
  a[0].status = "done";
  a.push({ id: "H-002", tool: "edit", status: "open" });
  const b = readJsonl(file).rows;
  assert.equal(b.length, 1, "调用方 push 把缓存里的数组改长了");
  assert.equal(b[0].status, "open", "调用方改行把缓存里的对象改脏了");
  assert.notEqual(a[0], b[0], "两次读拿到的是同一个对象引用");
});

test("归档统计缓存命中，归档文件改动后自动失效", (t) => {
  const dir = tmpState("archivecache");
  t.after(() => clean(dir));
  clearArchiveStatsCache();
  const archive = path.join(dir, `${LAYOUT.gates}.archive.jsonl`);
  fs.writeFileSync(archive, '{"ts":"2026-12-01T00:00:00.000Z","tool":"ops_bash"}\n', "utf8");

  const first = archiveStats(dir, LAYOUT.gates);
  assert.equal(first.rows, 1);
  const second = archiveStats(dir, LAYOUT.gates);
  assert.equal(second.rows, 1);
  assert.ok(archiveCacheStats().hits >= 1, "第二次归档统计没命中缓存");

  fs.appendFileSync(archive, '{"ts":"2026-12-01T00:00:05.000Z","tool":"edit"}\n', "utf8");
  const future = new Date(Date.now() + 3000);
  fs.utimesSync(archive, future, future);
  const third = archiveStats(dir, LAYOUT.gates);
  assert.equal(third.rows, 2, `归档追加之后还报 ${third.rows} 行 —— 缓存没失效`);
  assert.deepEqual(third.files[0].file, path.basename(archive));
});

test("源码不许退化：写路径必须 invalidate、整文件读只许落在已知函数里", () => {
  const coreDir = path.join(ROOT, "lib", "core");
  const read = (rel) => fs.readFileSync(path.join(coreDir, rel), "utf8");
  const store = read("store.js");
  const archive = read("archive.js");

  // 两个写出口都要主动失效（第 38 轮加的），少一个就会出现「写完读到旧值」。
  const invalidations = (store.match(/invalidateReadCache\(file\)/g) ?? []).length;
  assert.ok(invalidations >= 2, `store.js 里主动失效只有 ${invalidations} 处，写路径漏了`);

  // 不数「总共有几个 readFileSync」——离线导入包、Markdown 分片、一次性旧文件名迁移
  // 本来就该读整文件，数总数只会把守卫变成拍脑袋的阈值（第一次就误报 7 > 6）。
  // 改成按函数归属钉：任何新函数里出现整文件读，都必须在这里显式登记理由。
  const ALLOWED = new Set([
    "readJson",            // 单个小 JSON 配置，不是 JSONL 账本
    "readJsonl",           // 唯一的账本全量读，且只在缓存 miss 分支
    "migrateLegacyFiles",  // 一次性旧文件名迁移，两份并存时按行去重
    "archiveStats",        // 归档文本级统计，命中 statsCache 时不读盘
    "readShard",           // Markdown 知识库分片
    "readPackFile",        // 离线导入包
    "importAnchorsFile",   // 离线导入 Markdown
    "lockHolderAlive",     // 读锁文件里的持有者标识（几十字节，不是账本）
    "withLockPath",        // 释放前读回自己的 nonce，防止删掉别人的锁（同样只有几十字节）
  ]);
  const fnAt = (src, index) => {
    let name = "(顶层)";
    for (const m of src.slice(0, index).matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/gm)) {
      name = m[1];
    }
    return name;
  };
  const offenders = [];
  for (const rel of fs.readdirSync(coreDir).filter((f) => f.endsWith(".js"))) {
    const src = read(rel);
    for (const m of src.matchAll(/readFileSync\([^)]*"utf8"\)/g)) {
      const fn = fnAt(src, m.index);
      if (!ALLOWED.has(fn)) offenders.push(`${rel}:${fn}: ${m[0].slice(0, 70)}`);
    }
  }
  assert.deepEqual(offenders, [], `有未登记的整文件读（读放大可能回来了）：${offenders.join(" | ")}`);

  // buildState 直接依赖的热路径模块不许自己开整文件读 —— 它们只能走 readJsonl 缓存。
  const HOT = ["state.js", "selfaudit.js", "recalllog.js", "catalog.js", "gate.js", "economics.js", "report.js", "driver.js", "anchors.js"];
  for (const rel of HOT) {
    assert.ok(!/fs\s*\.?\s*readFileSync\(/.test(read(rel)), `${rel} 在热路径上自己读整文件了 —— 应该走 readJsonl`);
  }

  // readJsonl 的 miss 分支必须还在读盘，且命中分支必须先查缓存（不许把缓存拆掉）。
  const rl = store.slice(store.indexOf("export function readJsonl"));
  assert.ok(rl.includes("readFileSync"), "readJsonl 不再是磁盘读的出口，行为守卫的前提变了");
  assert.ok(rl.includes("jsonlCache"), "readJsonl 里没有缓存命中分支 —— 读放大治理被拆了");

  // archiveStats 是热路径：只许文本级统计，不许逐行 JSON.parse。
  const body = archive.slice(archive.indexOf("export function archiveStats"), archive.indexOf("function tsOf"));
  assert.ok(body.includes("readFileSync"), "archiveStats 没在读归档文件，守卫的前提变了");
  assert.ok(!body.includes("JSON.parse"), "archiveStats 又逐行 JSON.parse 了 —— 4.9 MB 归档会被反复解析");
  assert.ok(store.includes("mtimeMs"), "版本戳不是 mtime + size，跨进程改动会认不出来");
});
