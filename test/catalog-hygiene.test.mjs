/**
 * 第 37 轮守卫：工具目录卫生。
 *
 * 本轮抓到的两件事：
 *  1. 宿主把一条 613 字符的 assistant 消息当成工具名送进了 tools/pre-execute，
 *     那条消息至今还躺在 tools.json 的 entries 里当"工具名"（entries 以 name 为键
 *     ⇒ 不拦住就等于账本无界增长，而且名字会破 Markdown 表格）。
 *  2. 每一次工具调用都要把 46 KB 的 tools.json 全量读一遍 + 全量写一遍
 *     （实测 16.461 ms / 次，历史写放大 1.31 GB）—— 同步阻塞宿主主线程。
 *
 * 所以守卫要钉住三件事：名字必须像工具名、写盘必须节流、读侧必须看得到最新。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  CATALOG_FLUSH_EVERY,
  catalogWriteStats,
  flushCatalog,
  isValidToolName,
  loadCatalog,
  observeToolCall,
  observeToolResult,
} from "../lib/core/catalog.js";
import { OUTCOME } from "../lib/core/judge.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

function tmpState(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-cat37-${tag}-`));
  return dir;
}

test("工具名白名单：像工具名的放行，不像的一律拦下", () => {
  assert.equal(isValidToolName("ops_bash"), true);
  assert.equal(isValidToolName("mcp__windows__Screenshot"), true);
  assert.equal(isValidToolName("read_image"), true);
  // 第 37 轮真机上的事故样本：一条 assistant 消息。
  assert.equal(isValidToolName('acp tokens="213" type="text">m07344</acp>\n字段顺序是对的'), false);
  assert.equal(isValidToolName(""), false);
  assert.equal(isValidToolName("a".repeat(65)), false);
  assert.equal(isValidToolName("a".repeat(64)), true);
});

test("不像工具名的名字不进 entries，只留计数与清洗过的样本", () => {
  const dir = tmpState("badname");
  const junk = 'acp tokens="213" type="text">m07344</acp>\n字段顺序是对的，profile 行也没错。';
  observeToolCall(dir, { name: junk, arguments: {} });
  const catalog = loadCatalog(dir);
  assert.equal(catalog.entries[junk], undefined, "非法名字被写进 entries 了");
  assert.equal(Object.keys(catalog.entries).length, 0);
  assert.equal(catalog.ignoredCount, 1);
  assert.ok(Array.isArray(catalog.ignoredSamples) && catalog.ignoredSamples.length === 1);
  // 样本必须被清洗过：不含换行、不含尖括号，长度有上限。
  const sample = catalog.ignoredSamples[0];
  assert.ok(!/[\n\r]/.test(sample.sample), `样本里有换行：${JSON.stringify(sample.sample)}`);
  assert.ok(!/[<>]/.test(sample.sample), `样本里有尖括号：${JSON.stringify(sample.sample)}`);
  assert.ok(sample.sample.length <= 80, `样本超长：${sample.sample.length}`);
  assert.equal(sample.len, junk.length);
});

test("合法工具名照常进 entries，统计照常累计", () => {
  const dir = tmpState("goodname");
  observeToolCall(dir, { name: "ops_bash", arguments: { command: "echo hi" } });
  observeToolResult(dir, { name: "ops_bash" }, OUTCOME.OK, []);
  const catalog = loadCatalog(dir);
  const entry = catalog.entries["ops_bash"];
  assert.ok(entry, "合法工具名没进 entries");
  assert.equal(entry.calls, 1);
  assert.equal(entry.ok, 1);
});

test("写盘节流：50 次工具调用不该写 50 次盘", () => {
  const dir = tmpState("throttle");
  for (let i = 0; i < 50; i += 1) {
    observeToolCall(dir, { name: "ops_bash", arguments: { i } });
    observeToolResult(dir, { name: "ops_bash" }, OUTCOME.OK, []);
  }
  const stats = catalogWriteStats(dir);
  assert.ok(
    stats.writes <= Math.ceil(100 / CATALOG_FLUSH_EVERY) + 2,
    `写盘次数过多：${stats.writes}（50 次调用写了 ${stats.writes} 次）`,
  );
  // 关键：节流期间磁盘可以落后，但内存里的统计必须是全的。
  const catalog = loadCatalog(dir);
  assert.equal(catalog.entries["ops_bash"].calls, 50, "节流把统计丢了");
});

test("flush 之后磁盘上有最新统计", () => {
  const dir = tmpState("flush");
  observeToolCall(dir, { name: "edit", arguments: {} });
  observeToolResult(dir, { name: "edit" }, OUTCOME.OK, []);
  const before = catalogWriteStats(dir).writes;
  const wrote = flushCatalog(dir, { force: true });
  assert.equal(wrote, true, "flush 说没写");
  assert.ok(catalogWriteStats(dir).writes > before);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "tools.json"), "utf8"));
  assert.equal(onDisk.entries["edit"].calls, 1);
});

test("源码不许在 observe* 里直接写盘（性能回归守卫）", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib/core/catalog.js"), "utf8");
  const start = src.indexOf("export function observeToolCall");
  const end = src.indexOf("export function diffCapabilities");
  const block = src.slice(start, end);
  assert.ok(start >= 0 && end > start, "找不到 observeToolCall 段");
  assert.ok(!/saveCatalog\(/.test(block), "observe* 里又出现直接写盘了（写放大会回来）");
  assert.ok(block.includes("markDirty("), "observe* 没有走 markDirty");
});

test("kb 的陷阱分段来自锚点（不再读不存在的 traps.jsonl）", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib/core/kb.js"), "utf8");
  // 只查「读取调用」—— 注释里可以、也应当解释这段历史（注释提到 LAYOUT.traps 是说明，不是读取）。
  assert.ok(!/readJsonl\([^)]*LAYOUT\.traps/.test(src), "kb.js 还在读 traps.jsonl（那个文件从来不存在）");
  assert.ok(src.includes('kind === "trap"'), "kb.js 没有从锚点里筛 kind=trap");
});

// ---- 第 46 轮：缓存不能恒命中 ----
// 变异测试实测：把 `if (meta.stamp === stamp) return cached;` 改成恒真，本文件 7 条全绿。
// 也就是说「读侧必须看得到最新」这条只在写盘节流那条路径上被间接覆盖过，
// 没有一条用例真的「外部改文件 → 再读」。
test("外部改写 tools.json 之后，下一次 loadCatalog 必须读到新值（缓存不能恒命中）", () => {
  const root = tmpState("stamp");
  const file = path.join(root, "tools.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries: { alpha: { name: "alpha", calls: 1 } } }),
    "utf8",
  );
  const first = JSON.stringify(loadCatalog(root));
  assert.ok(first.includes('"calls":1'), "第一次必须读到 1");

  // 换成字节数不同的内容：version 戳必然变化，恒命中的实现会继续返回 1。
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries: { alpha: { name: "alpha", calls: 222222 } } }),
    "utf8",
  );
  const second = JSON.stringify(loadCatalog(root));
  assert.ok(second.includes("222222"), "外部改写之后必须读到新值；读到旧值说明缓存恒命中");
  assert.ok(!second.includes('"calls":1'), "不许把旧值一起留在结果里");
});
