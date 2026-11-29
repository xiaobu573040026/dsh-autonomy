import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { anchorFile, loadAnchors } from "../lib/core/anchors.js";
import { readShard, writeShard } from "../lib/core/kb.js";
import {
  PACK_SCHEMA,
  buildPack,
  mergePack,
  readPackFile,
  renderPack,
  writePackFile,
} from "../lib/core/pack.js";
import { LAYOUT, appendJsonl, at } from "../lib/core/store.js";

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autonomy-pack-"));
  return dir;
}

function seed(root, { anchors = [], kb = null, pending = [] } = {}) {
  for (const anchor of anchors) {
    appendJsonl(anchorFile(root, anchor.domain ?? "general"), anchor);
  }
  if (kb) writeShard(root, kb.domain, kb.shard);
  for (const row of pending) appendJsonl(at(root, LAYOUT.pending), row);
}

const A1 = {
  id: "A-001",
  domain: "dsh",
  title: "槽位 label 必须是函数",
  fact: "label 传字符串会让整份菜单失效。",
  kind: "trap",
  confidence: "verified",
  triggers: ["label", "侧栏"],
  links: ["A-002"],
  falsify: "若传字符串菜单仍正常，则此结论错",
};
const A2 = {
  id: "A-002",
  domain: "dsh",
  title: "main 槽 key 用包名",
  fact: "main 槽 key 取包名，避免多插件互撞。",
  kind: "fact",
  confidence: "verified",
  triggers: ["main", "key"],
  links: [],
  falsify: "若 key 用别的值也唯一，则此结论错",
};

test("打包：收锚点、知识库、教训聚合；纯读不写状态", () => {
  const root = sandbox();
  seed(root, {
    anchors: [A1, A2],
    kb: { domain: "dsh", shard: { index: "入口在 lib/index.js", mechanism: "三槽注册", constraint: "", open: "" } },
    pending: [
      { id: "H-1", tool: "ops_bash", status: "refuted", signals: ["word:Error:"], resolution: { at: "2026-11-29T10:00:00Z", evidence: "输出正文里的 Error 字样" } },
      { id: "H-2", tool: "ops_bash", status: "refuted", signals: ["word:Error:"], resolution: { at: "2026-11-29T11:00:00Z", evidence: "同上" } },
      { id: "H-3", tool: "edit", status: "open", signals: ["isError:FS_EDIT_NOT_FOUND"] },
    ],
  });
  const before = fs.readFileSync(anchorFile(root, "dsh"), "utf8");

  const pack = buildPack(root, { now: "2026-11-29T12:00:00Z" });
  assert.equal(pack.schema, PACK_SCHEMA);
  assert.equal(pack.counts.anchors, 2);
  assert.equal(pack.kb.length, 1);
  assert.equal(pack.kb[0].mechanism.length, 1);
  assert.equal(pack.kb[0].constraint.length, 0, "空段要收成空数组，不要塞「（空）」进去");
  assert.equal(pack.lessons.length, 1, "同一个 tool+signal 的两条要并成一组");
  assert.equal(pack.lessons[0].count, 2);
  assert.equal(pack.lessons[0].lastAt, "2026-11-29T11:00:00Z");
  assert.equal(fs.readFileSync(anchorFile(root, "dsh"), "utf8"), before, "打包不许改状态文件");
});

test("导入：ID 重分配、links 重映射，指不到的进 linksDangling", () => {
  const src = sandbox();
  seed(src, { anchors: [A1, A2] });
  const pack = buildPack(src);

  const dst = sandbox();
  seed(dst, {
    anchors: [{ ...A1, id: "A-007", title: "另一条完全不同的锚点", fact: "占位", triggers: ["x"], links: [] }],
  });
  const report = mergePack(dst, pack, { dryRun: false });
  assert.equal(report.anchors.added, 2);

  const merged = loadAnchors(dst);
  const titles = merged.map((row) => row.title).sort();
  assert.deepEqual(titles, ["main 槽 key 用包名", "槽位 label 必须是函数", "另一条完全不同的锚点"].sort());

  const imported = merged.find((row) => row.title === "槽位 label 必须是函数");
  assert.equal(imported.id, "A-008", "本机已有 A-007，新锚点必须往后排");
  assert.equal(imported.originId, "A-001", "原 ID 要留着以便追溯");
  assert.deepEqual(imported.links, ["A-009"], "包内 A-002 要映射成本机的新号");
  assert.equal(merged.find((row) => row.title === "main 槽 key 用包名").linksDangling, undefined);
});

test("导入：包内互指的链接映射不了时如实记账，不假装连上", () => {
  const src = sandbox();
  seed(src, { anchors: [{ ...A1, links: ["A-999"] }] });
  const pack = buildPack(src);
  const dst = sandbox();
  const report = mergePack(dst, pack, { dryRun: false });
  assert.equal(report.danglingLinks, 1);
  const imported = loadAnchors(dst)[0];
  assert.deepEqual(imported.links, []);
  assert.deepEqual(imported.linksDangling, ["A-999"]);
});

test("导入幂等：同一个包导两次，第二次一条都不新增", () => {
  const src = sandbox();
  seed(src, { anchors: [A1, A2], kb: { domain: "dsh", shard: { index: "i", mechanism: "m", constraint: "c", open: "o" } } });
  const pack = buildPack(src);
  const dst = sandbox();
  const first = mergePack(dst, pack, { dryRun: false });
  assert.equal(first.anchors.added, 2);
  assert.equal(first.kb.added, 4);
  const second = mergePack(dst, pack, { dryRun: false });
  assert.equal(second.anchors.added, 0, "重复导入必须 0 新增");
  assert.equal(second.kb.added, 0);
  assert.equal(second.anchors.conflicts.length, 0, "同 title 同 fact 是纯重复，不该报冲突");
  assert.equal(loadAnchors(dst).length, 2);
});

test("导入冲突：同 title 不同 fact 不动本地，只报给人看", () => {
  const src = sandbox();
  seed(src, { anchors: [{ ...A1, fact: "新机器的结论" }] });
  const pack = buildPack(src);
  const dst = sandbox();
  seed(dst, { anchors: [{ ...A1, id: "A-001", fact: "本机原来的结论" }] });
  const report = mergePack(dst, pack, { dryRun: false });
  assert.equal(report.anchors.added, 0);
  assert.equal(report.anchors.conflicts.length, 1);
  assert.equal(report.anchors.conflicts[0].localId, "A-001");
  assert.match(loadAnchors(dst)[0].fact, /本机原来的结论/, "本地版本不许被覆盖");
});

test("导入默认干跑：只算不写", () => {
  const src = sandbox();
  seed(src, { anchors: [A1] });
  const pack = buildPack(src);
  const dst = sandbox();
  const report = mergePack(dst, pack);
  assert.equal(report.dryRun, true);
  assert.equal(report.anchors.added, 1);
  assert.equal(loadAnchors(dst).length, 0, "干跑一个字节都不许写");
});

test("读包：schema 不符就拒绝，不做尽量解析", () => {
  const dir = sandbox();
  const file = path.join(dir, "bad.json");
  fs.writeFileSync(file, JSON.stringify({ schema: "dsh-autonomy/pack@99", anchors: [], kb: [] }), "utf8");
  assert.throws(() => readPackFile(file), /schema 不匹配/u);

  fs.writeFileSync(file, "{ not json", "utf8");
  assert.throws(() => readPackFile(file), /不是合法的 JSON/u);

  fs.writeFileSync(file, JSON.stringify({ schema: PACK_SCHEMA, anchors: {} }), "utf8");
  assert.throws(() => readPackFile(file), /结构损坏/u);
});

test("写盘与回读：字节数与计数对得上", () => {
  const src = sandbox();
  seed(src, { anchors: [A1] });
  const pack = buildPack(src);
  const file = path.join(sandbox(), "pack.json");
  const written = writePackFile(pack, file);
  assert.ok(written.bytes > 100);
  const back = readPackFile(file);
  assert.equal(back.counts.anchors, 1);
  assert.equal(renderPack(back).split("\n")[0], `memory pack · ${PACK_SCHEMA}`);
  assert.match(renderPack(back), /锚点 1 条/u);
});

test("回归：writeShard 收到字符串时不许按字符拆成单字", () => {
  const root = sandbox();
  writeShard(root, "trap", { index: "入口在 lib/index.js", mechanism: "", constraint: "", open: "" });
  const back = readShard(root, "trap");
  assert.deepEqual(back.index, ["入口在 lib/index.js"], "一次传进来的整段就是一条，不是十六个单字");
  const raw = fs.readFileSync(path.join(root, LAYOUT.kb, "trap.md"), "utf8");
  const bullets = raw.split("\n").filter((line) => line.startsWith("- ") && line !== "- （空）");
  assert.equal(bullets.length, 1, `落盘只该有一条条目，实际 ${bullets.length} 条：${JSON.stringify(bullets.slice(0, 4))}`);
});

test("回归：合并时空段占位符不许长成真实条目", () => {
  const src = sandbox();
  seed(src, { kb: { domain: "dsh", shard: { index: [], mechanism: "唯一的机制", constraint: [], open: [] } } });
  const pack = buildPack(src);
  const dst = sandbox();
  mergePack(dst, pack, { dryRun: false });
  mergePack(dst, pack, { dryRun: false });
  const raw = fs.readFileSync(path.join(dst, LAYOUT.kb, "dsh.md"), "utf8");
  assert.ok(!raw.includes("（空）\n- （空）"), raw);
  assert.equal(readShard(dst, "dsh").mechanism.length, 1);
});
