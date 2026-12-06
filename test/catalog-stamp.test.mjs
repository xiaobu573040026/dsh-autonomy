/**
 * catalog-stamp.test.mjs —— 「别人也在这个目录里写」的两条底线（第 50 轮外部审查 F4）。
 *
 * 真宿主的形态：插件在 :64775 的进程里累统计，用户可能在另一个终端跑
 * `node bin/autonomy.mjs scan` 写同一份 tools.json。两条底线：
 *
 *   1. 内存里还没落盘的增量，绝不能整份覆盖别人刚写的文件；
 *   2. 丢掉多少必须看得见（staleDrops），否则「统计偶尔少几次」永远查不清。
 *
 * 第 1 条以前是静默的：`flushCatalog` 直接 `saveCatalog(cache)`，覆盖别人的修改且不报任何错。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadCatalog,
  saveCatalog,
  flushCatalog,
  catalogWriteStats,
  observeToolCall,
} from "../lib/core/catalog.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = path.join(PKG_ROOT, ".test-tmp");

function fresh(name) {
  fs.mkdirSync(TMP, { recursive: true });
  const dir = path.join(TMP, `cat-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const toolsFile = (dir) => path.join(dir, "tools.json");

test("外部改写之后，内存里没落盘的统计不许整份覆盖别人的文件（F4）", () => {
  const dir = fresh("stamp-flush");
  saveCatalog(dir, { entries: { ops_bash: { name: "ops_bash", calls: 1, ok: 0, fail: 0, outcomes: {} } } });
  loadCatalog(dir);
  observeToolCall(dir, { name: "ops_bash", arguments: {} });
  assert.equal(catalogWriteStats(dir).pending, 1, "先确认真的攒了一条没落盘的");

  const external = { entries: { external_tool: { name: "external_tool", calls: 99, ok: 0, fail: 0, outcomes: {} } } };
  fs.writeFileSync(toolsFile(dir), JSON.stringify(external), "utf8");

  const wrote = flushCatalog(dir, { force: true });
  assert.equal(wrote, false, "版本戳变了就不该写盘");

  const onDisk = JSON.parse(fs.readFileSync(toolsFile(dir), "utf8"));
  assert.equal(onDisk.entries.external_tool?.calls, 99, "别人的条目必须还在");
  assert.equal(onDisk.entries.ops_bash, undefined, "自己的旧内容不许把别人的文件盖回去");

  const stats = catalogWriteStats(dir);
  assert.equal(stats.staleDrops, 1, "丢了 1 条就要记 1 条");
  assert.equal(stats.pending, 0, "丢掉之后不许留着 pending 反复重试");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadCatalog 撞上外部改写：pending 记成 staleDrop，不留在那等着写（F4）", () => {
  const dir = fresh("stamp-load");
  saveCatalog(dir, { entries: {} });
  loadCatalog(dir);
  observeToolCall(dir, { name: "ops_bash", arguments: {} });
  assert.equal(catalogWriteStats(dir).pending, 1);

  fs.writeFileSync(toolsFile(dir), JSON.stringify({ entries: { other: { name: "other", calls: 1 } } }), "utf8");
  const fresh2 = loadCatalog(dir);
  assert.equal(fresh2.entries.ops_bash, undefined, "磁盘为准：外部写的那份里没有 ops_bash");
  assert.equal(catalogWriteStats(dir).staleDrops, 1);
  assert.equal(catalogWriteStats(dir).pending, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("版本戳没变时照常写盘（修复不许把正常路径也掐掉）", () => {
  const dir = fresh("stamp-normal");
  saveCatalog(dir, { entries: {} });
  loadCatalog(dir);
  observeToolCall(dir, { name: "ops_bash", arguments: {} });
  const wrote = flushCatalog(dir, { force: true });
  assert.equal(wrote, true, "没人动过文件，flush 必须照常落盘");
  const onDisk = JSON.parse(fs.readFileSync(toolsFile(dir), "utf8"));
  assert.equal(onDisk.entries.ops_bash?.calls, 1);
  assert.equal(catalogWriteStats(dir).staleDrops, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
