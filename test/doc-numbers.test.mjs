// 第 26 轮审查：文档里写死的数字，是不是又过期了？
//
// 事故现场（2026-12-01 10:0x）：README 里写着「CLI 17 个用例」「客户端 22 个用例」
// 「运行跨度 5 个用例」「全部十六步」，实测分别是 18 / 27 / 7 / 36 —— 全部过期。
// design.md 里还有一长串同类数字，合计写 623，实际加起来 1015。
//
// 这已经是同一类事故第三次了（A-118 标题写死模块数、第 12 轮保真度四个出口、
// 第 25 轮数据新鲜度），所以这次不手改数字，而是把「文档里的数字必须是真的」
// 做成断言：数字对不上时测试红，逼迫更新的人同时更新文档。
//
// 做法：README 的命令表里每个 `node --test test/X.test.mjs ... # ..., N 个用例`
// 都必须与 X 文件里实际注册的用例数一致。用例数的口径是「顶层 test( 出现次数」
// （node --test 的运行时 tests 数与它一致；fuzz-state 与 panel-behavior 不用
// node:test 的写法，不参与这条断言）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { toolCountXClaims, collect, checkDocs } from "../bin/count-tests.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");

// 这两个文件不是 node:test 顶层 test( 写法，正则数不出用例数，不参与断言。
const NOT_NODE_TEST_STYLE = new Set(["fuzz-state.test.mjs", "panel-behavior.test.mjs"]);

function countTopLevelTests(file) {
  const src = fs.readFileSync(file, "utf8");
  // 只数行首的 test( —— 嵌套在函数里的 test( 不算顶层用例。
  return (src.match(/^test\(/gm) ?? []).length;
}

test("README 命令表里写的用例数必须是真的（写死的数字会过期）", () => {
  const readme = fs.readFileSync(path.join(pkgRoot, "README.md"), "utf8");
  const lines = readme.split("\n");
  const wrong = [];

  for (const line of lines) {
    // 形如： node --test test/cli.test.mjs       # CLI，17 个用例
    const m = line.match(/node --test (test\/[\w.-]+\.test\.mjs)\b[^#]*#.*?(\d+)\s*个用例/);
    if (!m) continue;
    const [, rel, claimed] = m;
    const name = path.basename(rel);
    if (NOT_NODE_TEST_STYLE.has(name)) continue;
    const file = path.join(pkgRoot, rel);
    assert.ok(fs.existsSync(file), `README 提到 ${rel}，但文件不存在`);
    const actual = countTopLevelTests(file);
    if (actual !== Number(claimed)) {
      wrong.push(`${name}: README 写 ${claimed}，实际 ${actual}`);
    }
  }

  assert.deepEqual(wrong, [], `文档里的用例数过期了：\n${wrong.join("\n")}`);
});

test("README 里写的 verify 步数必须等于 package.json 里的实际步数", () => {
  const readme = fs.readFileSync(path.join(pkgRoot, "README.md"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  const steps = String(pkg.scripts?.verify ?? "").split(" && ").filter(Boolean).length;

  // README 里凡是写「全部 N 步」的地方，N 必须等于实际步数。
  const claims = [...readme.matchAll(/全部\s*([一二三四五六七八九十百零两]+|\d+)\s*步/g)].map((m) => m[1]);
  for (const claim of claims) {
    const cn = { 十六: 16, 二十: 20, 二十四: 24, 二十六: 26, 三十: 30, 三十三: 33, 三十四: 34, 三十五: 35, 三十六: 36, 三十七: 37, 三十八: 38, 三十九: 39 };
    const num = /^\d+$/.test(claim) ? Number(claim) : cn[claim];
    assert.ok(num !== undefined, `README 写了「全部 ${claim} 步」，认不出这个数字`);
    assert.equal(
      num,
      steps,
      `README 说 verify 有 ${num} 步，实际 ${steps} 步（数字写死必然过期，改文档或改链）`,
    );
  }
});

test("docs/design.md 不许再手写规模数字（数字由脚本生成，写死必然过期）", () => {
  // 以前这里抽查「合计 **623 条断言**」与分项之和的差，结果撞上无关数字误报，
  // 而真正的问题（各分项本身都过期）一个都没抓到。
  //
  // 现在换做法：design.md 里的规模统计改成脚本生成的标记块，
  // 手写就是不允许 —— 数字过期的问题从「谁去查」变成「根本写不进去」。
  const design = fs.readFileSync(path.join(pkgRoot, "docs", "design.md"), "utf8");

  assert.ok(
    design.includes("<!-- count-tests:start -->") && design.includes("<!-- count-tests:end -->"),
    "design.md 缺少 count-tests 标记块：规模统计必须由 bin/count-tests.mjs 生成",
  );
  assert.ok(
    design.includes("<!-- count-tests:steps:start -->") &&
      design.includes("<!-- count-tests:steps:end -->"),
    "design.md 缺少 count-tests:steps 标记块：verify 链清单必须由脚本生成",
  );

  // 旧的「合计 **N 条断言**」这种写法不许再出现。
  const stale = [...design.matchAll(/\*\*(\d+)\s*条断言\*\*/g)].map((m) => m[1]);
  assert.deepEqual(
    stale,
    [],
    `design.md 里还有手写的「**N 条断言**」：${stale.join(", ")}（改用 count-tests 标记块）`,
  );

  // verify 链的步数也不许手写。
  const staleSteps = [...design.matchAll(/\*\*(\d+)\s*步\*\*/g)].map((m) => Number(m[1]));
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  const actual = String(pkg.scripts?.verify ?? "").split(" && ").filter(Boolean).length;
  for (const claimed of staleSteps) {
    assert.equal(
      claimed,
      actual,
      `design.md 里写「**${claimed} 步**」，实际 verify 链 ${actual} 步（改用 count-tests:steps 标记块）`,
    );
  }
});

test("count-tests 的 fix/check 对称：「N 个工具 ×」必须被 checkDocs 抓到（变异自检）", () => {
  // 第 48 轮事故：fixReadme ④ 会改 README 里「11 个工具 × 9 类垃圾参数」的 11，
  // 但 checkDocs 只 check 了「外加 N 个工具」和「## N 个工具速查」——把手改回
  // 旧值 99 后 --check 依然绿。这里做行为级变异：真改 README → 调 checkDocs →
  // 必须报错 → finally 恢复。只钉源码字符串会重蹈第 38/40 轮「注释骗判据」的覆辙。
  const readmeFile = path.join(pkgRoot, "README.md");
  const original = fs.readFileSync(readmeFile, "utf8");
  const data = collect();

  assert.deepEqual(checkDocs(data), [], "基线就应该一致（否则先修文档）");
  const claims = toolCountXClaims(original);
  assert.ok(claims.length >= 1, "README 里应当存在「N 个工具 ×」形态，否则这条守卫失去样本");

  try {
    const mutated = original.replace(/(\d+)(\s*个工具\s*×)/, (all, num, tail) => `99${tail}`);
    assert.notEqual(mutated, original, "变异没命中：替换正则失效了");
    fs.writeFileSync(readmeFile, mutated, "utf8");
    const problems = checkDocs(data);
    assert.ok(
      problems.some((p) => p.includes("个工具 ×") && p.includes("99")),
      `把 README 改成「99 个工具 ×」后 checkDocs 没报错：${JSON.stringify(problems)}`,
    );
  } finally {
    fs.writeFileSync(readmeFile, original, "utf8");
  }
  assert.equal(fs.readFileSync(readmeFile, "utf8"), original, "变异测试必须还原 README");
});

test("count-tests 的全局校验必须通过（README / design.md 里的数字与实测一致）", () => {
  // 口径只有一份（bin/count-tests.mjs），这里跑它自己的 --check，
  // 免得测试文件和脚本各写一套判断、两套判断各自漂移。
  const out = spawnSync(
    process.execPath,
    [path.join(pkgRoot, "bin", "count-tests.mjs"), "--check"],
    { cwd: pkgRoot, encoding: "utf8" },
  );
  assert.equal(
    out.status,
    0,
    `bin/count-tests.mjs --check 没过：\n${out.stdout ?? ""}\n${out.stderr ?? ""}`,
  );
});
