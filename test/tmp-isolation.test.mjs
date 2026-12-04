/**
 * 第 49 轮守卫：并发测试文件的 teardown 只许删自己的独占目录，不许删共享的 .test-tmp 根。
 * 触发事故：cli.test.mjs / cli-json.test.mjs 的 test.after 删整个 .test-tmp，
 * node --test 并发跑时把别的测试文件正在写的目录一起删掉，Windows 上表现成 ENOTEMPTY。
 * 判据对着真实源码表达式写，并先剥注释（第 38/40 轮「注释骗判据」教训）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

// 剥掉行注释与块注释，避免注释里的示例代码骗过判据。
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const SELF = path.basename(fileURLToPath(import.meta.url));
const testFiles = fs
  .readdirSync(TEST_DIR)
  .filter((f) => f.endsWith(".test.mjs") && f !== SELF) // 守卫自身含判据字面量，且它只读不删目录
  .map((f) => path.join(TEST_DIR, f));

test("并发测试的 teardown 不许删共享 .test-tmp 根（只能删自己的独占目录）", () => {
  const offenders = [];
  // 危险：rmSync 的第一个实参直接是 path.join(PKG_ROOT, ".test-tmp")
  //       —— 这是所有测试文件共用的根，删它会波及并发运行的其它文件。
  const dangerous = /rmSync\(\s*path\.join\(\s*PKG_ROOT\s*,\s*["']\.test-tmp["']\s*\)\s*,/;
  for (const file of testFiles) {
    const body = stripComments(fs.readFileSync(file, "utf8"));
    if (dangerous.test(body)) offenders.push(path.basename(file));
  }
  assert.deepEqual(
    offenders,
    [],
    `这些测试文件的 teardown 删了共享 .test-tmp 根，并发跑会互相删目录（ENOTEMPTY）：${offenders.join(", ")}`,
  );
});

test("守卫本身有约束力：喂进带删根语句的源码必须被拒绝", () => {
  const mutant = 'test.after(() => { fs.rmSync(path.join(PKG_ROOT, ".test-tmp"), { recursive: true, force: true }); });';
  const dangerous = /rmSync\(\s*path\.join\(\s*PKG_ROOT\s*,\s*["']\.test-tmp["']\s*\)\s*,/;
  assert.equal(dangerous.test(stripComments(mutant)), true, "变异体没被判据抓住 —— 守卫是空的");
  const safe = 'test.after(() => { fs.rmSync(stateDir, { recursive: true, force: true }); });';
  assert.equal(dangerous.test(stripComments(safe)), false, "安全写法被误判 —— 判据过宽");
});
