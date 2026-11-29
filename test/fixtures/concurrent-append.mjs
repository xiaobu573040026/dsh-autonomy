/**
 * concurrent-append.mjs —— 并发写 worker。
 *
 * 真宿主里同时写同一个状态目录至少有三个来源：
 *   1. 插件进程（tools/result 里 append gates.jsonl / pending.jsonl）
 *   2. 用户在另一个终端跑 `node bin/autonomy.mjs resolve`
 *   3. 我自己的诊断脚本
 * appendJsonl 靠 O_APPEND 单行原子；但 rewriteJsonl 是「读全量 → 改 → 写回」三段，
 * 与 append 交错时会丢记录。要验证的是「实际丢多少、坏行多少」，不是「理论上安全」。
 *
 * 用法：node concurrent-append.mjs <file> <workerTag> <count>
 */
import { appendJsonl } from "../../lib/core/store.js";

const [file, tag, count] = process.argv.slice(2);
const n = Number(count ?? 50);
for (let i = 0; i < n; i += 1) {
  appendJsonl(file, { tag, i });
}
