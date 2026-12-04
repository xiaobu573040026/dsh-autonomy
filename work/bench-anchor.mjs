/**
 * bench-anchor.mjs —— 量「写入一次锚点」到底花多少毫秒（不靠墙钟猜整机负载）。
 *
 * 背景（2026-11-29 审查）：`npm run verify` 从 12.6s 变成 104.8s，逐项计时看到
 * recall-quality 单跑三次是 6.3s / 27.0s / 18.3s —— 同一份代码差 4 倍。
 * 整机负载会让墙钟没有意义，所以这里在**同一进程内**量相对成本：
 * 单次 appendJsonl / 单次 mutateJsonl / 单次 writeAnchor 各多少微秒。
 */
import path from "node:path";
import fs from "node:fs";
import { writeAnchor } from "../lib/core/anchors.js";
import { appendJsonl, mutateJsonl, readJsonl } from "../lib/core/store.js";

const dir = path.join(import.meta.dirname, "..", ".test-tmp", "bench-anchor");
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

const bench = (label, times, fn) => {
  const t0 = performance.now();
  for (let i = 0; i < times; i += 1) fn(i);
  const total = performance.now() - t0;
  console.log(`  ${label.padEnd(28)} ${times} 次 ${total.toFixed(1)} ms（单次 ${(total / times).toFixed(2)} ms）`);
  return total;
};

const jsonl = path.join(dir, "bench.jsonl");

bench("appendJsonl", 200, (i) => appendJsonl(jsonl, { i, at: new Date().toISOString() }));
bench("mutateJsonl（读 200 行 + 全量重写）", 50, () => mutateJsonl(jsonl, (rows) => rows));

let total = 0;
const t0 = performance.now();
// 首锚点没有旧锚点可关联，靠 allowFirstWithoutLinks 显式放行（这是配置项，不是默认行为）。
writeAnchor(
  dir,
  { title: "首条基准锚点", fact: "第一条锚点没有旧锚点可关联，靠 allowFirstWithoutLinks 放行", triggers: ["基准"], falsify: "若首锚点被拒则这条基准跑不起来", domain: "bench" },
  { allowFirstWithoutLinks: true },
);
for (let i = 0; i < 19; i += 1) {
  writeAnchor(dir, {
    title: `基准锚点 ${i}`,
    fact: `第 ${i} 条事实，用于测量写入成本`,
    triggers: ["基准"],
    links: ["A-001"],
    falsify: "若测量错误则耗时接近零",
    domain: "bench",
  });
}
total = performance.now() - t0;
console.log(`  ${"writeAnchor".padEnd(28)} 20 次 ${total.toFixed(1)} ms（单次 ${(total / 20).toFixed(2)} ms）`);
console.log(`  锚点总数 ${readJsonl(path.join(dir, "anchors", "bench.jsonl")).rows.length}`);
fs.rmSync(dir, { recursive: true, force: true });
