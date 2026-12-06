#!/usr/bin/env node
// 按 work/refs/REPRODUCE-dsh-autonomy.md 的九条可自动执行的判据跑一遍，把**实际值**打出来。
//
// 为什么要有这个脚本：复现手册第一版是我手写的，第一次真跑就抓到三处自身错误
// （版本号过期、场景耗时写死 33s、`consistency.conflicts` 是一个不存在的字段名）。
// 手册里的命令一旦自动化，「手册与实现漂移」就会当场暴露，而不是等三个月后有人照着做失败。
//
// 用法：在包根执行 `node bin/reproduce-run.mjs`。只读：不写任何状态文件。
// 判定分两层：
//   ① 能机器判的（数字相等、形状对、不变量成立）必须机器判 —— 判不过就 exit 1；
//   ② 判不了的（区间、语义是否真矛盾）把实际值打出来，标 [INFO]，不假装 [OK]。
// 历史：v0.3.77 之前 §5/§7 写的是 add(..., true, ...)，恒 OK —— 第三方复核用「staleCount 跌破区间」
// 与「consistency.length 从 7 变 8」证明它根本没判。

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const run = (args) => {
  try {
    return {
      ok: true,
      out: execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    };
  } catch (e) {
    return { ok: false, out: String(e.stdout || "") + String(e.stderr || "") };
  }
};

const rows = [];
const add = (sec, ok, value) => rows.push({ sec, ok, value });

// §1 规模
const ct = run(["bin/count-tests.mjs", "--check"]);
add("1 规模", ct.ok, (ct.out.match(/文档数字一致：[^\n]*/) || ["(未匹配到「文档数字一致」)"])[0]);

// §2 全量 verify 由调用方自己决定是否跑（约 10 分钟），这里只提示
add("2 全量 verify", null, "未自动执行（约 4 分钟，会写 .test-tmp）：npm run verify；期望退出码 0、步数见 §1 的 count-tests 输出、无 ✖");

// §3 八个场景
const sc = run(["test/scenarios/run-all.mjs"]);
const scTail = String(sc.out).split(/\r?\n/).filter((x) => /全部场景|失败\s|通过/.test(x));
add("3 场景", sc.ok, scTail.slice(-2).join(" | ") || "(无输出)");

// §4 变异套件
const gv = run(["--test", "test/guard-vacuity.test.mjs"]);
add("4 变异", gv.ok, (gv.out.match(/MKR = \d+\/\d+[^\n]*/) || ["(未匹配到 MKR)"]).toString());

// §5/§7/§8 共用一次 status --json
const st = run(["bin/autonomy.mjs", "status", "--json"]);
if (st.ok) {
  try {
    const j = JSON.parse(st.out);
    const k = j.kpi ?? {};
    // 不变量（可机器判）：分母 + 作废 = 账本行数。三者任一读不到就算不过。
    let ledgerRows = null;
    try {
      ledgerRows = fs.readFileSync(path.join(ROOT, ".state", "evidence-ledger.jsonl"), "utf8").split("\n").filter(Boolean).length;
    } catch {}
    // 容差 ±2：读账本与算 KPI 之间有并发追加（工具调用本身就在写账本）。
    // 判据是「分母 + 作废 ≈ 账本行数」，不是精确相等 —— 精确相等会在任何一次并发写入时假红。
    const sumOk = Number.isFinite(k.unpinnableTotal) && Number.isFinite(k.staleCount) && ledgerRows !== null
      ? Math.abs(k.unpinnableTotal + k.staleCount - ledgerRows) <= 2
      : null;
    add(
      "5 保真度",
      typeof k.fidelity === "number" && k.fidelity > 0 && sumOk === true,
      `fidelity=${k.fidelity} unpinnable=${k.unpinnableTotal} stale=${k.staleCount} 账本=${ledgerRows} 自洽=${sumOk} byErrorClass=${k.coverage?.byErrorClass} byPins=${k.coverage?.byPins}`,
    );
    // 覆盖是「并集」不是「相加」：coveredHard = |hardCovered ∪ classCoverFor|，
    // 而 byErrorClass 与 byPins 各自也按并集口径数 —— 所以 byErrorClass + byPins + byCallId 会大于 coveredHard。
    // 手册旧版写成「≈ coveredHard」是错的（第 50 轮实测 525 vs 499）。
    const cons = j.consistency;
    const consOk = Array.isArray(cons) && cons.every((x) => x && typeof x.a === "string" && typeof x.b === "string" && typeof x.score === "number");
    add("7 冲突候选", consOk, `consistency.length=${Array.isArray(cons) ? cons.length : "非数组"}（只判形状与可读性；是否真矛盾要逐条看 fact）`);
    const c = j.cacheHealth;
    add("8 缓存健康", c?.catalog?.exitHookRegistered === true, JSON.stringify({ keys: c ? Object.keys(c) : null, exitHook: c?.catalog?.exitHookRegistered }));
  } catch (e) {
    add("5 保真度", false, `JSON.parse 失败：${e.message}`);
    add("7 冲突候选", false, "同上");
    add("8 缓存健康", false, "同上");
  }
} else {
  add("5 保真度", false, st.out.slice(0, 200));
  add("7 冲突候选", false, "status --json 未成功");
  add("8 缓存健康", false, "status --json 未成功");
}

// §6 覆盖声明
try {
  const file = path.join(ROOT, ".state", "covered-classes.json");
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const pairs = Object.entries(j).map(([k, v]) => `${k}->${v?.anchorId}`);
  add("6 覆盖声明", true, `rows=${pairs.length} ${pairs.join(",")}`);
} catch (e) {
  add("6 覆盖声明", false, `读不到 .state/covered-classes.json：${e.code ?? e.message}`);
}

// §9 自检
const au = run(["bin/autonomy.mjs", "audit"]);
add("9 自检", au.ok, (au.out.match(/小结：[^\n]*/) || ["(未匹配到小结)"]).toString());

// §11 变异体来历
const va = run(["--test", "test/vacuity-anchored.test.mjs"]);
const pick = (re) => (String(va.out).match(re) || [])[1] ?? "?";
add("11 变异体来历", va.ok, `pass=${pick(/ℹ pass (\d+)/)} fail=${pick(/ℹ fail (\d+)/)}`);

for (const r of rows) {
  const head = r.ok === null ? "SKIP" : r.ok ? "OK  " : "FAIL";
  console.log(`[${head}] §${r.sec} → ${String(r.value).slice(0, 400)}`);
}

if (rows.some((r) => r.ok === false)) {
  console.log("\n有节失败：对照 work/refs/REPRODUCE-dsh-autonomy.md 的「对不上说明什么」。");
  console.log("注意：手册本身也可能是错的 —— 第一版第一次被执行就抓到三处自身错误。");
  process.exitCode = 1;
} else {
  console.log("\n九节都跑完了。把上面的实际值与手册的期望逐条对照；数值会漂，判区间与关系。");
}
