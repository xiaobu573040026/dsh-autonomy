// 覆盖守卫：test/ 下每个测试文件都必须真的被 verify 跑过。
//
// 事故背景（2026-11-30）：install.test.mjs（10 条）、legacy-migration.test.mjs（5 条）、
// triage.test.mjs（14 条）三个文件写好了、单独跑也全过，却始终不在 package.json 的
// verify 链里 —— verify 一直报 42/42 全绿，而这 29 条断言从来没被跑过一次。
// 「测试写了」和「测试在跑」是两件事，靠人记名单迟早会漏，所以把这件事本身做成断言。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));
const verify = String(pkg.scripts?.verify ?? "");

// 本文件自己不能计入期望（否则第一次加进来之前永远红）。
const SELF = "verify-coverage.test.mjs";

test("test/ 下每个 *.test.mjs 都出现在 verify 链里（写了不跑等于没写）", () => {
  const files = fs.readdirSync(here).filter((f) => f.endsWith(".test.mjs") && f !== SELF).sort();
  assert.ok(files.length >= 20, `测试文件数量异常（${files.length}），先确认目录没读错`);
  const missing = files.filter((f) => !verify.includes(`test/${f}`));
  assert.deepEqual(missing, [], `这些测试文件没被 verify 跑过：${missing.join("、")}`);
});

test("非 *.test.mjs 的场景脚本也必须挂进 verify", () => {
  for (const script of [
    "test/scenarios/run-all.mjs",
    "test/smoke-installed.mjs",
    "test/panel-behavior.test.mjs",
    "bin/api-report.mjs --check",
  ]) {
    assert.ok(verify.includes(script), `${script} 不在 verify 链里`);
  }
});

test("verify 链里没有重复步骤（重复跑只是浪费时间，还会掩盖顺序问题）", () => {
  const steps = verify.split(" && ").map((s) => s.trim()).filter(Boolean);
  const dup = steps.filter((s, i) => steps.indexOf(s) !== i);
  assert.deepEqual([...new Set(dup)], [], `重复步骤：${[...new Set(dup)].join("、")}`);
});

test("README 的命令表覆盖 CLI 的每个 case（新命令忘了写进文档，这里先红）", () => {
  const readme = fs.readFileSync(path.join(here, "..", "README.md"), "utf8");
  const cli = fs.readFileSync(path.join(here, "..", "bin", "autonomy.mjs"), "utf8");
  const cases = [...cli.matchAll(/case "([a-z]+)"/g)].map((m) => m[1]);
  assert.ok(cases.length >= 15, `CLI case 数异常（${cases.length}）`);
  const missing = [...new Set(cases)].filter(
    (name) => !readme.includes(`autonomy.mjs ${name}`) && !readme.includes("`" + name + "`")
  );
  assert.deepEqual(missing, [], `CLI 有但 README 没写的命令：${missing.join("、")}`);
});
