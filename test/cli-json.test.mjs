/**
 * 第 29 轮：CLI 的「机器可读」承诺必须兑现，而且口径要写在脸上。
 *
 * 起因：帮助里写着「--json 机器可读输出」，实测 19 个命令里 9 个不给 JSON
 * （kpi / kb / pinned / panel / dir / resolve / mark-evidence / import / export / pack）。
 * 脚本作者按帮助写 `kpi --json`，拿到的是一句中文句子 —— 于是要么解析句子，
 * 要么当成静默失败。承诺存在但兑现不了，比没有承诺更坏。
 *
 * 另外锁两件事：
 *   1) 口径必须写在脸上（面板的未决假设是全库，autonomy_state 默认是本会话）。
 *   2) 只读命令不许顺手改状态目录（pinned --json 不得写 PINNED.md）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildState } from "../lib/core/state.js";
import { writeAnchor } from "../lib/core/anchors.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(PKG_ROOT, "bin", "autonomy.mjs");
const BIN_SRC = fs.readFileSync(BIN, "utf8");
const CLIENT_SRC = fs.readFileSync(path.join(PKG_ROOT, "lib", "client.js"), "utf8");
const TOOLS_SRC = fs.readFileSync(path.join(PKG_ROOT, "lib", "tools.js"), "utf8");

/** 只读命令：这些必须支持 --json（USAGE 里也是这么承诺的）。 */
const READ_ONLY_COMMANDS = [
  "status", "anchors", "pending", "uptime", "report", "audit", "selfaudit",
  "review", "triage", "tools", "kpi", "kb", "pinned", "panel", "dir",
];

function makeState() {
  const dir = path.join(PKG_ROOT, ".test-tmp", `clijson-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(dir, "kb"), { recursive: true });
  return dir;
}

const stateDir = makeState();
test.after(() => {
  // 只删自己的唯一目录，不删整个 .test-tmp 根 —— 并发测试文件会互相删。
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function runJson(args) {
  const stdout = execFileSync(process.execPath, [BIN, ...args, "--json", "--state", stateDir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  // 直接让 JSON.parse 说话：null 也是合法 JSON（空库时 tools.json 不存在，
  // 给 null 是如实的 —— 读不到就说读不到）。
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`${args.join(" ")} --json 输出的不是 JSON（前 80 字）：${stdout.slice(0, 80)}`);
  }
}

test("每个只读命令的 --json 都能被 JSON.parse 吃下", () => {
  for (const command of READ_ONLY_COMMANDS) {
    const value = runJson([command]);
    // 空库时 tools.json 不存在，给 null 是如实的（读不到就说读不到）；
    // 但绝不能是 undefined —— 那说明命令根本没走到输出那一步。
    assert.notEqual(value, undefined, `${command} --json 什么都没给`);
  }
});

test("kpi --json 给的是原始字段，不是渲染后的中文句子", () => {
  const kpi = runJson(["kpi"]);
  assert.ok("fidelity" in kpi, "缺 fidelity");
  assert.ok("fidelityLoose" in kpi, "缺 fidelityLoose（宽口径对照）");
  assert.ok("unpinnableTotal" in kpi, "缺 unpinnableTotal");
  assert.ok(kpi.coverage && "claimedButWeak" in kpi.coverage, "缺 coverage.claimedButWeak");
  // 空库时 fidelity 是 null（0/0 不能算 0% 也不能算 100%）。
  if (kpi.unpinnableTotal > 0) {
    assert.equal(typeof kpi.fidelity, "number");
    assert.equal(typeof kpi.fidelityLoose, "number");
  } else {
    assert.equal(kpi.fidelity, null, "空库的 fidelity 必须是 null，不是 0");
  }
  assert.ok(!("结论保真度" in kpi), "JSON 里混进了渲染文本");
});

test("kb --json 带域与分片内容", () => {
  const kb = runJson(["kb"]);
  assert.ok(Array.isArray(kb.domains), "缺 domains");
  assert.ok(kb.shards && typeof kb.shards === "object", "缺 shards");
});

test("pinned --json 不写状态目录（只读命令不许顺手改东西）", () => {
  const pinnedPath = path.join(stateDir, "kb", "PINNED.md");
  const before = fs.existsSync(pinnedPath) ? fs.statSync(pinnedPath).mtimeMs : 0;
  runJson(["pinned"]);
  const after = fs.existsSync(pinnedPath) ? fs.statSync(pinnedPath).mtimeMs : 0;
  assert.equal(after, before, `pinned --json 改了 PINNED.md（${before} → ${after}）`);
});

test("USAGE 里承诺支持 --json 的命令，都真的能出 JSON", () => {
  const usage = /--json\s+机器可读输出。([\s\S]*?)\n\n/.exec(BIN_SRC);
  assert.ok(usage, "USAGE 里找不到 --json 说明");
  const listed = [...usage[1].matchAll(/\b(status|anchors|pending|uptime|report|audit|selfaudit|review|triage|tools|kpi|kb|pinned|panel|dir)\b/g)]
    .map((m) => m[1]);
  const unique = [...new Set(listed)];
  assert.ok(unique.length >= READ_ONLY_COMMANDS.length, `USAGE 只列了 ${unique.length} 个：${unique.join(" ")}`);
  for (const command of unique) {
    const value = runJson([command]);
    assert.ok(value !== undefined, `${command} 明明在 USAGE 里，却给不出 JSON`);
  }
});

test("CLI 的 kpi 与面板读的是同一个数（A-DSH98：一个系统对一个问题只有一个答案）", () => {
  // 造一条锚点（库里还没有别的锚点，这一条允许没有 links —— 孤立锚点等于没有锚点，
  // 但空库里的第一条必须能写出来，否则测试永远起不了步）。
  writeAnchor(stateDir, {
    id: "A-CLIJSON-1",
    title: "CLI 与面板同数",
    fact: "CLI kpi --json 的 fidelity 必须等于 buildState 出来的 kpi.fidelity。",
    triggers: ["CLI", "面板", "保真度"],
    links: [],
    falsify: "如果两边算出不同的 fidelity，说明有人各算了一遍。",
  }, { allowFirstWithoutLinks: true });
  const fromCli = runJson(["kpi"]);
  const fromPanel = buildState(stateDir, {}).kpi;
  assert.equal(fromCli.fidelity, fromPanel.fidelity);
  assert.equal(fromCli.unpinnableTotal, fromPanel.unpinnableTotal);
  assert.equal(fromCli.coverage.claimedButWeak, fromPanel.coverage.claimedButWeak);
});

test("面板的未决假设是全库口径，面板上必须写明（口径不明等于数字骗人）", () => {
  assert.ok(
    CLIENT_SRC.includes("未决假设 ${pendingCount}（全部会话）"),
    "面板徽章没有标明未决假设是全库口径",
  );
  assert.ok(
    CLIENT_SRC.includes("· 全部会话"),
    "面板卡片没有标明口径",
  );
  assert.ok(
    !TOOLS_SRC.includes("面板上写的数字必须是「会拦我的数字」"),
    "autonomy_state 的注释还在说面板写的是本会话 —— 与实现相反",
  );
});

test("工具描述不许写死项数或工具数（写死的数字必然过期）", () => {
  assert.ok(!/工具面：\d+ 个工具/.test(TOOLS_SRC), "tools.js 顶部又写死了工具个数");
  assert.ok(!/\d+ 项检查/.test(TOOLS_SRC), "autonomy_audit 描述里又写死了检查项数");
});
