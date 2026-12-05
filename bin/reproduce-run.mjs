#!/usr/bin/env node
// 按 work/refs/REPRODUCE-dsh-autonomy.md 的九条可自动执行的判据跑一遍，把**实际值**打出来。
//
// 为什么要有这个脚本：复现手册第一版是我手写的，第一次真跑就抓到三处自身错误
// （版本号过期、场景耗时写死 33s、`consistency.conflicts` 是一个不存在的字段名）。
// 手册里的命令一旦自动化，「手册与实现漂移」就会当场暴露，而不是等三个月后有人照着做失败。
//
// 用法：在包根执行 `node bin/reproduce-run.mjs`。只读：不写任何状态文件。
// 判定仍然由人做（脚本只负责把实际值摆出来），因为「期望」里有些是区间与关系，不是常数。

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
add("2 全量 verify", null, "未自动执行（约 10 分钟）：npm run verify；期望退出码 0、67 步、无 ✖");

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
    add(
      "5 保真度",
      true,
      JSON.stringify({
        fidelity: k.fidelity,
        unpinnableTotal: k.unpinnableTotal,
        staleCount: k.staleCount,
        coveredHard: k.coveredHard,
        coverage: k.coverage,
      }),
    );
    add(
      "7 冲突候选",
      true,
      `consistency.length = ${Array.isArray(j.consistency) ? j.consistency.length : "非数组"}（逐条判是否真矛盾，不是数 0）`,
    );
    const c = j.cacheHealth;
    add("8 缓存健康", true, JSON.stringify({ keys: c ? Object.keys(c) : null, exitHook: c?.catalog?.exitHookRegistered }));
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
