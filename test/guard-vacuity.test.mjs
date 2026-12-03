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
const MUTANTS = [
  {
    id: "no-fsync",
    why: "第 45 轮结论：不 fsync 就可能「名字是新的、内容是空的」。删掉 fsync 必须让耐久性守卫变红。",
    file: "lib/core/store.js",
    from: "fs.fsyncSync(fd);",
    to: "/* fs.fsyncSync(fd); -- vacuity mutant */",
    guard: "test/durability.test.mjs",
  },
  {
    id: "no-size-check",
    why: "落盘字节数校验删掉后，「写一半」会被当成成功。",
    file: "lib/core/store.js",
    from: "if (landed !== expectedBytes) {",
    to: "if (false && landed !== expectedBytes) {",
    guard: "test/durability.test.mjs",
  },
  {
    id: "weak-waspresent",
    why: "第 40 轮：wasPresent 退回只看 stamp，rename 空窗里账本会被读成 0 行。",
    file: "lib/core/store.js",
    from: "const wasPresent = stamp !== null || jsonlCache.has(file);",
    to: "const wasPresent = stamp !== null; // vacuity mutant",
    guard: "test/write-concurrency.test.mjs",
  },
  {
    id: "stamp-no-ctime-ino",
    why: "第 39 轮：版本戳少了 ctimeMs/ino，同毫秒同大小改写会读到旧内容。",
    file: "lib/core/store.js",
    from: "return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;",
    to: "return `${st.mtimeMs}:${st.size}`; // vacuity mutant",
    guard: "test/read-staleness.test.mjs",
  },
  {
    id: "catalog-cache-always-hit",
    why: "catalog 缓存恒命中 ⇒ 工具账本永远读到旧值，卫生守卫必须发现。",
    file: "lib/core/catalog.js",
    from: "if (meta.stamp === stamp) return cached;",
    to: "if (meta.stamp === stamp || true) return cached; // vacuity mutant",
    guard: "test/catalog-hygiene.test.mjs",
  },
  {
    id: "weak-confirmed-gate",
    why: "第 46 轮：3/n 门槛被打回 n=1，「只试一次就断言能力不存在」会重新通过。",
    file: "lib/core/gate.js",
    from: 'if (verdict === "confirmed" && closeSamples.length < 6) {',
    to: 'if (verdict === "confirmed" && closeSamples.length < 1) { // vacuity mutant',
    guard: "test/evidence-strength.test.mjs",
  },
  {
    id: "drop-supersede-from-whitelist",
    why: "第 46 轮：白名单漏掉 supersede 就又变成死代码 —— 声明与行为矛盾。",
    file: "lib/tools.js",
    from: 'autonomy_anchor: Object.freeze(["write", "merge", "list", "render", "refs", "supersede"]),',
    to: 'autonomy_anchor: Object.freeze(["write", "merge", "list", "render", "refs"]), // vacuity mutant',
    guard: "test/action-parity.test.mjs",
  },
  {
    id: "associate-superseded",
    why: "第 46 轮：associationsFor 不过滤 validUntil，被推翻的锚点会重新进候选。",
    file: "lib/core/anchors.js",
    from: "if (anchor.validUntil) continue;",
    to: "if (false && anchor.validUntil) continue; // vacuity mutant",
    guard: "test/merge-semantics.test.mjs",
  },
  {
    id: "durations-unbounded",
    why: "耗时样本不设上限 ⇒ tools.json 无界增长（正是第 37 轮那条写放大的同类）。",
    file: "lib/core/catalog.js",
    from: ".slice(-20);",
    to: ".slice(-2000); // vacuity mutant",
    guard: "test/tool-duration.test.mjs",
  },
  {
    id: "no-shard-filter",
    why: "读锚点时不排除 validUntil，冲突检测会把失效结论当现行结论（第 46 轮实测的 8 对冲突就是这么来的）。",
    file: "lib/core/anchors.js",
    from: "export function factConflicts(stateRoot) {\n  const anchors = loadAnchors(stateRoot).filter((row) => !row.validUntil);",
    to: "export function factConflicts(stateRoot) {\n  const anchors = loadAnchors(stateRoot); // vacuity mutant",
    // 这个变异落在 factConflicts 里，只有 contradictions 守卫读这条路径。
    guard: "test/contradictions.test.mjs",
  },
  {
    id: "ticker-resurrect",
    why: "startStateTicker 只判 stateTicker 不判 disposed ⇒ 清理后下一次请求把 ghost ticker 重新启动，清理等于没做（第 46 轮实测踩到的那条）。",
    file: "lib/index.js",
    from: "if (stateTicker || stateTickerDisposed) return;",
    to: "if (stateTicker) return; // vacuity mutant",
    guard: "test/ticker-lifecycle.test.mjs",
  },
  {
    id: "snapshot-window-off",
    why: "withReadSnapshot 开着但 readJsonl 不查窗口 ⇒ 同一份快照仍可能读到两个时刻（第 47 轮修的那条），守卫必须抓得住。",
    file: "lib/core/store.js",
    from: "if (readSnapshot && readSnapshot.has(file)) {",
    to: "if (false && readSnapshot.has(file)) { // vacuity mutant",
    guard: "test/snapshot-read.test.mjs",
  },
];

function copyPackage(dst) {
  fs.rmSync(dst, { recursive: true, force: true });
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
