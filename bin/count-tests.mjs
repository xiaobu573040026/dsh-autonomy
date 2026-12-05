#!/usr/bin/env node
// count-tests.mjs —— 把「有多少测试 / 多少工具」这件事从人脑里搬到脚本里。
//
// 为什么需要它（2026-12-01，第 26 轮）：
//   README 里写着「CLI 17 个用例」「客户端 22 个用例」「运行跨度 5 个用例」
//   「全部十六步」，实测是 18 / 27 / 7 / 36 —— 全过期。
//   design.md 里还有一长串同类数字，合计写 623，实际加起来 1015。
//   这已经是「写死的数字必然过期」的第三次了（A-118 标题写死模块数、
//   第 12 轮保真度四个出口、第 25 轮数据新鲜度）。
//
// 第 27 轮补的那一半（同一个病）：
//   上面这些数字都带 `.test.mjs` 后缀，所以被统计到了。但同目录下还有三个
//   **自制 harness**（没有 .test 后缀、或不用 node:test 写法），它们的条数
//   从来没人管：smoke-installed.mjs（README 写「25 条断言」是手写的）、
//   fuzz-state.test.mjs（写 28，实跑 28 ✓）、panel-behavior.test.mjs（写 42，实跑 43 ✗）。
//   再往上还有一层：README 自相矛盾 —— 一处写「外加 10 个工具」，
//   另一处的标题写「11 个工具速查」，而 lib/tools.js 里实测 11 个。
//   只要数字是手写的，它就会漂；所以口径必须由脚本自己算，文档只负责引用。
//
// 所以：
//   node bin/count-tests.mjs            打印当前统计
//   node bin/count-tests.mjs --check     只校验：文档与实测不一致就退出码 1（进 verify 链）
//   node bin/count-tests.mjs --fix       就地更新 README.md / docs/design.md / docs/test-counts.md
//   node bin/count-tests.mjs --scenarios  真跑一遍场景脚本（约 106 秒），更新场景断言数
//
// 口径（写在文件里，免得以后有人以为随机数）：
//   - node:test 风格的测试文件：顶层 `test(` 的个数（node --test 的运行时 tests 数与它一致）
//   - 自制 harness 风格的测试文件（check/checkThrows）：**真跑一遍数 [PASS]**，
//     静态数 check( 出现次数会多算（fuzz-state 静态 33、实跑 28；panel-behavior 静态 42、实跑 43）
//   - 场景脚本（test/scenarios/s*.mjs）：断言数要真跑才知道（约 106 秒），不在静态统计里
//   - verify 步数：package.json scripts.verify 按 ` && ` 切开的段数
//   - 导出数：docs/api.md 头部写的个数（由 bin/api-report.mjs 生成）
//   - 工具数：lib/tools.js 里注册的 autonomy_* 个数（README 与 design.md 都用它）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = process.argv.includes("--fix");
const CHECK = process.argv.includes("--check");
const SCENARIOS = process.argv.includes("--scenarios");

const MARK_START = "<!-- count-tests:start -->";
const MARK_END = "<!-- count-tests:end -->";
const STEPS_MARK_START = "<!-- count-tests:steps:start -->";
const STEPS_MARK_END = "<!-- count-tests:steps:end -->";

/**
 * 是不是 node:test 风格？
 *
 * 判据用「文件里有没有从 node:test 导入」，而不是维护一份文件名单 ——
 * 名单会漏（新增测试文件忘了登记，统计就悄悄少一个），这正是本脚本要消灭的那类病。
 */
export function usesNodeTest(src) {
  return /from\s+["']node:test["']/.test(src);
}

/** 统计一个 node:test 风格测试文件的用例数。 */
export function countCases(file) {
  const src = fs.readFileSync(file, "utf8");
  if (!usesNodeTest(src)) return null;
  return (src.match(/^test\(/gm) ?? []).length;
}

/**
 * 真跑一个自制 harness，数出它实际执行了多少条断言。
 *
 * 为什么要真跑（2026-12-01）：
 *   静态数 check( 出现次数会**多算** —— 循环里的 check 一次调用记好几十条。
 *   实测：fuzz-state 静态 33、实跑 28；panel-behavior 静态 42、实跑 43。
 *   数错了比不数更糟，所以宁可慢一点也要真跑（这三个脚本加起来约 3 秒）。
 *
 * 跑不起来（比如真 profile 不在）时 cases 为 null —— 那是「本机没条件」，
 * 不是「这个文件没有断言」，两者绝不能混。
 */
export function runHarness(file) {
  const out = spawnSync(process.execPath, [file], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const text = `${out.stdout ?? ""}\n${out.stderr ?? ""}`;
  const passes = (text.match(/^\s*\[PASS\]/gm) ?? []).length;
  if (passes === 0) {
    // 没跑出任何一条通过 —— 要么脚本没跑，要么一启动就炸。
    // cases=null 并把原因带出去，不把 0 当成「零条断言」写进文档。
    return { cases: null, passes: 0, status: out.status, reason: text.slice(0, 400) };
  }
  return { cases: passes, passes, status: out.status, reason: null };
}

function verifySteps() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  return String(pkg.scripts?.verify ?? "").split(" && ").filter(Boolean).length;
}

/** verify 链的每一步（按 package.json scripts.verify 切分）。 */
export function verifyStepList() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  return String(pkg.scripts?.verify ?? "")
    .split(" && ")
    .filter(Boolean);
}

function exportCount() {
  const api = fs.readFileSync(path.join(ROOT, "docs", "api.md"), "utf8");
  const m = api.match(/导出\s*(\d+)\s*个/);
  return m ? Number(m[1]) : null;
}

/**
 * 插件注册了几个工具？
 *
 * 判据是 lib/tools.js 里 `name: "autonomy_xxx"` 的个数 —— 那是真正被
 * ctx.tools.register 登记的名字（11 个）。别处 README 写「10 个工具」、
 * design.md 写「8 个工具」（那是历史事故叙述，保留），当前规模只认这里。
 */
export function toolCount() {
  const src = fs.readFileSync(path.join(ROOT, "lib", "tools.js"), "utf8");
  return (src.match(/name: "autonomy_[a-z_]+"/g) ?? []).length;
}

/** test 目录下的测试文件（不含 scenarios/ 与 fixtures/）。 */
function testFiles() {
  const dir = path.join(ROOT, "test");
  return fs
    .readdirSync(dir)
    // 认 test/ 根下的所有 *.mjs：既有 node:test 型（*.test.mjs），也有真跑型 harness
    // （smoke-installed.mjs，25 条 [PASS]）。数据模块不在这里 —— 第 50 轮起放在
    // test/fixtures/（它只是变异体表，不是测试；留在根目录会被算成「一个测试文件」，
    // 远端复核正是这么发现「文档 63 / 实际 62」的）。
    .filter((f) => f.endsWith(".mjs"))
    .sort();
}

export function collect() {
  const dir = path.join(ROOT, "test");
  const rows = [];
  const unknown = [];
  for (const f of testFiles()) {
    const full = path.join(dir, f);
    const src = fs.readFileSync(full, "utf8");
    if (usesNodeTest(src)) {
      const n = countCases(full);
      if (n !== null) rows.push({ file: f, cases: n, kind: "静态" });
      continue;
    }
    // 自制 harness：真跑一遍数 [PASS]。
    const result = runHarness(full);
    if (result.cases === null) {
      unknown.push({ file: f, reason: result.reason ?? `退出码 ${result.status}` });
      continue;
    }
    rows.push({ file: f, cases: result.cases, kind: "实跑" });
  }
  const scenarioDir = path.join(dir, "scenarios");
  const scenarios = fs
    .readdirSync(scenarioDir)
    .filter((f) => /^s\d+-.*\.mjs$/.test(f))
    .sort();
  return {
    rows,
    unknown,
    scenarios: scenarios.length,
    total: rows.reduce((s, r) => s + r.cases, 0),
    steps: verifySteps(),
    exports: exportCount(),
    tools: toolCount(),
  };
}

/**
 * 真跑一次场景脚本，数出每个场景的断言数。
 *
 * 为什么必须真跑：场景里的断言写在循环里（同一行 check() 被调用多次），
 * 静态数 `check(` 出现次数会少算（s1 静态 26、实跑 38）。数错了比不数更糟，
 * 所以这里老老实实跑一遍（约 106 秒）。
 *
 * 走的是 run-all.mjs（场景脚本导出 run()，单跑一个文件什么也不输出）。
 */
export function runScenarios() {
  const runner = path.join(ROOT, "test", "scenarios", "run-all.mjs");
  const out = spawnSync(process.execPath, [runner], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const text = `${out.stdout ?? ""}\n${out.stderr ?? ""}`;

  // run-all 每个场景结束打印一行「→ N/M 通过」，M 就是该场景的断言数。
  const rows = [];
  for (const m of text.matchAll(/→\s*(\d+)\/(\d+)\s*通过/g)) {
    rows.push({ cases: Number(m[2]), passes: Number(m[1]) });
  }
  const passes = (text.match(/^\s*\[PASS\]/gm) ?? []).length;
  if (passes === 0) {
    throw new Error(
      `场景没跑出任何 [PASS]（退出码 ${out.status}）——先看它的输出，` +
        `别把 0 当成「没有断言」写进文档。\n${text.slice(0, 2000)}`,
    );
  }
  if (rows.length === 0) {
    throw new Error(
      `场景跑通了，但没解析出「→ N/M 通过」的汇总行（退出码 ${out.status}）——` +
        `解析口径坏了，别把空数组当 0 写进文档。\n${text.slice(-2000)}`,
    );
  }
  return { text, rows, passes };
}

/** 读 docs/test-counts.md 里已存的上次实跑场景数（没有就空数组）。 */
function storedScenarioRows() {
  const file = path.join(ROOT, "docs", "test-counts.md");
  if (!fs.existsSync(file)) return [];
  const src = fs.readFileSync(file, "utf8");
  const rows = [];
  for (const m of src.matchAll(/\|\s*`test\/scenarios\/([\w.-]+)`\s*\|\s*(\d+)\s*\|/g)) {
    rows.push({ file: m[1], cases: Number(m[2]) });
  }
  return rows;
}

/** 生成「规模统计」正文（design.md 标记块与 test-counts.md 共用同一份口径）。 */
export function renderSummary(data, scenarioRows) {
  const lines = [];
  lines.push(`- 测试文件：**${data.rows.length}** 个，用例合计 **${data.total}** 条`);
  if (scenarioRows.length > 0) {
    const sum = scenarioRows.reduce((s, r) => s + r.cases, 0);
    lines.push(
      `- 端到端场景脚本：**${data.scenarios}** 个，实跑断言合计 **${sum}** 条` +
        `（场景数由 \`node bin/count-tests.mjs --scenarios\` 真跑得出）`,
    );
  } else {
    lines.push(
      `- 端到端场景脚本：**${data.scenarios}** 个（断言数要真跑才知道：` +
        `\`node bin/count-tests.mjs --scenarios\`）`,
    );
  }
  lines.push(`- \`npm run verify\` 链：**${data.steps}** 步`);
  lines.push(`- 插件注册的工具：**${data.tools}** 个（由 \`lib/tools.js\` 实读得出）`);
  if (data.exports !== null) {
    lines.push(`- 导出：**${data.exports}** 个（由 \`bin/api-report.mjs\` 生成）`);
  }
  if (data.unknown.length > 0) {
    lines.push(
      `- 本机跑不起来、没纳入统计：**${data.unknown.length}** 个（` +
        `${data.unknown.map((u) => `\`${u.file}\``).join("、")} —— 那是环境问题，不是不存在）`,
    );
  }
  lines.push("");
  lines.push("> 这段数字是脚本生成的，不要手改。改了会在下一次 `count-tests.mjs --fix` 时被覆盖，");
  lines.push("> 而 `--check` 会在 verify 链里把不一致变成红灯。");
  return lines.join("\n");
}

/** 生成用例明细表。 */
export function renderTable(data) {
  const lines = [];
  lines.push("| 测试文件 | 用例数 | 口径 |");
  lines.push("| --- | --- | --- |");
  for (const r of data.rows) lines.push(`| \`test/${r.file}\` | ${r.cases} | ${r.kind} |`);
  lines.push(`| **合计（不含场景脚本）** | **${data.total}** | |`);
  return lines.join("\n");
}

/**
 * 从一行文档里读出「它说这个文件有多少条断言」。
 *
 * 一行里可能有好几个数字（工具数、类别数、断言数），所以按优先级取：
 *   ①「N 条断言」  ②「N 个用例」  ③「N 条」（但排除「N 条断言」）
 * 「N 个工具」是规模描述不是断言数，不参与。
 */
export function claimIn(line) {
  const m = line.match(/#.*?(?:(\d+)\s*条断言|(\d+)\s*个用例|(\d+)\s*条(?!\s*断言))/);
  if (!m) return null;
  return Number(m[1] ?? m[2] ?? m[3]);
}

/** 从一行文档里读出它提到的是哪个测试文件。 */
export function fileIn(line) {
  const m = line.match(/test\/([\w.-]+\.mjs)\b/);
  return m ? m[1] : null;
}

/**
 * 找出 README 里所有「某文件有 N 条断言」的行，做成对照表。
 * 返回 [{ file, claimed, line }]。
 */
export function readmeClaims(src) {
  const out = [];
  for (const line of src.split("\n")) {
    const file = fileIn(line);
    if (!file) continue;
    const claimed = claimIn(line);
    if (claimed === null) continue;
    out.push({ file, claimed, line });
  }
  return out;
}

/**
 * README 正文里「N 个工具 × M 类垃圾参数」形态的 N（当前规模口径）。
 *
 * 为什么单独抽成纯函数：fixReadme ④ 会改这个 N，checkDocs 也必须用同一个
 * 判据 check 它，否则 fix/check 不对称 —— --fix 改对了 --check 也发现不了
 * 被人手改回旧值。守卫测试直接 import 本函数做变异自检，防止判据被手删。
 * 「8 个工具注册失败只 warn」是历史事故叙述（不是 × 形态），刻意不纳入。
 */
export function toolCountXClaims(src) {
  return [...String(src).matchAll(/(\d+)\s*个工具\s*×/g)].map((m) => Number(m[1]));
}

/** 把 README 命令表里的断言数按实测更新。 */
function fixReadme(data, scenarioRows) {
  const file = path.join(ROOT, "README.md");
  let src = fs.readFileSync(file, "utf8");
  const counts = new Map(data.rows.map((r) => [r.file, r.cases]));
  let changed = 0;

  // ① 每个测试文件的断言数。
  src = src.split("\n").map((line) => {
    const f = fileIn(line);
    if (!f) return line;
    const actual = counts.get(f);
    if (actual === undefined) return line;
    const claimed = claimIn(line);
    if (claimed === null || claimed === actual) return line;
    changed += 1;
    return line.replace(
      /(\d+)(\s*条断言|\s*个用例|\s*条(?!\s*断言))/,
      (all, num, tail) => (Number(num) === actual ? all : `${actual}${tail}`),
    );
  }).join("\n");

  // ② verify 步数。
  src = src.replace(/全部\s*(?:[一二三四五六七八九十百零两]+|\d+)\s*步/g, () => {
    changed += 1;
    return `全部 ${data.steps} 步`;
  });

  // ③ 导出数。
  if (data.exports !== null) {
    src = src.replace(/(\d+)\s*个导出/g, (all, num) => {
      if (Number(num) === data.exports) return all;
      changed += 1;
      return `${data.exports} 个导出`;
    });
  }

  // ④ 工具数（当前规模；历史事故叙述里的旧数由 design.md 保留）。
  src = src.replace(/(外加\s*)(\d+)(\s*个工具)/g, (all, pre, num, tail) => {
    if (Number(num) === data.tools) return all;
    changed += 1;
    return `${pre}${data.tools}${tail}`;
  });
  src = src.replace(/(##\s*)(\d+)(\s*个工具速查)/g, (all, pre, num, tail) => {
    if (Number(num) === data.tools) return all;
    changed += 1;
    return `${pre}${data.tools}${tail}`;
  });
  // 「N 个工具 × M 类垃圾参数」里的 N 也是当前规模。
  src = src.replace(/(\d+)(\s*个工具\s*×)/g, (all, num, tail) => {
    if (Number(num) === data.tools) return all;
    changed += 1;
    return `${data.tools}${tail}`;
  });

  // ⑤ 场景总断言数（实跑得出，存在 docs/test-counts.md 里）。
  if (scenarioRows.length > 0) {
    const sum = scenarioRows.reduce((s, r) => s + r.cases, 0);
    src = src.replace(
      /(node test\/scenarios\/run-all\.mjs[^\n]*?)(\d+)(\s*条断言)/g,
      (all, head, num, tail) => {
        if (Number(num) === sum) return all;
        changed += 1;
        return `${head}${sum}${tail}`;
      },
    );
  }

  // ⑥ 场景清单里每个场景的断言数（`- **s1（37）**：…`）。
  //    这批数字以前没人管，s1 写 37（实跑 38）、s3 写 38（实跑 43）、s7 写 59（实跑 62）。
  if (scenarioRows.length > 0) {
    const byIndex = new Map();
    for (const r of scenarioRows) {
      const m = r.file.match(/^s(\d+)-/);
      if (m) byIndex.set(m[1], r.cases);
    }
    src = src.replace(/(\*\*s(\d+)（)(\d+)(）)/g, (all, head, idx, num, tail) => {
      const actual = byIndex.get(idx);
      if (actual === undefined || Number(num) === actual) return all;
      changed += 1;
      return `${head}${actual}${tail}`;
    });
  }

  fs.writeFileSync(file, src, "utf8");
  return changed;
}

/**
 * 同步 design.md 场景表里的「断言数」列。
 *
 * 那一列以前也是手写的（37/35/38/…），现在实跑一次就把它换成真的。
 * 场景行格式：`| \`s1-xxx.mjs\` | 描述 | 37 | 关键断言 |`
 */
function fixScenarioTable(src, scenarioRows) {
  if (scenarioRows.length === 0) return src;
  const byName = new Map(scenarioRows.map((r) => [r.file, r.cases]));
  return src.replace(
    /(\|\s*`scenarios?\/)?(`s\d+-[\w.-]+\.mjs`\s*\|[^|]*\|\s*)(\d+)(\s*\|)/g,
    (all, _pre, head, num, tail) => {
      const name = head.match(/`([^`]+)`/)[1];
      const actual = byName.get(name);
      if (actual === undefined || Number(num) === actual) return all;
      return `${head}${actual}${tail}`;
    },
  );
}

/** 同步 docs/design.md 标记块里的规模统计。 */
function fixDesign(data, scenarioRows) {
  const file = path.join(ROOT, "docs", "design.md");
  if (!fs.existsSync(file)) return 0;
  let src = fs.readFileSync(file, "utf8");
  const start = src.indexOf(MARK_START);
  const end = src.indexOf(MARK_END);
  if (start < 0 || end < 0 || end < start) return 0;
  const body = `${MARK_START}\n${renderSummary(data, scenarioRows)}\n${MARK_END}`;
  let next = src.slice(0, start) + body + src.slice(end + MARK_END.length);
  next = fixScenarioTable(next, scenarioRows);

  // verify 链的步骤清单：同样不许手写。
  const sStart = next.indexOf(STEPS_MARK_START);
  const sEnd = next.indexOf(STEPS_MARK_END);
  if (sStart >= 0 && sEnd > sStart) {
    const stepLines = verifyStepList()
      .map((s, i) => `${i + 1}. \`${s}\``)
      .join("\n");
    const stepBody = `${STEPS_MARK_START}\n${stepLines}\n${STEPS_MARK_END}`;
    next = next.slice(0, sStart) + stepBody + next.slice(sEnd + STEPS_MARK_END.length);
  }

  if (next === src) return 0;
  fs.writeFileSync(file, next, "utf8");
  return 1;
}

/** 生成 docs/test-counts.md。 */
function fixCountsDoc(data, scenarioRows) {
  const file = path.join(ROOT, "docs", "test-counts.md");
  const parts = [
    "# 测试规模（由脚本生成，不要手改）",
    "",
    "这份表是 `node bin/count-tests.mjs --fix` 生成的。",
    "手改会在下一次生成时被覆盖；数字过期请改脚本的统计口径，或改测试本身。",
    "",
    renderSummary(data, scenarioRows),
    "",
    renderTable(data),
    "",
  ];
  if (scenarioRows.length > 0) {
    parts.push("| 场景脚本 | 实跑断言数 |");
    parts.push("| --- | --- |");
    for (const r of scenarioRows) {
      parts.push(`| \`test/scenarios/${r.file}\` | ${r.cases} |`);
    }
    parts.push(`| **场景合计** | **${scenarioRows.reduce((s, r) => s + r.cases, 0)}** |`);
    parts.push("");
  }
  fs.writeFileSync(file, parts.join("\n"), "utf8");
  return file;
}

/**
 * 校验：文档里的数字与实测一致吗？
 *
 * 返回不一致的描述列表（空数组 = 一致）。
 * 进 verify 链用——文档数字过期时让它红，而不是等到有人读文档时才发现。
 */
export function checkDocs(data) {
  const problems = [];
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const counts = new Map(data.rows.map((r) => [r.file, r.cases]));

  // ① README 里每个测试文件的断言数。
  for (const c of readmeClaims(readme)) {
    const actual = counts.get(c.file);
    if (actual === undefined) continue; // 不在统计范围（例如场景脚本），不判
    if (actual !== c.claimed) {
      problems.push(`README: ${c.file} 写 ${c.claimed}，实际 ${actual}`);
    }
  }

  // ② verify 步数。
  const claims = [...readme.matchAll(/全部\s*([一二三四五六七八九十百零两]+|\d+)\s*步/g)].map(
    (m) => m[1],
  );
  const cn = {
    十六: 16,
    二十: 20,
    二十四: 24,
    二十六: 26,
    三十: 30,
    三十三: 33,
    三十四: 34,
    三十五: 35,
    三十六: 36,
    三十七: 37,
    三十八: 38,
    三十九: 39,
  };
  for (const claim of claims) {
    const num = /^\d+$/.test(claim) ? Number(claim) : cn[claim];
    if (num === undefined) {
      problems.push(`README: 「全部 ${claim} 步」认不出这个数字`);
      continue;
    }
    if (num !== data.steps) {
      problems.push(`README: 说 verify 有 ${num} 步，实际 ${data.steps} 步`);
    }
  }

  // ③ 导出数。
  if (data.exports !== null) {
    for (const m of readme.matchAll(/(\d+)\s*个导出/g)) {
      if (Number(m[1]) !== data.exports) {
        problems.push(`README: 说 ${m[1]} 个导出，实际 ${data.exports} 个`);
      }
    }
  }

  // ④ 工具数（当前规模口径）。
  for (const m of readme.matchAll(/外加\s*(\d+)\s*个工具/g)) {
    if (Number(m[1]) !== data.tools) {
      problems.push(`README: 说「外加 ${m[1]} 个工具」，实际 ${data.tools} 个`);
    }
  }
  for (const m of readme.matchAll(/##\s*(\d+)\s*个工具速查/g)) {
    if (Number(m[1]) !== data.tools) {
      problems.push(`README: 标题写「${m[1]} 个工具速查」，实际 ${data.tools} 个`);
    }
  }
  // fixReadme ④ 会改「N 个工具 × M 类垃圾参数」里的 N，checkDocs 以前不 check 它 ——
  // fix/check 不对称：--fix 改完 --check 也发现不了被人手改回旧值。这里补齐。
  // 注意「8 个工具注册失败只 warn」是历史事故叙述，不是当前规模，刻意不纳入判据。
  for (const n of toolCountXClaims(readme)) {
    if (n !== data.tools) {
      problems.push(`README: 「${n} 个工具 ×」与实际 ${data.tools} 个不一致`);
    }
  }

  // ⑤ 场景清单里每个场景的断言数（README 的 `- **s1（37）**：` 与 design.md 场景表第 3 列）。
  //    这批数字以前没人管：s1 写 37（实跑 38）、s3 写 38（实跑 43）、s7 写 59（实跑 62）。
  const scenarioRows = storedScenarioRows();
  if (scenarioRows.length > 0) {
    const byIndex = new Map();
    for (const r of scenarioRows) {
      const m = r.file.match(/^s(\d+)-/);
      if (m) byIndex.set(m[1], r.cases);
    }
    for (const m of readme.matchAll(/\*\*s(\d+)（(\d+)）/g)) {
      const actual = byIndex.get(m[1]);
      if (actual !== undefined && Number(m[2]) !== actual) {
        problems.push(`README: 场景 s${m[1]} 写 ${m[2]} 条断言，实际 ${actual} 条`);
      }
    }
    const designFile = path.join(ROOT, "docs", "design.md");
    if (fs.existsSync(designFile)) {
      const design = fs.readFileSync(designFile, "utf8");
      for (const m of design.matchAll(/\|\s*`(s\d+-[\w.-]+\.mjs)`\s*\|[^|]*\|\s*(\d+)\s*\|/g)) {
        const actual = scenarioRows.find((r) => r.file === m[1])?.cases;
        if (actual !== undefined && Number(m[2]) !== actual) {
          problems.push(`docs/design.md: 场景 ${m[1]} 写 ${m[2]} 条断言，实际 ${actual} 条`);
        }
      }
    }
  }

  // ⑥ design.md 的标记块必须与实测一致。
  const designFile = path.join(ROOT, "docs", "design.md");
  if (fs.existsSync(designFile)) {
    const design = fs.readFileSync(designFile, "utf8");
    const start = design.indexOf(MARK_START);
    const end = design.indexOf(MARK_END);
    if (start < 0 || end < 0) {
      problems.push("docs/design.md: 缺少 count-tests 标记块（规模统计不再手写）");
    } else {
      const block = design.slice(start, end);
      const expect = renderSummary(data, storedScenarioRows());
      if (block.replace(MARK_START, "").trim() !== expect.trim()) {
        problems.push("docs/design.md: 标记块里的规模统计与实测不一致（跑 count-tests.mjs --fix）");
      }
    }

    // verify 步骤清单块必须与 package.json 一致。
    const sStart = design.indexOf(STEPS_MARK_START);
    const sEnd = design.indexOf(STEPS_MARK_END);
    if (sStart < 0 || sEnd < 0) {
      problems.push("docs/design.md: 缺少 count-tests:steps 标记块（verify 链不再手写）");
    } else {
      const stepLines = verifyStepList()
        .map((s, i) => `${i + 1}. \`${s}\``)
        .join("\n");
      const block = design.slice(sStart, sEnd).replace(STEPS_MARK_START, "").trim();
      if (block !== stepLines) {
        problems.push("docs/design.md: verify 步骤清单与 package.json 不一致（跑 count-tests.mjs --fix）");
      }
    }
  }

  return problems;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const data = collect();
  let scenarioRows = storedScenarioRows();

  if (SCENARIOS) {
    console.log("真跑场景脚本（约 102 秒）…");
    const result = runScenarios();
    // run-all 按 s1…s8 顺序打印「→ N/M 通过」，与文件名的数字顺序一致。
    const files = fs
      .readdirSync(path.join(ROOT, "test", "scenarios"))
      .filter((f) => /^s\d+-.*\.mjs$/.test(f))
      .sort();
    if (result.rows.length !== files.length) {
      throw new Error(
        `场景数对不上：run-all 报了 ${result.rows.length} 个汇总，目录里有 ${files.length} 个场景脚本`,
      );
    }
    scenarioRows = result.rows.map((r, i) => ({ file: files[i], cases: r.cases }));
    console.log(
      `场景实跑完成：${scenarioRows.length} 个，共 ${scenarioRows.reduce((s, r) => s + r.cases, 0)} 条断言`,
    );
  }

  if (FIX) {
    const n = fixReadme(data, scenarioRows);
    fixDesign(data, scenarioRows);
    const f = fixCountsDoc(data, scenarioRows);
    console.log(`已更新 README.md（${n} 处数字）、docs/design.md 标记块与 ${path.relative(ROOT, f)}`);
  }

  if (CHECK) {
    const problems = checkDocs(data);
    if (problems.length > 0) {
      console.error("文档里的数字过期了：");
      for (const p of problems) console.error(`  - ${p}`);
      console.error("跑 node bin/count-tests.mjs --fix 更新（或改测试本身）。");
      process.exitCode = 1;
    } else {
      console.log(
        `文档数字一致：${data.rows.length} 个测试文件 / ${data.total} 条用例 / verify ${data.steps} 步` +
          ` / ${data.tools} 个工具` +
          (data.exports !== null ? ` / ${data.exports} 个导出` : ""),
      );
    }
  }

  console.log(renderSummary(data, scenarioRows));
}
