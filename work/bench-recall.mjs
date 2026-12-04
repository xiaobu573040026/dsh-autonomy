/**
 * bench-recall.mjs —— 分离「召回本身慢」与「超长查询慢」。
 *
 * recall-quality 单跑三次 6.3s / 27.0s / 18.3s，而纯写入 20 条锚点只要 281ms
 * （见 bench-anchor.mjs），所以慢点在读侧。这个脚本逐段计时。
 */
import path from "node:path";
import fs from "node:fs";
import { writeAnchor, recall } from "../lib/core/anchors.js";

const dir = path.join(import.meta.dirname, "..", ".test-tmp", "bench-recall");
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

writeAnchor(
  dir,
  { title: "首条基准锚点", fact: "第一条锚点，用于建立库", triggers: ["基准"], falsify: "若建库失败则测不了", domain: "b" },
  { allowFirstWithoutLinks: true },
);
for (let i = 0; i < 19; i += 1) {
  writeAnchor(dir, {
    title: `锚点 ${i} 关于闸门与锁`,
    fact: `第 ${i} 条：闸门在 hard 之后只拦同一条命令，锁文件在状态目录根`,
    triggers: ["闸门", "锁", `k${i}`],
    links: ["A-001"],
    falsify: "若无命中则召回失效",
    domain: "b",
  });
}

const time = (label, fn) => {
  const t0 = performance.now();
  const out = fn();
  console.log(`  ${label.padEnd(36)} ${(performance.now() - t0).toFixed(1)} ms  命中 ${out?.rows?.length ?? "-"} 条`);
};

time("普通查询「闸门 锁」", () => recall(dir, { query: "闸门 锁" }));
time("普通查询第二次（索引已建）", () => recall(dir, { query: "闸门 锁" }));
time("2000 字符查询", () => recall(dir, { query: "闸门锁".repeat(667) }));
time("20000 字符查询", () => recall(dir, { query: "闸门锁".repeat(6667) }));
time("无命中查询", () => recall(dir, { query: "今天天气怎么样适合出去玩吗" }));

fs.rmSync(dir, { recursive: true, force: true });
