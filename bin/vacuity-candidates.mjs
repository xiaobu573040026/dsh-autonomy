#!/usr/bin/env node
// 从历史缺陷（trap 锚点）出发，找出「没有变异体守护」的那些。
//
// 背景（第 50 轮的目标②）：变异体原来是手工挑的 12 条，MKR 12/12 只证明「我挑的能被抓」。
// 第 50 轮收口给每条变异体加了 anchorId，把「变异体 ↔ 历史缺陷」的关系变成可审计的。
// 这个脚本是反向的：**从历史缺陷出发**，列出还没有变异体指向的 trap 锚点，作为下一批候选。
//
// 为什么不能全自动：写一个语义变异体需要知道「这段代码修的是哪个具体 bug」，
// 以及「改哪一行会让守卫变红」。脚本能做的是把候选摆出来并排除掉已经覆盖的，
// 剩下的判断仍然要人做 —— 但至少不是凭记忆想起「好像还有个洞」。
//
// 用法：node bin/vacuity-candidates.mjs [--json]

import fs from "node:fs";
import path from "node:path";
import { loadAnchors } from "../lib/core/anchors.js";

const ROOT = process.cwd();
const asJson = process.argv.includes("--json");

const trapFile = path.join(ROOT, "test", "fixtures", "vacuity-variants.mjs");
if (!fs.existsSync(trapFile)) {
  console.error(`找不到变异体表：${trapFile}`);
  process.exitCode = 1;
} else {
  const { MUTANTS } = await import(pathToFileUrl(trapFile));
  const variantAnchors = new Set(MUTANTS.map((m) => m.anchorId).filter(Boolean));
  // loadAnchors 返回所有分片的原始行（含 _shard），这里只留 trap 且未失效的。
  const traps = loadAnchors(path.join(ROOT, ".state")).filter((a) => a.kind === "trap" && !a.validUntil);

  const covered = traps.filter((a) => variantAnchors.has(a.id));
  const uncovered = traps.filter((a) => !variantAnchors.has(a.id));

  // 只按标题里是否出现「修 / 缺陷 / 陷阱 / 错」筛一遍：不是所有 trap 都值得变异体
  // （有些 trap 是「这个环境没有某工具」这类事实，改代码也变不红）。
  const worthVariant = uncovered.filter((a) => /修|缺陷|陷阱|回退|空转|丢|错|假|失效|漏/.test(`${a.title} ${a.fact}`));
  const notWorth = uncovered.filter((a) => !worthVariant.includes(a));

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          variantCount: MUTANTS.length,
          variantAnchorsLinked: [...variantAnchors],
          trapTotal: traps.length,
          coveredByVariant: covered.map((a) => a.id),
          candidates: worthVariant.map((a) => ({ id: a.id, title: a.title.slice(0, 60) })),
          notWorthVariant: notWorth.map((a) => ({ id: a.id, title: a.title.slice(0, 60) })),
        },
        null,
        1,
      ),
    );
  } else {
    console.log(`变异体 ${MUTANTS.length} 条，声明了 anchorId 的 ${variantAnchors.size} 个`);
    console.log(`trap 锚点 ${traps.length} 条，其中已被变异体指向的 ${covered.length} 条`);
    for (const a of covered) console.log(`  [已覆盖] ${a.id} ${a.title.slice(0, 56)}`);
    console.log(`\n候选（还有 ${worthVariant.length} 条 trap 没有变异体，且看起来是「改代码能变红」的）：`);
    for (const a of worthVariant) console.log(`  [候选] ${a.id} ${a.title.slice(0, 64)}`);
    console.log(`\n不建议做变异体（${notWorth.length} 条，多为环境/工具事实，改代码也不会变红）：`);
    for (const a of notWorth.slice(0, 12)) console.log(`  [跳过] ${a.id} ${a.title.slice(0, 64)}`);
    if (notWorth.length > 12) console.log(`  …还有 ${notWorth.length - 12} 条`);
    console.log("\n候选不是任务清单：只有当「这条 trap 对应的守卫真的可能空转」时，才值得写变异体。");
  }
}

function pathToFileUrl(p) {
  return new URL(`file://${p.replace(/\\/g, "/")}`).href;
}
