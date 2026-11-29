/**
 * mdimport.test.mjs —— Markdown 锚点库与人机共用的锚点网络之间的双向通道。
 *
 * 这是模块 3（锚点记忆网络）在真机上能不能用的问题：项目里有**两套**锚点
 * （人写的 `work/refs/ANCHORS.md` 174 块，插件写的 `.state/anchors/*.jsonl`），
 * 不通的话 `autonomy_recall` 在真机上等于空库。这个测试盯的就是「通」。
 *
 * 格式全部取自真实文件，不是设计稿：四种写法混用、同字段写多次、
 * 事实正文在代码块里、有的块根本没有「事实」字段。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAnchorsMarkdown, importAnchors, exportAnchorsMarkdown } from "../lib/core/mdimport.js";
import { loadAnchors } from "../lib/core/anchors.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = path.join(PACKAGE_ROOT, ".test-tmp", "mdimport");
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
const fresh = (label) => {
  const dir = path.join(TMP, label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/** 四种真实格式各一条。 */
const SAMPLE = [
  "# ANCHORS.md — 锚点网络",
  "",
  "## 一、目标与环境",
  "",
  "### A-001 设备与内核基线",
  "- **触发词**：xaga / 机型 / 内核版本",
  "- **事实**：Redmi Note 11T Pro = `xaga`，MT6895，",
  "  页面 4KB，VA_BITS=39",
  "- **关联**：→ A-002（符号解码）、→ A-020",
  "- **文件**：`work/os2/map.txt`",
  "- **反证条件**：若某内核解出的偏移与实测不符 → 该内核压缩方式不同",
  "",
  "### A-002 带括号说明的粗体字段",
  "- **触发词**：delta / 偏移",
  "- **事实**（同一次运行、两个 waiter 互相印证）：",
  "  ```",
  "  thread A: x29 = 0xffffffc033503d80",
  "  → rt_waiter 相对 x29 的偏移 = 0x150",
  "  ```",
  "- **关联锚点**：A-001, A-003",
  "- **反证条件**：若实测偏移不是 0x150，则这条作废",
  "",
  "### A-003 没有减号前缀也没有粗体的块",
  "触发词：死代码审计 / 判据错",
  "事实：审计工具连错两版，正确判据是只数「名字后紧跟左括号」的出现。",
  "事实：第二条事实追加在这里，不能被第一条覆盖掉。",
  "关联锚点：A-DSH7, A-002",
  "反证条件：如果被报死的函数能在 lib/ 里找到 `name(` 调用点，判据就是错的。",
  "",
  "### A-004 只有动作没有事实",
  "- **触发词**：下一步 / trylock",
  "- **动作**：探针抓 x0（uaddr），确认 owner 锁的与 waiter 的 uaddr2 是同一个地址。",
  "- **关联**：→ A-001",
  "- **反证条件**：若两者地址不同，修好时序后仍不会阻塞。",
  "",
  "### A-005 断言某条路不成立（历史条目，没有样本）",
  "- **触发词**：不可行 / 有界证明 / 覆盖不到",
  "- **事实**：pselect 覆盖法在本内核上不可行，有界证明见 A-002。",
  "- **关联**：→ A-002",
  "- **反证条件**：若某次实测覆盖成功，这条不成立。",
  "",
].join("\n");

test("解析：四种写法都能读出来，标题/事实/触发词都不丢", () => {
  const { entries, blocks } = parseAnchorsMarkdown(SAMPLE);
  assert.equal(blocks, 5);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  assert.deepEqual([...byId.keys()], ["A-001", "A-002", "A-003", "A-004", "A-005"]);

  assert.equal(byId.get("A-001").title, "设备与内核基线");
  assert.ok(byId.get("A-001").fact.includes("VA_BITS=39"), "多行事实的续行必须接上");
  assert.deepEqual(byId.get("A-001").triggers, ["xaga", "机型", "内核版本"]);
  assert.deepEqual(byId.get("A-001").links, ["A-002", "A-020"], "括号里的说明不能进 id");
});

test("解析：粗体后带括号说明的字段照样能认出是「事实」", () => {
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  const target = entries.find((entry) => entry.id === "A-002");
  assert.ok(target.fact.includes("0xffffffc033503d80"), `代码块正文必须在 fact 里，实际：${target.fact.slice(0, 60)}`);
  assert.ok(target.fact.includes("0x150"));
  assert.deepEqual(target.links, ["A-001", "A-003"]);
});

test("解析：没有 `- ` 前缀的字段、同字段写两次都不丢", () => {
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  const target = entries.find((entry) => entry.id === "A-003");
  assert.ok(target.fact.includes("只数「名字后紧跟左括号」"), target.fact.slice(0, 80));
  assert.ok(target.fact.includes("第二条事实追加在这里"), "同字段的第二条不能被覆盖");
  assert.deepEqual(target.triggers, ["死代码审计", "判据错"]);
});

test("解析：编号归一化 —— A-DSH7 与 A-DSH07 指同一条", () => {
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  const target = entries.find((entry) => entry.id === "A-003");
  assert.deepEqual(target.links, ["A-DSH07", "A-002"]);
});

test("解析：没有「事实」时退到「动作」，不把整条判成无效", () => {
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  const target = entries.find((entry) => entry.id === "A-004");
  assert.ok(target.fact.includes("探针抓 x0"), target.fact.slice(0, 60));
  assert.equal(target.incomplete, null);
});

test("导入：跨块关联在阶段 B 补上（边写边校验会全裁掉）", () => {
  const dir = fresh("crosslink");
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  const report = importAnchors(dir, entries);
  assert.equal(report.imported, 5, JSON.stringify(report.skipped));
  assert.ok(report.relinked >= 2, `应当有若干条真的补上了 links，实际 relinked=${report.relinked}`);

  const anchors = loadAnchors(dir);
  assert.equal(anchors.length, 5);
  const a1 = anchors.find((row) => row.id === "A-001");
  assert.deepEqual(a1.links, ["A-002"], "A-002 在同一份文件里靠后，阶段 B 必须补上它");
  const a3 = anchors.find((row) => row.id === "A-003");
  assert.deepEqual(a3.links, ["A-002"], "A-DSH07 在库外 → 裁掉并在报告里点名，A-002 保留");
  assert.ok(
    report.droppedLinks.some((row) => row.id === "A-003" && row.missing.includes("A-DSH07")),
    "库外的关联必须被点名，不能静默裁掉",
  );
});

test("导入：否定性历史条目带 missingSamples 标记，不装合格", () => {
  const dir = fresh("negative");
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  importAnchors(dir, entries);
  const a5 = loadAnchors(dir).find((row) => row.id === "A-005");
  assert.equal(a5.negativeClaim, true, "「不可行」必须被认成否定性断言");
  assert.equal(a5.missingSamples, true, "历史条目缺样本要留标记");
});

test("导入：幂等 —— 第二次一条都不新增", () => {
  const dir = fresh("idempotent");
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  const first = importAnchors(dir, entries);
  const second = importAnchors(dir, entries);
  assert.equal(first.imported, 5);
  assert.equal(second.imported, 0);
  assert.equal(second.duplicate, 5);
  assert.equal(loadAnchors(dir).length, 5, "幂等复跑不能产生重复概念");
});

test("往返：导出成 Markdown 再导入，条目数与关联都保持", () => {
  const dir = fresh("roundtrip");
  const { entries } = parseAnchorsMarkdown(SAMPLE);
  importAnchors(dir, entries);
  const before = loadAnchors(dir);

  const out = exportAnchorsMarkdown(dir);
  assert.equal(out.count, before.length);
  assert.ok(out.text.includes("### A-001 设备与内核基线"), out.text.slice(0, 200));

  const dir2 = fresh("roundtrip2");
  const reparsed = parseAnchorsMarkdown(out.text);
  const report = importAnchors(dir2, reparsed.entries);
  assert.equal(report.imported, before.length, JSON.stringify(report.skipped));
  const after = loadAnchors(dir2);
  const beforeById = new Map(before.map((row) => [row.id, row]));
  for (const row of after) {
    assert.deepEqual(row.links, beforeById.get(row.id).links, `${row.id} 的关联在往返后变了`);
  }
});

test("真文件：work/refs/ANCHORS.md 能整份导入（存在才校验）", () => {
  const real = path.join(PACKAGE_ROOT, "..", "..", "refs", "ANCHORS.md");
  if (!fs.existsSync(real)) {
    assert.ok(true, "没有这个文件就跳过 —— 不编一个假样本充数");
    return;
  }
  const dir = fresh("real");
  const parsed = parseAnchorsMarkdown(fs.readFileSync(real, "utf8"));
  assert.ok(parsed.blocks >= 100, `真实锚点库至少上百块，实际 ${parsed.blocks}`);
  const report = importAnchors(dir, parsed.entries);
  const anchors = loadAnchors(dir);
  assert.equal(anchors.length, report.imported, "库里条数必须等于导入条数");
  assert.equal(report.imported + report.duplicate + report.skipped.length, parsed.blocks, "每一块都要有去处：导入 / 已存在 / 明确跳过");
  const withLinks = anchors.filter((row) => (row.links ?? []).length > 0).length;
  assert.ok(withLinks > anchors.length / 3, `至少三分之一该带关联，实际 ${withLinks}/${anchors.length}`);
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});
