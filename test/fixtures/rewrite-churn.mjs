/**
 * rewrite-churn.mjs —— 并发「读全量 → 改 → 写回」worker。
 *
 * 它模拟的是真宿主里 CLI `resolve` 的行为：反复把某条记录从 open 改成 closed。
 *
 * 第一版这个 worker 自己写 `readJsonl` + `rewriteJsonl`，于是它测出来的是
 * **调用方写法的缺陷**，不是库的缺陷：rewriteJsonl 的锁只包住最后一笔写，
 * 读在锁外时两个 worker 各自基于旧快照写回，后写的一方把前一方整批标记覆盖掉
 * （实测一方只剩 0/10）。
 *
 * 现在它调用 `mutateJsonl` —— 那才是「读-改-写」的正确入口：
 * 整段在锁内，两个 worker 交错时各自的标记都保留。
 *
 * 用途有两面：
 *   1. 与 concurrent-append.mjs 同跑，量 append 与 rewrite 交错的代价；
 *   2. 两个自己同跑，验证 mutateJsonl 真的互斥（不互斥就有一方归零）。
 *
 * 用法：node rewrite-churn.mjs <file> <workerTag> <rounds>
 */
import { mutateJsonl } from "../../lib/core/store.js";

const [file, tag, rounds] = process.argv.slice(2);
const n = Number(rounds ?? 20);

for (let r = 0; r < n; r += 1) {
  mutateJsonl(file, (rows) => {
    let touched = false;
    const next = rows.map((row) => {
      if (!row || row.tag !== tag || row.i !== r) return row;
      touched = true;
      return { ...row, closed: true };
    });
    return touched ? next : null;
  });
}
