// 第 36 轮守卫：归档必须能被读到 —— 钉死「只写不读」的反面。
//
// 为什么要有它（2026-12-02 实测）：
//   `.state` 里 gates.jsonl 活动 4042 行、归档 12496 行；evidence-ledger 活动 4018 行、归档 2449 行。
//   轮转把前段搬进归档是为了**有界增长**，可全仓 grep 之后发现 **lib/ 与 bin/ 零处读归档文件**，
//   而 store.js（rotateJsonl）、gate.js（compactPending）、index.js（runMaintenance）三处注释
//   都写着「归档不是删除：仍然可查、可追溯」—— 承诺是真的，代码是假的。
//   后果不是「多占点磁盘」，而是**统计口径与真实历史不符**：
//   面板与 CLI 报的闸门条数、证据条数都只算活动窗口，
//   归档里那 12496 条闸门记录在账面上等于不存在。
//
// 守六条线：
//   ① 两种历史命名都要能读到（`<file>.jsonl.archive.jsonl` 与 `<file>.archive.jsonl`）；
//   ② 归档统计（条数 / 字节 / 首尾 ts）要准，且不做 JSON 解析（面板每 5 秒轮询一次）；
//   ③ 归档文件自己也要有上限，超了要裁剪，并且**记录丢了多少**（静默丢弃等于账本骗人）；
//   ④ lib/ 与 bin/ 必须真的读归档（防回到「只写不读」）；
//   ⑤ CLI 的 archive 子命令要能真的跑出来；
//   ⑥ 面板必须说清「归档不在上面的数字里」，并给出查询入口。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { archivePathsFor, archiveStats, readArchive } from "../lib/core/archive.js";
import { trimArchiveUnlocked } from "../lib/core/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = path.join(ROOT, ".test-tmp", "archive-reachability");

function stateDir(name) {
  const dir = path.join(TMP, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeRows(file, rows) {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function row(i) {
  return {
    ts: `2026-12-02T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
    kind: "level",
    level: "L1",
    tool: "ops_bash",
    outcome: "ok",
  };
}

test("① 两种历史命名都要被认出来（rotateJsonl 的 .jsonl.archive.jsonl 与 compactPending 的 .archive.jsonl）", () => {
  const dir = stateDir("names");
  writeRows(path.join(dir, "gates.jsonl.archive.jsonl"), [row(1)]);
  writeRows(path.join(dir, "pending.archive.jsonl"), [row(2)]);
  assert.equal(archivePathsFor(dir, "gates.jsonl").length, 1, "gates 的 .jsonl.archive.jsonl 必须被找到");
  assert.equal(archivePathsFor(dir, "pending.jsonl").length, 1, "pending 的 .archive.jsonl 必须被找到");
  assert.equal(readArchive(dir, "gates.jsonl").rows.length, 1);
  assert.equal(readArchive(dir, "pending.jsonl").rows.length, 1);
});

test("② 归档统计给条数、字节与时间范围，而且不解析 JSON（坏行也不能让统计崩）", () => {
  const dir = stateDir("stats");
  const rows = [row(1), row(2), row(3)];
  const file = path.join(dir, "gates.jsonl.archive.jsonl");
  writeRows(file, rows);
  const stats = archiveStats(dir, "gates.jsonl");
  assert.equal(stats.rows, 3);
  assert.equal(stats.first, rows[0].ts);
  assert.equal(stats.last, rows[2].ts);
  assert.ok(stats.bytes > 0, "字节数要报出来");
  assert.equal(stats.files.length, 1);
  fs.appendFileSync(file, "{ 这不是 JSON\n", "utf8");
  const after = archiveStats(dir, "gates.jsonl");
  assert.equal(after.rows, 4, "坏行也是磁盘上真实存在的一行，统计不能因此崩掉");
});

test("③ 归档文件自己也要有上限：超了要裁剪，并且记录丢了多少", () => {
  const dir = stateDir("trim");
  const file = path.join(dir, "gates.jsonl.archive.jsonl");
  writeRows(file, Array.from({ length: 50 }, (_, i) => row(i)));
  const res = trimArchiveUnlocked(file, 20);
  assert.equal(res.kept, 20, "裁剪后只留 keep 行");
  assert.equal(res.trimmed, 30, "丢掉的条数必须被记录 —— 静默丢弃等于账本骗人");
  const left = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  assert.equal(left.length, 20);
});

test("④ lib/ 与 bin/ 必须真的读归档 —— 防回到「只写不读」", () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) files.push(p);
    }
  };
  walk(path.join(ROOT, "lib"));
  files.push(path.join(ROOT, "bin", "autonomy.mjs"));
  const readers = files.filter((f) => /readArchive|archiveStats|archivePathsFor/.test(fs.readFileSync(f, "utf8")));
  assert.ok(readers.length >= 2, `必须有 lib 与 bin 两侧都读归档，实际只有 ${readers.length} 个文件`);
  assert.ok(readers.some((f) => f.includes(path.join("bin", "autonomy.mjs"))), "CLI 必须读归档");
  assert.ok(readers.some((f) => f.includes(path.join("lib", "core"))), "lib/core 必须读归档");
});

test("⑤ CLI 的 archive 子命令能跑出来（真的可查，不是注释里的说法）", () => {
  const dir = stateDir("cli");
  writeRows(path.join(dir, "gates.jsonl.archive.jsonl"), [row(1), row(2)]);
  const out = execFileSync(
    process.execPath,
    [path.join(ROOT, "bin", "autonomy.mjs"), "archive", "gates", "--json", "--state", dir],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.gates.totalRows, 2, "CLI 必须报出归档里有多少条");
  assert.equal(parsed.gates.rows.length, 2);
});

test("⑥ 面板必须说清归档不在活动窗口的数字里，并给出查询入口", () => {
  const text = fs.readFileSync(path.join(ROOT, "lib", "client.js"), "utf8");
  assert.ok(/archive all/.test(text), "面板页脚必须给出归档查询命令");
  assert.ok(/archivedRows/.test(text), "面板必须显示归档条数");
  const stateSrc = fs.readFileSync(path.join(ROOT, "lib", "core", "state.js"), "utf8");
  assert.ok(/archiveStats/.test(stateSrc), "buildState 必须带归档统计");
});
