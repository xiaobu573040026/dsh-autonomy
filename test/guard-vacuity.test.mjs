// 守卫空洞率（metamorphic vacuity）：文本守卫自己也会撒谎。
//
// 诞生背景（2026-12-03，第 46 轮外部调研）：本项目大量守卫是「读源码 → 断言某字符串/结构在」。
// 这类守卫有一个致命失效模式：**把被测代码改坏，守卫依然绿**。历史上已经踩过两次同源事故 ——
//
//   第 38 轮：远端复核 42/43，唯一 FAIL 是把 store.js 注释里的一行旧代码当成实现（字符串判据被注释骗了）
//   第 40 轮：write-concurrency 第 8 条把注释里的旧写法 `fs.rmSync(file)` 当成实现在删目标
//
// 两次都是「字符串判据 ≠ 行为判据」。所以这里不做静态检查，而是**真的改坏代码再跑守卫**：
// 对每个变异体，把整包复制到临时目录、注入一处语义变异、跑对应守卫文件，
// 要求它必须变红。仍然绿 = 这个守卫是空洞的（vacuous），记为一条失败。
//
// 业界依据：变异测试（Jia & Harman 2010 的 mutation testing 综述）、Stryker 的 mutation score、
// 以及 SRE 的「熔断器必须在真实故障下断开」——「看起来有守卫」不是证据，「故障时它会响」才是。
import test from "node:test";
import { MUTANTS } from "./fixtures/vacuity-variants.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const WORK = path.join(ROOT, ".test-tmp", "vacuity");

/**
 * 跑嵌套子进程时必须剥掉的环境变量。
 * 实测（work/tmp/envprobe.test.mjs）：父进程是 `node --test` 时，子进程会继承 NODE_CHANNEL_FD，
 * 于是它把自己当成某个父进程的 IPC 子进程，退出码不走正常路径 —— 失败测试也返回 0。
 * 只清 NODE_TEST_CONTEXT 不够，必须把这几个一起删掉。
 */
const STRIP_ENV = ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE", "NODE_UNIQUE_ID"];

function cleanEnv(base = process.env) {
  const out = { ...base };
  for (const key of STRIP_ENV) delete out[key];
  return out;
}

/**
 * 变异体：每一处都是「本插件真实踩过、或明确禁止回退」的语义。
 * `from` 必须在被测文件中唯一出现 —— 否则变异不唯一，测出来的红/绿都不可信。
 */


function copyPackage(dst) {
  // maxRetries：Windows 上上一轮 verify 的句柄可能还没释放（与 release-atomicity 同一个坑）。
  // 若这里留下半成品目录，后面「未变异基线」会先红，整轮 MKR 判据就全废了（第 50 轮实测踩到）。
  fs.rmSync(dst, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(dst, { recursive: true });
  // 逐项拷贝，而不是 cpSync(ROOT, dst)：dst 在 ROOT 里面（.test-tmp），
  // cpSync 会判定「拷到自己的子目录」并拒绝（ERR_FS_CP_EINVAL）。
  const SKIP = new Set([".state", ".test-tmp", "node_modules", ".git"]);
  for (const entry of fs.readdirSync(ROOT)) {
    if (SKIP.has(entry)) continue;
    if (entry.endsWith(".zip") || entry.endsWith(".log")) continue;
    fs.cpSync(path.join(ROOT, entry), path.join(dst, entry), { recursive: true });
  }
}

function applyMutant(root, mutant) {
  const file = path.join(root, mutant.file);
  const src = fs.readFileSync(file, "utf8");
  const hits = src.split(mutant.from).length - 1;
  if (hits !== 1) throw new Error(`变异体 ${mutant.id} 的 from 在 ${mutant.file} 里出现 ${hits} 次，必须恰好 1 次`);
  fs.writeFileSync(file, src.replace(mutant.from, mutant.to), "utf8");
}

function runGuard(root, guardFile) {
  try {
    execFileSync(process.execPath, ["--test", guardFile], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120000,
      // 必须剥掉 IPC 通道变量，否则子进程把自己当 IPC 子进程，失败也返回 0（见 cleanEnv）。
      env: cleanEnv(),
    });
    return { passed: true, out: "" };
  } catch (error) {
    return { passed: false, out: String(error?.stdout ?? "") + String(error?.stderr ?? "") };
  }
}

test("变异体清单本身必须可应用（每处 from 在目标文件里唯一出现）", () => {
  for (const mutant of MUTANTS) {
    const src = fs.readFileSync(path.join(ROOT, mutant.file), "utf8");
    const hits = src.split(mutant.from).length - 1;
    assert.equal(hits, 1, `${mutant.id}：from 出现 ${hits} 次（要求恰好 1 次），改法已经跟不上源码了`);
  }
});

test("每个变异体都必须被对应守卫抓到（仍然绿 = 守卫是空洞的）", () => {
  const base = path.join(ROOT, ".test-tmp", "vacuity-base");
  copyPackage(base);
  // 先确认「未变异的副本」守卫是绿的 —— 否则红可能是环境问题，不是变异被抓到。
  const clean = runGuard(base, MUTANTS[0].guard);
  assert.ok(clean.passed, `未变异副本跑 ${MUTANTS[0].guard} 就失败了，后面所有「变红」都不可信：\n${clean.out.slice(-1200)}`);

  // 自检：这个「嵌套跑测试」的通道本身必须能变红，否则后面每一条「变绿」都是假绿。
  const probeDir = path.join(WORK, "probe");
  copyPackage(probeDir);
  fs.writeFileSync(
    path.join(probeDir, "test", "zz-probe.test.mjs"),
    "import test from \"node:test\";\ntest(\"probe\", () => { throw new Error(\"probe\"); });\n",
    "utf8",
  );
  const probe = runGuard(probeDir, "test/zz-probe.test.mjs");
  console.log(`  [PROBE] execPath=${process.execPath} passed=${probe.passed} outLen=${probe.out.length}`);
  // 这条自检比 MKR 本身更重要：通道坏了会给出「10/10 全绿」，看起来像守卫很好。
  assert.equal(
    probe.passed,
    false,
    "嵌套跑测试的通道本身失效了：故意抛错的探针测试竟然返回 0，后面所有「变绿」都不可信",
  );
  fs.rmSync(probeDir, { recursive: true, force: true });

  const vacant = [];
  const caught = [];
  for (const mutant of MUTANTS) {
    const dir = path.join(WORK, mutant.id);
    copyPackage(dir);
    applyMutant(dir, mutant);
    const result = runGuard(dir, mutant.guard);
    if (result.passed) {
      vacant.push(mutant.id);
      console.log(`  [VACUOUS] ${mutant.id} → ${mutant.guard} 仍然是绿的。${mutant.why}`);
      console.log(result.out.split(String.fromCharCode(10)).filter((l) => /^(✔|✖|ℹ (tests|pass|fail))/.test(l)).slice(0, 12).join(String.fromCharCode(10)));
    } else {
      caught.push(mutant.id);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(WORK, { recursive: true, force: true });

  const rate = MUTANTS.length === 0 ? 0 : vacant.length / MUTANTS.length;
  console.log(`  MKR = ${caught.length}/${MUTANTS.length}（空洞 ${vacant.length} 条，空洞率 ${(rate * 100).toFixed(1)}%）`);
  assert.deepEqual(vacant, [], `这些变异没被守卫发现，对应守卫是空的：${vacant.join(", ")}`);
});
