/**
 * CLI 的可执行验证。
 *
 * 为什么单独测 CLI：工具层的测试全部走假宿主，验证的是"钩子被正确调用"；
 * CLI 走的是"另一条进程、另一条模块解析路径"，它能抓到工具测试永远看不到的东西
 * —— 例如 dirSize 返回的是 `{bytes, files}` 而不是数字（CLI 第一版就把它当数字，
 * 打出 `体积 NaN KB`）。空状态冒烟也会掩盖排版与空值处理问题。
 *
 * 临时状态目录放在包内 .test-tmp/，跑完删除：产物不许落到项目外。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { recordFailure } from "../lib/core/gate.js";
import { anchorFile, writeAnchor } from "../lib/core/anchors.js";
import { mutateJsonl } from "../lib/core/store.js";
import { setObjective } from "../lib/core/driver.js";
import { observeToolCall, observeToolResult, flushCatalog } from "../lib/core/catalog.js";
import { OUTCOME } from "../lib/core/judge.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(PKG_ROOT, "bin", "autonomy.mjs");

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
}

function makeState() {
  const dir = path.join(PKG_ROOT, ".test-tmp", `cli-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(dir, "kb"), { recursive: true });
  return dir;
}

const stateDir = makeState();
test.after(() => {
  // 只删自己的唯一目录，不删整个 .test-tmp 根 —— node --test 各文件并发跑，
  // 删根会把别的测试文件正在写的目录一起删掉（Windows 上表现成 ENOTEMPTY）。
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// 造一批真实数据：一条锚点、一条未决假设、一个目标、一次工具观测。
const anchor = writeAnchor(
  stateDir,
  {
    title: "两笔 store 的顺序约束",
    fact: "__rb_erase_augmented 必须先写 offset 0x8 再写 offset 0x0，顺序反了就撞只读页",
    triggers: ["rb_erase", "顺序约束"],
    links: [],
    falsify: "若任意顺序都不崩，这条约束就是假的",
    kind: "trap",
    confidence: "probable",
    domain: "kernel",
  },
  { allowFirstWithoutLinks: true },
);

recordFailure(stateDir, {
  execution: { name: "pwsh", arguments: { command: "cat /proc/key" } },
  outcome: OUTCOME.ALL_ZERO,
  signals: ["all-zero"],
  text: "0000000000000000",
});

const objective = setObjective(stateDir, {
  title: "把自主学习插件跑通",
  nextStep: "重启宿主验证",
  acceptance: "三场景 + 冒烟全绿",
});

observeToolCall(stateDir, { name: "fastboot", arguments: { args: ["flash", "boot"] }, callId: "c1" });
observeToolResult(stateDir, { name: "fastboot", callId: "c1" }, OUTCOME.ERROR, ["exit-1"]);
// 第 37 轮起，工具统计的写盘是节流的（内存是真源，每 20 次或每 5 秒落盘一次）。
// CLI 是**另一个进程**，它读的是磁盘 ⇒ 这里必须显式 flush，否则 CLI 读到的是旧账本。
flushCatalog(stateDir, { force: true });

test("status：有数据时不打 NaN，且各段都在", () => {
  const out = run(["--state", stateDir, "status"]);
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!out.stdout.includes("NaN"), "输出里出现了 NaN —— 说明某个字段被当数字用了");
  assert.match(out.stdout, /状态目录/);
  assert.match(out.stdout, /闸门\s+开/);
  assert.match(out.stdout, new RegExp(objective.title));
  assert.match(out.stdout, /锚点\s+1 条/);
  assert.match(out.stdout, /H-001/);
  assert.match(out.stdout, /结论保真度/);
  assert.match(out.stdout, /fastboot/);
});

test("status --json：可解析且与磁盘一致", () => {
  const out = run(["--state", stateDir, "status", "--json"]);
  assert.equal(out.code, 0, out.stderr);
  const data = JSON.parse(out.stdout);
  assert.equal(data.anchorCount, 1);
  assert.equal(data.pending.length, 1);
  assert.equal(data.objectives.length, 1);
  assert.equal(data.pending[0].id, "H-001");
  assert.equal(data.stateRoot, stateDir);
});

test("pending：保留原始输出片段（假象的证据不能被吞掉）", () => {
  const out = run(["--state", stateDir, "pending"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /0000000000000000/);
  assert.match(out.stdout, /换 ≥3 个不同样本/);
});

test("anchors：显示触发词、关联、反证条件", () => {
  const out = run(["--state", stateDir, "anchors"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /rb_erase/);
  assert.match(out.stdout, /反证：若任意顺序都不崩/);
});

test("anchors render：输出 Markdown 视图", () => {
  const out = run(["--state", stateDir, "anchors", "render"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /两笔 store 的顺序约束/);
});

test("resolve：证据够就关闭，并回显证据", () => {
  const out = run(["--state", stateDir, "resolve", "H-001", "refuted", "第 2 个样本换 skb 通道成功，见 test/cli:1"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /已关闭 H-001：refuted/);
  assert.match(out.stdout, /第 2 个样本换 skb 通道成功/);
});

test("resolve：证据太短必须失败，且退出码非 0", () => {
  const out = run(["--state", stateDir, "resolve", "H-001", "refuted", "够了吗"]);
  assert.notEqual(out.code, 0);
  assert.match(out.stderr, /必须给出 evidence/);
});

test("resolve --evidence：选项名不许混进证据文本", () => {
  // 真实踩过：旧版把 --evidence 当位置参数，证据落盘成 "--evidence 工具名写错…"，
  // 看账本时还以为是解析出错。两种写法必须得到同一份证据。
  const own = makeState(); // 独立的临时库：不能借用全局 stateDir（那条 H-001 已被前面的用例关掉）
  recordFailure(own, {
    execution: { name: "pwsh", arguments: { command: "cat /proc/key" } },
    outcome: OUTCOME.ALL_ZERO,
    signals: ["all-zero"],
    text: "0000000000000000",
  });
  const out = run([
    "--state", own, "resolve", "H-001", "refuted",
    "--evidence", "第 3 个样本同样通过，说明上次只是工具名写错",
  ]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /已关闭 H-001/, out.stdout);
  assert.doesNotMatch(out.stdout, /--evidence/, `证据里不该出现选项名：${out.stdout}`);
  assert.match(out.stdout, /第 3 个样本同样通过/, out.stdout);
});

test("resolve：重复关闭被拒", () => {
  // 这里测的是「已关闭不得重复关闭」，与 verdict 的证据门槛无关：
  // 用 refuted（不要求 6 样本）才能走到状态检查；用 confirmed 会先被第 46 轮的
  // 证据强度门槛拦下，测不到本意。
  const out = run(["--state", stateDir, "resolve", "H-001", "refuted", "同一份证据再来一次也不代表可以关两次"]);
  assert.notEqual(out.code, 0);
  assert.match(out.stderr, /已关闭/);
});

test("未知命令：退出码 2 并给用法", () => {
  const out = run(["--state", stateDir, "nonsense"]);
  assert.equal(out.code, 2);
  assert.match(out.stderr, /不认识的命令/);
});

test("dir：体积是数字不是 NaN", () => {
  const out = run(["--state", stateDir, "dir"]);
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!out.stdout.includes("NaN"));
  assert.match(out.stdout, /个文件/);
});

// 这两个命令是回归高发区：renderPinned 返回 {count,total,text} 而不是字符串，
// 一旦有人把它直接喂给 stdout.write，会静默打出 [object Object] 而不报错。
test("pinned：输出的是约束正文，不是 [object Object]", () => {
  const out = run(["--state", stateDir, "pinned"]);
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!out.stdout.includes("[object Object]"), "renderPinned 的返回值被当成字符串用了");
  assert.ok(out.stdout.trim().length > 0, "pinned 输出为空");
});

test("kb：列出域或明确说没有，且不是 [object Object]", () => {
  const out = run(["--state", stateDir, "kb"]);
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!out.stdout.includes("[object Object]"));
  assert.match(out.stdout, /知识库域|知识库还没有域/);
});

test("空状态目录也能跑（不能因为没数据就崩）", () => {
  const empty = makeState();
  const out = run(["--state", empty, "status"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /还没有|没有未决假设|结论保真度/);
});

/**
 * --out 的存在理由（实测，不是推测）：
 * `node bin/autonomy.mjs status --json > out.json` 在 PowerShell 里写出来的文件前 8 字节是
 * `ff fe 7b 00` —— UTF-16LE + BOM。CLI 自己的 stdout 是干净的 UTF-8（34938 字节 = 17468 字符 × 2），
 * 转码发生在 PowerShell 的 `>` 上。后果是「CLI → 文件 → 另一个程序读」这条链路在 Windows 上静默产出
 * 不可解析的文件，而 nobody 会想到去查字节序。
 * 所以这里断言的是**字节**，不是字符串：字符串断言在两边都被 node 解码过，根本看不见 BOM。
 */
test("--out 写出的文件是 UTF-8 无 BOM，下游能直接 JSON.parse", () => {
  const state = makeState();
  const target = path.join(state, "out.json");
  const out = run(["--state", state, "status", "--json", "--out", target]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /已写入/, "stdout 应给一行落盘确认，而不是把内容重复打一遍");

  const buf = fs.readFileSync(target);
  assert.ok(buf.length > 0, "写出来的文件是空的");
  assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "不许带 UTF-8 BOM");
  assert.notDeepEqual([...buf.subarray(0, 2)], [0xff, 0xfe], "不许是 UTF-16LE（PowerShell 的 > 就是这么写的）");
  assert.equal(buf[0], 0x7b, `首个字节应当是 {（0x7b），实际是 0x${buf[0].toString(16)}`);

  const parsed = JSON.parse(buf.toString("utf8"));
  assert.ok(parsed.stateRoot, "解析出来应当带 stateRoot");
  assert.equal(path.resolve(parsed.stateRoot), path.resolve(state), "stateRoot 应当是本次指定的目录");

  fs.rmSync(state, { recursive: true, force: true });
});

test("--out 与 stdout 的内容一致（不是各写各的）", () => {
  const state = makeState();
  const plain = run(["--state", state, "pending", "--json"]);
  const target = path.join(state, "pending.json.out");
  const written = run(["--state", state, "pending", "--json", "--out", target]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(written.code, 0, written.stderr);
  const fromFile = fs.readFileSync(target, "utf8");
  assert.equal(fromFile, plain.stdout, "同一个命令，落盘内容必须和控制台输出逐字符相同");
  fs.rmSync(state, { recursive: true, force: true });
});

/**
 * `--out` 到不存在的嵌套目录（2026-11-29，第 9 轮审查）：
 * `node bin/autonomy.mjs anchors conflicts --json --out .test-tmp\conflicts.json` 失败，
 * 报 `写文件失败：… ENOENT: no such file or directory`。`.test-tmp/` 这类目录平时不存在，
 * 而用户自然会写这个路径 —— 把「目录没建」报成「写文件失败」，用户看到的是一次没有线索的失败。
 * 负对照在下面：路径**写得进**的前提是它真的被建出来了，而不是被忽略。
 */
test("--out 会在目录不存在时先建目录（ENOENT 不该说成写文件失败）", () => {
  const state = makeState();
  const target = path.join(state, "nested", "deeper", "status.json");
  assert.equal(fs.existsSync(path.dirname(target)), false, "前置：这个目录一开始不该存在");

  const out = run(["--state", state, "status", "--json", "--out", target]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /已写入/);
  assert.ok(fs.existsSync(target), "文件应当真的被写出来了");

  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(path.resolve(parsed.stateRoot), path.resolve(state));
  fs.rmSync(state, { recursive: true, force: true });
});

/**
 * `anchors conflicts` / `anchors orphans`（2026-11-29，第 9 轮审查）：
 * 这两条在 CLI 里原本完全不存在 —— 冲突检测只在 `autonomy_state` 里有，
 * 孤立锚点（无 links）根本没有任何入口能查。同一个问题三处入口各有各的答案，
 * 就是 A-DSH98 说的「可以有不同排版，不能有不同数字」。
 * 判据刻意不做成「输出里出现某几个字」：那只能证明打印了，不能证明算对了。
 * 这里造一对真冲突（同域、同触发词、事实不同）与一条真孤立锚点，再去数。
 */
test("anchors conflicts 与 orphans 报的是真算出来的东西（不是固定文案）", () => {
  const state = makeState();
  const mk = (id, title, fact, triggers, links, domain) =>
    writeAnchor(
      state,
      {
        id,
        kind: "fact",
        title,
        fact,
        triggers,
        falsify: `如果这条是错的会看到什么：${title} 不成立时的现象`,
        links,
        domain,
        confidence: "probable",
      },
      // 首锚点豁免（写入路径的门槛是「至少 1 条 links」，第一条无从关联）。
      // 工具层由 config.allowFirstAnchorWithoutLinks 决定，库层用同名选项。
      { allowFirstWithoutLinks: true },
    );

  // 先写孤儿候选：写入路径要求至少 1 条 links（首锚点豁免），所以 A-003 作为第一条
  // 可以 links 为空 —— 这正好模拟「导入的历史条目」那种来历（mdimport 带 skipLinkCheck）。
  // 后写的两条必须指向已存在的锚点，否则 writeAnchor 会拒（links 指向不存在的锚点）。
  mk("A-003", "恢复报告要写明下一步具体动作", "下一步写清楚到能直接执行。", ["汇报", "下一步"], [], "report");
  mk("A-001", "闸门在 hard 之后只拦同一条命令", "hard 之后换一条命令仍然放行。", ["闸门", "hard"], ["A-003"], "gate");
  mk("A-002", "闸门在 hard 之后整类工具都被拦", "hard 之后连只读工具也进不去。", ["闸门", "hard"], ["A-001"], "gate");

  const conflicts = run(["--state", state, "anchors", "conflicts", "--json"]);
  assert.equal(conflicts.code, 0, conflicts.stderr);
  const pairs = JSON.parse(conflicts.stdout);
  const pair = pairs.find((row) => [row.a, row.b].includes("A-001") && [row.a, row.b].includes("A-002"));
  assert.ok(pair, `应当报出 A-001 ↔ A-002 这一对，实际 ${JSON.stringify(pairs)}`);
  assert.ok(pair.score >= 0.5, `分值应当 ≥0.5，实际 ${pair.score}`);
  assert.ok((pair.shared ?? []).length > 0, "应当给出共享触发词作为依据");
  // 第 10 轮真缺陷：consistency() 返回 titles:[a,b]，CLI 文本曾读成 titleA/titleB，
  // 静默打印两个空行 —— 字段名对不上不报错，只会让输出悄悄缺东西（A-DSH95）。
  assert.deepEqual(pair.titles, ["闸门在 hard 之后只拦同一条命令", "闸门在 hard 之后整类工具都被拦"], "JSON 里要带两边标题");
  const conflictsText = run(["--state", state, "anchors", "conflicts"]);
  assert.equal(conflictsText.code, 0, conflictsText.stderr);
  assert.ok(conflictsText.stdout.includes("闸门在 hard 之后只拦同一条命令"), "文本输出要打印标题，不能是两个空行");
  assert.equal(
    pairs.some((row) => [row.a, row.b].includes("A-003")),
    false,
    "A-003 与谁都不共享触发词，不该出现在冲突里",
  );

  const orphans = run(["--state", state, "anchors", "orphans", "--json"]);
  assert.equal(orphans.code, 0, orphans.stderr);
  const report = JSON.parse(orphans.stdout);
  assert.equal(report.total, 3);
  assert.deepEqual(report.orphans.map((row) => row.id), ["A-003"], "只有 A-003 没有 links");

  fs.rmSync(state, { recursive: true, force: true });
});
