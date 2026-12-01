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
  return { rows, files, bytes, first, last };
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
