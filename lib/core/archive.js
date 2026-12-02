// 第 36 轮：归档能被读到 —— 把「归档不是删除，仍然可查」这句承诺变成代码。
//
// 存在理由（2026-12-02 实测）：`.state` 里 gates.jsonl 活动 4042 行 / 归档 12496 行，
// evidence-ledger 活动 4018 行 / 归档 2449 行。轮转把前段搬进归档是为了**有界增长**，
// 但全仓 grep 之后发现 **lib/ 与 bin/ 里没有任何一处读归档文件**，
// 而三处注释（store.js 的 rotateJsonl、gate.js 的 compactPending、index.js 的 runMaintenance）
// 都写着「归档不是删除：仍然可查、可追溯」—— 承诺是真的，代码是假的。
// 后果不是「多占点磁盘」，而是**统计口径与真实历史不符**：
// 面板与 CLI 报的证据条数、闸门判定数都只算活动窗口，
// 归档里那 12496 条闸门记录在账面上等于不存在。
//
// 这个模块提供读侧：归档路径、归档行、归档统计。裁剪在 store.js（那边有锁与写原子性）。
//
// 归档文件有两种历史命名，都要认：
//   ① `<file>.jsonl.archive.jsonl` —— rotateJsonl 的规则（gates / evidence-ledger）
//   ② `<file>.archive.jsonl` —— compactPending 手写的旧规则（pending.archive.jsonl）
// 统一到一种会让历史数据孤儿化（改写文件名后旧文件不再被认），所以读侧兼容两种。
import fs from "node:fs";
import path from "node:path";

import { at, readJsonl } from "./store.js";

/**
 * 归档文件统计的缓存（2026-12-02，第 38 轮）。
 *
 * 为什么需要：面板每 5 秒轮询一次快照，一次 buildState 实测 1339 ms，
 * 其中 archiveStats 占 124 ms —— 它每次把三个归档文件（共 4.9 MB）读进内存
 * 再 split 成上万行，只为了数行数、看首尾时间戳。
 * 乘上面板轮询：每分钟白读 58 MB，而屏幕上只有一行归档数字可能变。
 *
 * 缓存键用版本戳（mtime + size + ctime + ino，与 store.js 第 39 轮同一套理由）：
 * 归档文件被任何进程改动 ⇒ 戳变 ⇒ 缓存自动失效（跨进程也认）；
 * 不需要写路径主动来清 —— 归档是轮转出来的，改一次换一次戳。
 *
 * 第 39 轮补：初版只取 `mtimeMs:size`。`work/tmp/audit-39b.mjs` 实测把 mtime
 * 用 fs.utimesSync 固定到整数毫秒、再写一份同尺寸不同内容的文件，戳完全一样，
 * 归档统计会继续报旧条数。ctimeMs（同路径改写必变）与 ino（rename 换文件必变）
 * 补上之后才是「内容变了」的可证伪代理，而不是「时间戳没动」的自我安慰。
 */
const statsCache = new Map(); // path -> { stamp, rows, bytes, first, last }
const statsCacheStats = { hits: 0, misses: 0 };

/** 文件版本戳：mtime + 大小 + ctime + inode。读不到返回 null。 */
function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null;
  }
}

/** 归档统计缓存的可观测状态（守卫与面板都用它 —— 优化不该是黑箱）。 */
export function archiveCacheStats() {
  return { files: statsCache.size, hits: statsCacheStats.hits, misses: statsCacheStats.misses };
}

/** 清空归档统计缓存（测试用）。 */
export function clearArchiveStatsCache() {
  statsCache.clear();
  statsCacheStats.hits = 0;
  statsCacheStats.misses = 0;
}

/** 这个账本可能存在的归档文件路径（两种历史命名，去重，只返回存在的）。 */
export function archivePathsFor(stateRoot, fileName) {
  const active = at(stateRoot, fileName);
  const dir = path.dirname(active);
  const base = path.basename(fileName);
  const stem = base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
  const candidates = [path.join(dir, `${base}.archive.jsonl`), path.join(dir, `${stem}.archive.jsonl`)];
  return [...new Set(candidates)].filter((p) => fs.existsSync(p));
}

/**
 * 读这个账本的归档行。
 * @returns {{rows: object[], files: {file: string, rows: number, skipped: number}[]}}
 */
export function readArchive(stateRoot, fileName) {
  const rows = [];
  const files = [];
  for (const p of archivePathsFor(stateRoot, fileName)) {
    const { rows: rs, skipped } = readJsonl(p);
    rows.push(...rs);
    files.push({ file: path.basename(p), rows: rs.length, skipped });
  }
  return { rows, files };
}

/**
 * 归档的统计：条数、涉及文件、时间范围（首尾 ts）、字节数。
 *
 * 只报事实，不做判断 —— 面板用它说明「这些不在上面的数字里」。
 *
 * 注意这里**不做 JSON 解析**：归档可能上万行（实测 gates 归档 12496 行 / 2.26 MB），
 * 而面板每 5 秒轮询一次快照。逐行 JSON.parse 会让每次轮询多花上百毫秒，
 * 统计归档只需要「有多少行、首尾是什么时刻」—— 文本级统计足够。
 */
export function archiveStats(stateRoot, fileName) {
  const paths = archivePathsFor(stateRoot, fileName);
  // 缓存键 = 账本键 + 全部归档文件的版本戳串。任一归档文件被改动（增/删/改写）
  // ⇒ 戳串变化 ⇒ 缓存自动失效；跨进程改动同样认（戳来自 stat，不是进程内记账）。
  const stamps = paths.map((p) => stampOf(p) ?? "none").join("|");
  const cacheKey = stateRoot + "::" + fileName;
  const hit = statsCache.get(cacheKey);
  if (hit && hit.stamps === stamps) {
    statsCacheStats.hits += 1;
    return { ...hit.value, files: hit.value.files.map((f) => ({ ...f })) };
  }
  statsCacheStats.misses += 1;
  let rows = 0;
  let bytes = 0;
  let first = null;
  let last = null;
  const files = [];
  for (const p of paths) {
    const text = fs.readFileSync(p, "utf8");
    const lines = text ? text.split("\n").filter((l) => l.trim()) : [];
    rows += lines.length;
    bytes += Buffer.byteLength(text, "utf8");
    const head = lines.length ? tsOf(lines[0]) : null;
    const tail = lines.length ? tsOf(lines[lines.length - 1]) : null;
    if (head && !first) first = head;
    if (tail) last = tail;
    files.push({ file: path.basename(p), rows: lines.length });
  }
  const value = { rows, files, bytes, first, last };
  statsCache.set(cacheKey, { stamps, value });
  // 返回副本：缓存里的对象不许直接交出去（调用方改了会污染缓存，见 store.js 同款理由）。
  return { ...value, files: value.files.map((f) => ({ ...f })) };
}

/** 从一行 JSONL 文本里取 ts 字段（不整体解析）。 */
function tsOf(line) {
  const m = /"ts"\s*:\s*"([^"]+)"/.exec(line);
  return m ? m[1] : null;
}

/**
 * 活动行 + 归档行合并（按 ts 排序）。需要「全部历史」时才用：
 * 热路径上别用 —— 归档可能有上万行。
 */
export function readWithArchive(stateRoot, fileName) {
  const active = readJsonl(at(stateRoot, fileName)).rows;
  const archived = readArchive(stateRoot, fileName).rows;
  const all = [...active, ...archived];
  all.sort((a, b) => {
    const ta = Date.parse(a?.ts ?? "") || 0;
    const tb = Date.parse(b?.ts ?? "") || 0;
    return ta - tb;
  });
  return all;
}
