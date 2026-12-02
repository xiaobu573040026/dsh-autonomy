// 召回日志的「后来真用上了吗」一笔账。
//
// 为什么需要这个模块（2026-11-30 第十一轮审查发现的缺陷）：
//   `recall-hits.jsonl` 原来只记「这次谁被想起过」（ts / ids / query）。
//   自检第 10 项（召回噪声：反复被想起却没人引用）只能拿**锚点入边**当近似 ——
//   但一条锚点被想起来、当场把问题解决了，却因为没人写 links 指向它，看起来就是
//   「想起来了没人用」。这不是锚点没用，是账本没记。
//
// 设计取舍：
//   - 只回填**最近窗口**（MAX_SCAN 条）。更早的命中已经不可考，硬回填等于伪造引用时间。
//   - 只回填一次（已有 usedAt 的不再改）。第一次被用上才说明触发词是准的。
//   - 只认「写锚点时的 links」这一种硬信号。嘴上的「引用了」不算 —— 和 markCovered
//     只认 callId / 非通用 pin 是同一个道理：没有可核对的凭据就不算数。
//   - 失败一律静默（召回与写锚点是主线，统计是副产物），但返回 marked 数供调用方记账。
//   - 第 40 轮：读-改-写整段必须进 `mutateJsonl` 的锁。实测两个进程各标记一条不同
//     命中（work/tmp/audit-40.mjs c2），旧写法 `readJsonl → 改 → writeAtomic` 让后写方
//     用旧快照覆盖先写方，最终 expectedUsed=2 / actualUsed=1。顺带不再抹掉 badLines。
import { LAYOUT, at, mutateJsonl, readJsonl } from "./store.js";

// 只回填最近这么多条命中：再往前就是「当时在想什么」已经无从判断的历史。
const MAX_SCAN = 400;

/**
 * 把「这些 id 刚刚被真的用上了」回填进最近的召回记录。
 *
 * @param {string} stateRoot 状态目录
 * @param {string[]} ids 被引用到的锚点 id
 * @param {string} kind 引用方式（anchor-link / task-links / …），写进 usedBy
 * @returns {{marked: number}} 回填了几条召回记录
 */
export function markRecallUsed(stateRoot, ids, kind = "anchor-link") {
  const wanted = new Set(
    (ids ?? [])
      .map((id) => String(id ?? "").trim().toUpperCase())
      .filter((id) => /^A-[A-Z0-9]+$/.test(id)),
  );
  if (wanted.size === 0) return { marked: 0 };

  const file = at(stateRoot, LAYOUT.recallHits);
  let marked = 0;
  try {
    // 第 40 轮：整段读-改-写进 mutateJsonl 的锁；盘中保留 badLines。
    // audit-40.mjs c2 实测旧写法双进程 expectedUsed=2 / actualUsed=1。
    mutateJsonl(file, (rows) => {
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const start = Math.max(0, rows.length - MAX_SCAN);
      const now = new Date().toISOString();
      for (let i = start; i < rows.length; i += 1) {
        const row = rows[i];
        if (!row || row.usedAt) continue;
        const hit = (Array.isArray(row.ids) ? row.ids : [])
          .map((id) => String(id))
          .filter((id) => wanted.has(id));
        if (hit.length === 0) continue;
        rows[i] = { ...row, usedAt: now, usedBy: String(kind), usedIds: hit };
        marked += 1;
      }
      return marked > 0 ? rows : null;
    });
  } catch {
    return { marked: 0 };
  }
  return { marked };
}

/**
 * 统计每个锚点「命中之后被引用过」的次数。
 * 返回 Map<id, 次数>，与 selfaudit 里 hitCount 同形，方便并排比较。
 */
export function recallUsage(stateRoot) {
  const used = new Map();
  let rows;
  try {
    ({ rows } = readJsonl(at(stateRoot, LAYOUT.recallHits)));
  } catch {
    return used;
  }
  for (const row of rows ?? []) {
    if (!row || !row.usedAt) continue;
    for (const id of row.usedIds ?? []) {
      const key = String(id);
      used.set(key, (used.get(key) ?? 0) + 1);
    }
  }
  return used;
}
