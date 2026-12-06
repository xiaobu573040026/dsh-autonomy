/**
 * 落盘层：原子写、JSONL 追加、倒排索引、状态目录解析。
 *
 * 设计约束（来自实测）：
 * - 宿主主进程不保证带 DSH_PROFILE_DIR（dsh-zh-thinking 的注释已记录这一点），
 *   所以默认状态目录挂在**包目录**下 —— link: 安装时包目录就是项目目录，
 *   状态可复现；file: 拷贝安装时必须显式配 stateDir。
 * - 所有写入必须原子：先写 <file>.tmp 再 rename。崩在中间不留半截 JSON，
 *   否则一次崩溃会让整个记忆层永久不可读。
 */

import fs from "node:fs";
import path from "node:path";

// 第 33 轮：所有落盘的内容先过一遍脱敏。
// 为什么放在这里（落盘层）：账本有好几个写入点（闸门写命令原文、证据账本写输出摘要、
// 锚点写正文），散在各处各写一遍就会各漏一遍 —— 第 15/16 轮学到的就是这个。
// 收口在**唯一出口**：appendJsonl（追加）与 writeAtomic（整文件写）。
import { redact, redactValue } from "./redact.js";

/** 目录布局。所有路径都从这里派生，禁止在别处拼字符串。 */
export const LAYOUT = Object.freeze({
  anchors: "anchors",
  kb: "kb",
  index: "index.json",
  pending: "pending.jsonl",
  // 第 38 轮：`traps: "traps.jsonl"` 已删除。
  // 为什么删：那个文件**从来不存在** —— 全仓零写入点，唯一读点（kb.js 读「陷阱」分段）
  // 在第 37 轮已改为读 anchors 分片里 kind==="trap" 的锚点。
  // 留着它有两个坏处：① `readJsonlHealth` 遍历 LAYOUT 里所有 .jsonl 时会专门去读一个
  // 不存在的文件（每次白跑一次 stat + 打开失败）；② 「声明了却从不实现」在代码里
  // 就是一个未来的假承诺 —— 下一个读它的人会以为那是一份真数据。
  // 教训同第 37 轮：布局表里每一项都该对应一个真的会被写出来的文件；
  // 声明与实现的差集要有人负责清账，否则它会一直躺在那儿装作有内容。
  gates: "gates.jsonl",
  tools: "tools.json",
  events: "events.jsonl",
  config: "config.json",
  // 2026-11-30 改名：这个文件存的是「每条不可压条目的判定账本」（outcome/信号/被谁覆盖），
  // 不是"未关闭的假设队列"（那是 pending.jsonl）。旧名把两者混成一件事，
  // 我自己就曾拿它当假设队列读、还写错过统计。改名的代价只是加一个迁移函数。
  // 键名也从 hypotheses 改成 evidenceLedger：只改文件名不改常量名，等于把旧概念
  // 留在代码里继续误导（2026-11-30 复查时 13 处引用仍写着 LAYOUT.evidenceLedger）。
  evidenceLedger: "evidence-ledger.jsonl",
  objectives: "objectives.jsonl",
  steps: "steps.json",
  kpi: "kpi.json",
  registration: "registration.json",
  recallHits: "recall-hits.jsonl",
  // 第 50 轮：失败证据的「类别级覆盖」账本。
  // 键是 judge.js 的 FAILURE_CLASSES 里的类别名，值是 { anchorId, at }。
  // 为什么需要它：866 条失败证据按文本聚成 730 类，逐条写锚点不现实；
  // 按错误码只有 16 类 —— 一条锚点声明「我覆盖 ssrf-blocked 类」，
  // 该类下所有行就算「删了也能重建」。声明是显式的、可撤销的，不是文本巧合。
  coveredClasses: "covered-classes.json",
});

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
}

/**
 * 原子写。先写同目录的 tmp 再 rename —— 同分区 rename 在 Windows 上也是原子的。
 * @param {string} file 目标文件绝对路径
 * @param {string} text 完整内容
 */
// 第 34 轮：临时文件不许永远躺在永久目录里。
// 之前只在 rename 两次都失败时才删 tmp —— 进程被 SIGKILL / 宿主重启时，
// tmp 就留在 .state 里（实测残留 tools.json.1488952.*.tmp，38490B，9 天前）。
const STALE_TMP_MS = 10 * 60 * 1000;

// 第 40 轮：读侧不许把 rename 空窗的 ENOENT 当空账本；写侧也不许先删目标制造空窗。
// 3×5ms（15ms 预算）在第 50 轮实测不够：recall-quality 的「顺序稳定性」用例里
// 两次写同一个 index.json，rename 连续撞 EPERM —— 杀毒/索引服务读完新 tmp 文件才松手，
// 这个窗口通常几十到几百毫秒。改成 6 次指数退避（10/20/40/80/160/320，总约 630ms）。
// 正常路径不重试，所以 durability 的「100 次写 813ms」基准不受影响。
const WRITE_RENAME_RETRIES = 6;
const WRITE_RENAME_WAIT_MS = 10;
const READ_ENOENT_RETRIES = 3;
// 原子写的可观测侧：fsync 次数与「写进去的字节数和落盘字节数不一致」的次数。
// 后者必须能被看见 —— 一个悄悄被截断的文件比一次明确的写失败危险得多。
const writeStats = { calls: 0, fsyncCalls: 0, sizeMismatches: 0 };
const READ_ENOENT_WAIT_MS = 5;

/**
 * 清掉同名但陈旧的临时文件（上次进程被杀留下的残骸）。
 * 只删 mtime 超过 10 分钟的：正在写的 tmp 是刚生成的，不会被误删。
 */
export function sweepStaleTemps(file) {
  let removed = 0;
  try {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.`;
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
      const full = path.join(dir, name);
      try {
        if (now - fs.statSync(full).mtimeMs < STALE_TMP_MS) continue;
        fs.rmSync(full, { force: true });
        removed += 1;
      } catch {
        // 清扫不该让写入失败：读不到就跳过。
      }
    }
  } catch {
    // 目录读不到就跳过。
  }
  return removed;
}

/**
 * 把 sweepStaleTemps 用到整份 LAYOUT 上（第 50 轮收口八，review-impl F6）。
 *
 * 存在理由：sweepStaleTemps 写好了、也有单测，但**生产路径零调用** ——
 * 上次写盘被中断留下的 `<file>.<pid>.<ts>.tmp` 会一直躺在 .state 里。
 * 这条不是正确性问题（tmp 不参与读取），是「清理逻辑只在测试里活着」。
 */
export function sweepLayoutTemps(stateRoot) {
  let removed = 0;
  for (const name of Object.values(LAYOUT)) {
    const file = String(name ?? "");
    if (!/\.(json|jsonl)$/.test(file)) continue;
    removed += sweepStaleTemps(at(stateRoot, file));
  }
  return removed;
}

export function writeAtomic(file, text) {
  ensureDir(path.dirname(file));
  writeStats.calls += 1;
  const payload = redact(text);
  const expectedBytes = Buffer.byteLength(payload, "utf8");
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  // 第 33 轮：写之前脱敏（凭据不该在磁盘上留一辈子）。
  // 代价：账本里引用的原文若含凭据，那一段会变成 ***。
  // 取舍：证据的价值在「发生了什么」，不在「用了哪个秘密」——
  //   掩掉 secret 之后，`https://x-access-token:***@github.com/owner/repo`
  //   仍然说得清是哪个仓库、哪一刻、用了 token 注入 URL。
  // 先 fsync 内容，再 rename。rename 只保证「目录项切换」这一件事，
  // 不保证数据页已经落盘 —— 不 sync 的话，断电后可能得到「名字是新的、内容是空/半截」，
  // 那比保留旧内容更糟（A-172 的同类：读侧看到一个不完整的新文件）。
  // 注意：Windows 上对目录 fsync 必然 EPERM（本机实测），所以只 sync 文件、不 sync 目录；
  // 目录项交给 NTFS 日志。这不是遗漏，是平台上唯一可行的做法。
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, payload, null, "utf8");
    fs.fsyncSync(fd);
    writeStats.fsyncCalls += 1;
  } finally {
    fs.closeSync(fd);
  }

  // 第 50 轮：字节校验必须落在**自己的 tmp** 上，而不是 rename 之后的目标路径。
  // rename 之后再 `statSync(file)`，拿到的是「此刻」的目标文件 —— 并发写者可能已经把它
  // 换成自己那份更大的内容，于是「别人写得更大」被误报成「我写坏了」
  // （8 进程并发首写实测：期望 324 字节、落盘 403 字节，而这次写其实完全正常）。
  const onDisk = fs.statSync(tmp).size;
  if (onDisk !== expectedBytes) {
    writeStats.sizeMismatches += 1;
    fs.rmSync(tmp, { force: true });
    throw new Error(
      `原子写校验失败：期望 ${expectedBytes} 字节，临时文件 ${onDisk} 字节（${tmp}）。` +
        "这通常意味着磁盘满、被杀毒软件截断，或写到一半被中断。",
    );
  }

  // 第 40 轮：Windows 上 rename 偶发 EPERM/EEXIST 时，**绝不删掉目标再 rename**。
  // 旧写法 `fs.rmSync(file)` + `fs.renameSync(tmp,file)` 会造出一个 ENOENT 空窗，
  // work/tmp/audit-40.mjs 实测在那个窗口里 readJsonl 把一份 3 行账本返回成 0 行
  // （A-172：读失败≠不存在）。改为重试 rename；仍失败就保留旧文件、删 tmp、抛错，
  // 让调用方看见「这次写没成功」，而不是让读侧默默看到一份空账本。
  let renamed = false;
  try {
    for (let attempt = 0; attempt < WRITE_RENAME_RETRIES; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        renamed = true;
        break;
      } catch (error) {
        if (attempt === WRITE_RENAME_RETRIES - 1) throw error;
        sleepSync(WRITE_RENAME_WAIT_MS * 2 ** attempt);
      }
    }
  } finally {
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
  // 第 38 轮：写完必须让读缓存失效，否则「写完立刻读」会读到旧值
  // （A-DSH98：一个系统对同一个问题只该有一个答案 —— 写完读到的必须是新答案）。
  invalidateReadCache(file);
}

/** 原子写的可观测状态（面板与守卫共用）。 */
export function writeAtomicStats() {
  return { ...writeStats };
}

/** 读 JSON，不存在或坏了都返回 fallback，并把损坏情况回报给调用方。 */
export function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return { value: fallback, corrupt: false };
    return { value: JSON.parse(text), corrupt: false };
  } catch (error) {
    if (error?.code === "ENOENT") return { value: fallback, corrupt: false };
    return { value: fallback, corrupt: true, error: String(error?.message ?? error) };
  }
}

export function writeJson(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * 追加一行 JSONL。
 *
 * 这里**不加锁**，是有意的：单行 `appendFileSync` 走 O_APPEND，同分区上是原子追加，
 * 最坏情况是两个进程的行交错、`readJsonl` 当作坏行跳过 —— 丢一行日志。
 * 真正危险的是 `rewriteJsonl` 的「读全量 → 改 → 写回」三段式：并发时后写会**整份覆盖**
 * 先写，丢的是一次状态流转。所以锁只加在那里。
 *
 * 试过给 append 也加锁：`npm run verify` 从 2.0s 变成 20.5s（每次 append 都要
 * create+delete 一个锁文件，测试里 append 极密集），而真宿主每次工具调用都会 append
 * gates.jsonl —— 同步 sleep 等锁会卡住事件循环。为「丢一行日志」付这个代价不值。
 */
export function appendJsonl(file, record) {
  ensureDir(path.dirname(file));
  // 上一行没有换行符时（进程在写一半被杀、磁盘满截断、用户手改文件），
  // 直接 append 会把新记录**粘在坏行后面** —— 两条一起变成坏行，数据在没有任何报错的
  // 情况下丢掉，而且之后每一次 append 都会继续粘上去。2026-11-29 实测复现：
  // 一个半行足以让整份 gates.jsonl 永久失修，闸门审计从此只剩一条坏行。
  //
  // 只读最后 1 字节（readSync 带 position），O(1)，比加锁轻几个数量级 ——
  // 「为丢一行日志加锁」不值得（见上方注释），但「为省一次 open 就永久丢数据」更不值得。
  try {
    const { size } = fs.statSync(file);
    if (size > 0) {
      const fd = fs.openSync(file, "r");
      try {
        const tail = Buffer.alloc(1);
        fs.readSync(fd, tail, 0, 1, size - 1);
        if (tail[0] !== 0x0a) fs.appendFileSync(file, "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  fs.appendFileSync(file, `${JSON.stringify(redactValue(record))}\n`, "utf8");
  // 第 38 轮：追加同样会让读缓存过期（append 改了 size 与 mtime，
  // 但本进程自己知道刚写过，直接作废最省事，也不用等下一次 stat 比对）。
  invalidateReadCache(file);
}

/**
 * 改写文件时最多把多少条坏行原样搬回去。
 *
 * 为什么不设成无限：一个被写坏的大文件可能有几万行垃圾，全留着等于把坏文件再写一遍；
 * 但一条都不留是另一头的事故（见 `readJsonl` 注释）。500 条足够让人看见「这里有坏行」。
 */
const MAX_BAD_LINES_KEPT = 500;

/**
 * 读整个 JSONL。坏行跳过并计数 —— 一行坏掉不该让整份历史消失。
 *
 * 第 22 轮补 `badLines`（2026-11-30）：上面这句话原先只对**读**成立。`readJsonl` 返回
 * `{ rows, skipped }`，而 `rewriteJsonl` / `mutateJsonl` / `rotateJsonl` 的写法是
 * 「拿 rows 重写整个文件」—— 坏行既不在 rows 里，也不会被写回，于是它们在下一次
 * 轮转（每 5 分钟一次）时从磁盘上**永久消失**，既不报错也不留痕。
 *
 * 这是 A-144 的第三例，比前两例更狠：前两例是「报了没人看」，这一例是
 * 「看的人把证据删了」。所以坏行原文必须跟着返回，让改写路径有东西可搬。
 */
// ---------------------------------------------------------------------------
// 第 38 轮：进程内读缓存（面板轮询路径的读放大治理）
//
// 为什么需要（2026-12-02 实测）：面板每 5 秒轮询一次 /api/state，一次 buildState
// 实测读 56 次文件、合计 24.6 MB、耗时 1339 ms —— 因为 evidence-ledger 被读 5 遍、
// gates 4 遍、pending 3 遍、每个锚点分片 3 遍（buildState 自己读一遍，selfAudit 又读
// 一遍，kb 再读一遍）。乘上面板轮询：每分钟读 289 MB、每小时 16.9 GB，
// 而屏幕上其实只有一行数字变了。
//
// 缓存键用版本戳而不是时间：
// - 文件被任何进程改动 ⇒ 戳变 ⇒ 缓存自动失效（跨进程也认）；
// - 不用 TTL ⇒ 5 秒轮询之间也能命中，面板不会每 5 秒把账本重解析一遍；
// - 写路径（writeAtomic / appendJsonl）额外主动 invalidate，不依赖戳的精度。
//
// 第 39 轮实测推翻了初版「mtimeMs + size 够用」的假设：
// `work/tmp/audit-39b.mjs` 把 mtime 用 fs.utimesSync 固定到整数毫秒、再写一份
// **同样 8 字节、内容不同**的文件，版本戳 `${mtimeMs}:${size}` 完全相同，
// readJsonl 第二次直接命中缓存、返回旧行（firstReadV=1 / secondReadV=1 / stale=true）。
// 这不只是理论：备份还原、外部工具保留时间戳的编辑、文件系统时间精度截断都会这样。
// 修法：戳里再加 `ctimeMs` 与 `ino`（同一路径改写时 ctime 必变；rename 换 inode 也认），
// 且 stat 每次都做，不额外读文件内容 —— 代价仍是 O(1)，不把缓存变成负优化。
// 教训：把「版本戳没变」写成「内容没变」就是 A-172 那类造假，只是这次骗的是缓存。
//
// 返回值必须是**隔离副本**：调用方有时会改行
// （recalllog.js 的 markRecallUsed 就是 `rows[i] = {...}`），
// 共享对象会让缓存被污染 —— 下一次读到的就是被人改过的「历史」。
// 所以每次返回都浅拷贝数组 + 浅拷贝每个行对象。
// 注意：拷贝只到顶层。改行内嵌套对象（row.args.x = 1）仍会污染缓存，
// 所以调用方要改行内嵌套时得先自己深拷贝那一行。
//
// 预算：缓存的是解析结果，常驻内存与账本大小同量级。设一个总字节上限，
// 用最近最少使用（LRU）驱逐给后来者腾位置，但**单个大文件不许进常驻缓存**：
// 第 39 轮实测（`work/tmp/audit-39.mjs` c1）四个 9 MiB 文件合计 36 MiB，
// 先来的三个占满 32 MiB 后第四个永远进不来，面板的小账本也会被挤在门外一直重读。
// 单文件上限取总预算的 1/4：真实活动账本最大 2.5 MB 能进，9 MiB 归档片不进。
// 工作集真的超过总预算时，LRU 仍会抖动 —— 那是容量不够，不是缓存 bug；
// 写进 docs/state-schema.md §2.4 失效模式，不假装「有缓存就永不读盘」。
// ---------------------------------------------------------------------------

const jsonlCache = new Map(); // file -> { stamp, rows, skipped, badLines, bytes }
let jsonlCacheBytes = 0;
const jsonlCacheStats = { hits: 0, misses: 0, reads: 0, evictions: 0, oversized: 0 };

/** 缓存里最多存多少字节的原始文本（按解析前的文本量算，便宜且可比）。 */
export const JSONL_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/** 单个文件超过这个大小就不进常驻缓存：别让一个大归档片把小账本饿死。 */
const JSONL_CACHE_MAX_SINGLE_BYTES = Math.floor(JSONL_CACHE_MAX_BYTES / 4);

/**
 * 文件的「版本戳」：mtime + 大小 + ctime + inode。任何一个变了都当作内容变了。
 *
 * 第 39 轮实测（`work/tmp/audit-39b.mjs`）：把 mtime 固定到整数毫秒、再写一份
 * 同样 8 字节但内容不同的文件，`mtimeMs:size` 完全一样，缓存会返回旧行。
 * ctimeMs 在同一路径改写时必变；rename 换文件则 ino 变。stat 仍是 O(1)，
 * 不读文件内容 —— 不会因为防陈旧读把缓存变成负优化。
 */
/**
 * 文件版本戳（读出端共用同一个判据，不要在别处另造一套）。
 * `ctimeMs:ino` 是第 39 轮补的：只靠 mtime+size 时，`utimes` 回拨与同 size 覆写都会骗过缓存。
 * 但它仍只是**性能代理**，不是正确性凭据 —— 同一毫秒内同 size 覆写仍有理论碰撞面，
 * 所以凡是「写完之后必须立刻看见新值」的路径，一律靠 invalidateReadCache 显式作废。
 */
/**
 * 文件身份 + 尺寸（fileStamp 的分解版）。
 *
 * 增量续读要单独拿到 ino / ctime / size：ino 与 ctime 一起判断「这是不是同一个文件被追加」，
 * 整份 rename 改写会换 inode、外部就地改写会改 ctime —— 两种都必须退回全量读。
 */
export function fileParts(file) {
  try {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
  } catch {
    return null;
  }
}

/** 从字节偏移读到底；读不到返回 null（调用方据此退回全量）。 */
function readFrom(file, offset) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = size - offset;
    if (len <= 0) return "";
    const buf = Buffer.alloc(len);
    let read = 0;
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function fileStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null; // 文件不存在或读不到
  }
}

/** 为即将收进缓存的文本腾出空间：按 Map 插入顺序淘汰最久未用的条目。 */
function evictFor(bytes) {
  while (jsonlCache.size > 0 && jsonlCacheBytes + bytes > JSONL_CACHE_MAX_BYTES) {
    const oldest = jsonlCache.keys().next().value;
    if (oldest === undefined) break;
    const hit = jsonlCache.get(oldest);
    jsonlCacheBytes -= hit?.bytes ?? 0;
    jsonlCache.delete(oldest);
    jsonlCacheStats.evictions += 1;
  }
  return jsonlCacheBytes + bytes <= JSONL_CACHE_MAX_BYTES;
}

/** 让某个文件的缓存失效（本进程写过它时调用）。 */
export function invalidateReadCache(file) {
  const hit = jsonlCache.get(file);
  if (!hit) return false;
  jsonlCacheBytes -= hit.bytes;
  jsonlCache.delete(file);
  jsonlCacheStats.evictions += 1;
  return true;
}

/** 清空整个读缓存（测试用；也用于「我怀疑缓存脏了」的自救）。 */
export function clearReadCache() {
  jsonlCache.clear();
  jsonlCacheBytes = 0;
  jsonlCacheStats.hits = 0;
  jsonlCacheStats.misses = 0;
  jsonlCacheStats.reads = 0;
  jsonlCacheStats.evictions = 0;
  jsonlCacheStats.oversized = 0;
}

/** 读缓存的可观测状态（面板与守卫都用它 —— 优化不该是黑箱）。 */
export function readCacheStats() {
  return {
    files: jsonlCache.size,
    bytes: jsonlCacheBytes,
    maxBytes: JSONL_CACHE_MAX_BYTES,
    hits: jsonlCacheStats.hits,
    misses: jsonlCacheStats.misses,
    reads: jsonlCacheStats.reads,
    evictions: jsonlCacheStats.evictions,
    oversized: jsonlCacheStats.oversized,
  };
}

/**
 * 单次快照只读一遍账本（第 47 轮）。
 *
 * 为什么需要：`buildState` 一次会读同一份账本 3–5 遍（triage 读 evidenceLedger、selfAudit 读
 * recallHits、各模块各读 gates）。版本戳缓存只在「文件一个字节都没变」时才命中，所以只要
 * 文件在这几次读之间被写一下，同一份快照里就会同时出现两个时刻的数字 —— 这正是
 * A-DSH98「一个系统对同一个问题只能有一个答案」要禁止的。窗口缓存按「一次调用」命中，
 * 与 mtime 无关：窗口内同一份账本永远给同一个答案。
 */
let readSnapshot = null;

/** 在一个只读快照窗口里跑 fn：窗口内每份账本只读一次。嵌套调用复用外层窗口。 */
export function withReadSnapshot(fn) {
  if (readSnapshot) return fn();
  readSnapshot = new Map();
  try {
    return fn();
  } finally {
    readSnapshot = null;
  }
}

/** 行对象的浅拷贝：调用方可能改行，不能把缓存里的对象直接交出去。 */
function copyRow(row) {
  return row && typeof row === "object" && !Array.isArray(row) ? { ...row } : row;
}

/** 解析 JSONL 文本：坏行跳过并计数 —— 一行坏掉不该让整份历史消失。 */
function parseJsonlText(text, limit) {
  const rows = [];
  const badLines = [];
  let skipped = 0;
  let tailPartial = false;
  const lines = text.split(/\r?\n/);
  // 末行没有换行符时，它可能正是别人 append 到一半的那一行：appendJsonl 刻意不加锁
  // （加锁让 verify 从 2.0s 变 20.5s），而写一整行也不保证对读者原子。
  // 把它当坏行，等于把「别人正在写」报成「账本坏了」—— 面板会红、守卫会误判
  // （review-impl F9）。它单列成 tailPartial，既不静默也不算坏。
  const last = lines.length - 1;
  const lastInFlightCandidate = !text.endsWith("\n") && last >= 0 && lines[last] !== "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // 末行没有换行符时它可能正被别人写到一半：仍然如实计入 skipped/badLines
      // （「有一行读不出来」是事实），另外置 tailPartial 让上层能解释成因。
      // 首版把这种情况整个豁免成「不算坏行」，结果与 fuzz-state 的
      // 「跳过的行被如实计数（不静默）」直接冲突 —— 那是把「标注」做成了「豁免」。
      if (lastInFlightCandidate && i === last) tailPartial = true;
      skipped += 1;
      if (badLines.length < MAX_BAD_LINES_KEPT) badLines.push(line);
    }
  }
  const out = rows.length > limit ? rows.slice(rows.length - limit) : rows;
  return { rows: out, skipped, badLines, tailPartial };
}

export function readJsonl(file, limit = Infinity) {
  // 窗口内已经读过：直接给同一份答案（否则同一快照的数字会来自两个时刻）。
  if (readSnapshot && readSnapshot.has(file)) {
    const hit = readSnapshot.get(file);
    const seen = hit.rows.length > limit ? hit.rows.slice(hit.rows.length - limit) : hit.rows;
    return {
      rows: seen.map(copyRow),
      skipped: hit.skipped,
      badLines: hit.badLines.slice(),
      ...(hit.tailPartial === true ? { tailPartial: true } : {}),
    };
  }
  const stamp = fileStamp(file);
  // 「刚才还在」的证据有两个：进入函数时 stat 成功，或缓存里本来就有这份账本。
  // 这两种情况下读盘遇 ENOENT 都不是「新目录里还没建文件」，而是原子写窗口 /
  // 外部删除 —— 绝不能静默降级成空账本（A-172，work/tmp/audit-40.mjs 实测
  // rename 空窗里 3 行账本被读成 0 行）。
  const wasPresent = stamp !== null || jsonlCache.has(file);
  if (stamp !== null) {
    const hit = jsonlCache.get(file);
    // 只追加过（同 inode、变大、上次末尾在行边界）时，只解析新增的尾巴。
    // 为什么不用 ctime：Windows 上追加会更新 ctime（元数据变了），拿它当判据等于禁用增量。
    // 真正要排除的是「整份 rename 改写」——那会换 inode，ino 检查足够。
    if (hit && hit.stamp !== stamp && hit.tailOffset > 0 && hit.tailPartial !== true) {
      const parts = fileParts(file);
      const onlyAppended = !!parts && parts.ino === hit.ino && parts.size > hit.fileSize;
      if (onlyAppended) {
        const tail = readFrom(file, hit.tailOffset);
        if (tail !== null) {
          const parsedTail = parseJsonlText(tail, Infinity);
          const rows = hit.rows.concat(parsedTail.rows);
          const endsClean = tail.endsWith("\n");
          const bytes = hit.bytes + tail.length;
          invalidateReadCache(file);
          if (evictFor(bytes)) {
            jsonlCache.set(file, {
              stamp,
              rows,
              skipped: hit.skipped + parsedTail.skipped,
              badLines: hit.badLines.concat(parsedTail.badLines),
              tailPartial: parsedTail.tailPartial === true,
              bytes,
              fileSize: parts.size,
              ino: parts.ino,
              ctimeMs: parts.ctimeMs,
              tailOffset: endsClean ? parts.size : 0,
            });
            jsonlCacheBytes += bytes;
            jsonlCacheStats.hits += 1;
            const seen = rows.length > limit ? rows.slice(rows.length - limit) : rows;
            if (readSnapshot) {
              readSnapshot.set(file, {
                rows,
                skipped: hit.skipped + parsedTail.skipped,
                badLines: hit.badLines.concat(parsedTail.badLines),
                tailPartial: parsedTail.tailPartial === true,
              });
            }
            return {
              rows: seen.map(copyRow),
              skipped: hit.skipped + parsedTail.skipped,
              badLines: hit.badLines.concat(parsedTail.badLines),
              ...(parsedTail.tailPartial === true ? { tailPartial: true } : {}),
            };
          }
        }
      }
    }
    if (hit && hit.stamp === stamp) {
      jsonlCacheStats.hits += 1;
      // LRU：命中把它挪到 Map 末尾，长时间不用的条目才会被 evictFor 淘汰。
      jsonlCache.delete(file);
      jsonlCache.set(file, hit);
      const src = hit.rows.length > limit ? hit.rows.slice(hit.rows.length - limit) : hit.rows;
      return {
        rows: src.map(copyRow),
        skipped: hit.skipped,
        badLines: hit.badLines.slice(),
        ...(hit.tailPartial === true ? { tailPartial: true } : {}),
      };
    }
  }
  let text;
  let lastError;
  for (let attempt = 0; attempt < READ_ENOENT_RETRIES; attempt += 1) {
    try {
      text = fs.readFileSync(file, "utf8");
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      lastError = error;
      if (attempt < READ_ENOENT_RETRIES - 1) sleepSync(READ_ENOENT_WAIT_MS);
    }
  }
  if (text === undefined) {
    // 目录里从来没建过这份账本：空是合法答案（新状态目录 / 测试临时目录）。
    if (!wasPresent) {
      // 空账本也要登记：窗口内再读不该因为「刚好建成文件了」而换答案。
      if (readSnapshot) readSnapshot.set(file, { rows: [], skipped: 0, badLines: [] });
      return { rows: [], skipped: 0, badLines: [] };
    }
    // 本来有内容却读不到：抛出去，让上层显示「读取失败」而不是「0 条」。
    // 面板 computeState 有 try/catch，会把这条错误显示在顶部红条上。
    throw new Error(
      `账本读取时消失，拒绝当作空账本：${file}（原子写窗口或外部删除；原始错误 ${String(lastError?.message ?? lastError)}）`,
    );
  }
  jsonlCacheStats.misses += 1;
  jsonlCacheStats.reads += 1;
  const parsed = parseJsonlText(text, Infinity);
  // 版本戳变了要先把旧条目赶出去，否则 evictFor 会把旧 bytes 算两遍。
  invalidateReadCache(file);
  const oversized = text.length > JSONL_CACHE_MAX_SINGLE_BYTES;
  const fits = oversized ? false : evictFor(text.length);
  if (stamp !== null && fits) {
    const parts = fileParts(file);
    jsonlCache.set(file, {
      stamp,
      rows: parsed.rows,
      skipped: parsed.skipped,
      badLines: parsed.badLines,
      tailPartial: parsed.tailPartial === true,
      bytes: text.length,
      // 增量续读用：只有「末尾落在行边界」时才记字节偏移，否则记 0（下次强制全量）。
      fileSize: parts?.size ?? 0,
      ino: parts?.ino ?? -1,
      ctimeMs: parts?.ctimeMs ?? -1,
      tailOffset: text.endsWith("\n") && parts ? parts.size : 0,
    });
    jsonlCacheBytes += text.length;
  } else if (oversized) {
    // 明确计数，别让「这个文件为什么不缓存」变成猜谜。
    jsonlCacheStats.oversized += 1;
  }
  const src = parsed.rows.length > limit ? parsed.rows.slice(parsed.rows.length - limit) : parsed.rows;
  if (readSnapshot) {
    readSnapshot.set(file, {
      rows: parsed.rows,
      skipped: parsed.skipped,
      badLines: parsed.badLines,
      tailPartial: parsed.tailPartial === true,
    });
  }
  return {
    rows: src.map(copyRow),
    skipped: parsed.skipped,
    badLines: parsed.badLines.slice(),
    ...(parsed.tailPartial === true ? { tailPartial: true } : {}),
  };
}

/**
 * 每类状态行的最小必需字段（第 16 轮审查补，2026-11-30）。
 *
 * 为什么需要：`JSON.parse` 成功不等于这条数据能用。`{}`、`123`、`["a"]`、`{"id":null}`
 * 都能解析成功，却被当成正常行收下 —— 下游看到的是 `row.status === undefined`，
 * 于是它既不算 open 也不算关闭，triage 永远看不见它；`row.tool === undefined` 归一化成
 * 空字符串，永远匹配不到成功样本。这不是"数据坏了会报错"，是"数据坏了会消失"。
 *
 * 判据收得很低：只查「有没有这个键」和「值是不是空的」，不查业务合法性
 * （例如 status 是不是三个合法值之一）—— 那是各自模块的事，塞进这里会让
 * 新增状态时被迫改这里，反而变成第二个真相来源。
 */
const ROW_SHAPES = Object.freeze({
  [LAYOUT.pending]: ["id", "tool", "status"],
  [LAYOUT.gates]: ["tool", "kind", "ts"],
  [LAYOUT.evidenceLedger]: ["tool", "outcome"],
  [LAYOUT.events]: ["ts", "type"],
  [LAYOUT.objectives]: ["id", "status"],
  [LAYOUT.recallHits]: ["ts", "ids"],
});

/** 值层面的「有没有」：`null`、空串、空数组都算缺失。 */
function fieldOk(value, key) {
  if (value === undefined || value === null) return false;
  if (key === "ids") return Array.isArray(value) && value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return true;
}

/** 返回这条行缺哪些必需字段；空数组表示形状没问题。 */
export function rowShapeProblems(row, keys) {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return ["不是对象"];
  return keys.filter((key) => !fieldOk(row[key], key));
}

/**
 * 巡检所有 JSONL 状态文件的坏行数（第 15 轮）与形状异常行数（第 16 轮）。
 *
 * 第 15 轮的发现：`readJsonl` 一直老实返回 `{ rows, skipped }`，`bin/api-report.mjs` 的
 * API 文档也明确写着「`skipped > 0` 表示有坏行，**必须报出来**，静默跳过等于把损坏
 * 伪装成干净」—— 但 14 个调用点全都把 `skipped` 解构掉了。对比 `readJson` 的 `corrupt`
 * 有人用（`anchors.js:117`、`state.js:79`、`verify-host.mjs` 会报「⚠ 文件损坏」），
 * JSONL 这边从来没有这道闸。
 *
 * 第 16 轮补上半个缺口：解析成功但形状不对的行（`{}`、`123`、`{"id":null}`）同样会
 * 让记录静默消失，所以一并统计。两者分开报：解析失败是「文件被写坏」，
 * 形状异常是「写它的人没按格式写」，修法完全不同。
 *
 * 这里只统计、不修：坏行是数据，修它是人或 migrate 的事（自动修等于替人猜）。
 *
 * @param {string} stateRoot
 * @returns {{checked:Array, corrupt:Array, totalSkipped:number, totalBadShape:number, ok:boolean}}
 */
export function readJsonlHealth(stateRoot) {
  const checked = [];
  for (const [key, name] of Object.entries(LAYOUT)) {
    if (!String(name).endsWith(".jsonl")) continue;
    const file = at(stateRoot, name);
    try {
      const { rows, skipped } = readJsonl(file);
      const keys = ROW_SHAPES[name];
      let badShape = 0;
      const shapeSamples = [];
      if (keys) {
        for (const row of rows) {
          const problems = rowShapeProblems(row, keys);
          if (problems.length > 0) {
            badShape += 1;
            if (shapeSamples.length < 3) shapeSamples.push(problems.join("/"));
          }
        }
      }
      checked.push({ key, file: name, rows: rows.length, skipped, badShape, shapeSamples });
    } catch (error) {
      // 整个文件读不出来（权限/被占用）也算坏：它和「文件里没数据」是两件事。
      checked.push({ key, file: name, rows: 0, skipped: 0, badShape: 0, shapeSamples: [], error: String(error?.message ?? error) });
    }
  }
  const corrupt = checked.filter((x) => x.skipped > 0 || x.badShape > 0 || x.error);
  return {
    checked,
    corrupt,
    totalSkipped: checked.reduce((sum, x) => sum + x.skipped, 0),
    totalBadShape: checked.reduce((sum, x) => sum + x.badShape, 0),
    ok: corrupt.length === 0,
  };
}

/**
 * 有界增长：超过 keep 行就把前段搬进归档文件，主文件只留最近 keep 行。
 *
 * 存在理由（2026-11-29 实测）：`.state` 长到 487 KB，其中
 * gates.jsonl 165 KB / hypotheses.jsonl 137 KB / pending.jsonl 135 KB。
 * 这些都是**只增不删**的追加日志，而 `readJsonl` 每次读整个文件 ——
 * 一个"永不停止"的驱动器如果日志无界，跑几个月就会把磁盘和内存一起吃光。
 *
 * 归档不是删除：搬进 `<file>.archive.jsonl`，仍然可查、可追溯。
 * 返回值说清搬了几条、留了几条 —— 静默裁剪历史和静默丢数据是一回事。
 */
/**
 * 归档文件自己的行数上限（第 36 轮）。
 *
 * 存在理由（2026-12-02 实测）：gates 归档已 12496 行 / 2.26 MB，evidence-ledger 归档 2449 行。
 * 轮转只保证**活动文件**有界 —— 归档文件每次轮转都往同一个文件追加、自己永不轮转，
 * 「有界增长维护」其实只管了一半。超出的最旧行会被丢掉，丢了多少条如实报出来
 * （静默裁剪历史和静默丢数据是一回事）。
 */
export const ARCHIVE_KEEP = 50000;

/** 裁剪归档文件，只保留最近 keep 行。返回丢了多少条、留下多少条。 */
export function trimArchive(file, { keep = ARCHIVE_KEEP } = {}) {
  return withLockRetry(path.join(path.dirname(file), ".lock"), () => trimArchiveUnlocked(file, keep));
}

// 已经在锁里的调用方（rotateJsonl 就是）用这个：再取一次锁会自锁死。
// 导出它是因为 compactPending 也在锁内（它要把行搬进 pending.archive.jsonl，
// 那个文件在同一个 .state 目录 ⇒ 同一个锁文件，再取一次锁就是自锁死）。
export function trimArchiveUnlocked(file, keep = ARCHIVE_KEEP) {
  if (!fs.existsSync(file)) return { trimmed: 0, kept: 0 };
  const { rows, badLines } = readJsonl(file);
  if (rows.length <= keep) return { trimmed: 0, kept: rows.length };
  const cut = rows.length - keep;
  rewriteJsonlUnlocked(file, rows.slice(cut), badLines);
  return { trimmed: cut, kept: keep };
}

export function rotateJsonl(file, { keep = 4000, archiveFile = null } = {}) {
  // 整段进锁（2026-11-30 第 19 轮）：原来是「锁外读 → 再由 rewriteJsonl 取锁写」，
  // 与 driver.js 那个丢更新是同一个形状。维护每 5 分钟跑一次（见 lib/index.js 的
  // runMaintenance），正好撞上另一个进程 append 的那一行时，它会被这一步的 rewrite
  // 静默覆盖掉——被覆盖的行既不会报错，也不会留痕。
  return withLockRetry(path.join(path.dirname(file), ".lock"), () => rotateJsonlLocked(file, keep, archiveFile));
}

function rotateJsonlLocked(file, keep, archiveFile) {
  const { rows, skipped, badLines } = readJsonl(file);
  if (rows.length <= keep) {
    return { rotated: 0, kept: rows.length, archivedTo: null, skipped, badLines: badLines.length, archiveTrimmed: 0 };
  }
  const cut = rows.length - keep;
  const moved = rows.slice(0, cut);
  const kept = rows.slice(cut);
  const target = archiveFile ?? `${file}.archive.jsonl`;
  for (const row of moved) appendJsonl(target, row);
  // 第 36 轮：归档文件自己也要有界（ARCHIVE_KEEP）。活动文件有上限、归档没有，
  // 等于把「有界增长」只做了一半 —— 实测 gates 归档已 12496 行 / 2.26 MB。
  const trimmed = trimArchiveUnlocked(target);
  // 坏行不参与轮转，原样留在主文件末尾（第 22 轮）。搬进归档等于把「看不懂的行」
  // 混进「历史记录」里，而主文件里留着它，下一次 `audit` 才会继续报同一件事。
  rewriteJsonlUnlocked(file, kept, badLines);
  return { rotated: cut, kept: kept.length, archivedTo: target, skipped, badLines: badLines.length, archiveTrimmed: trimmed.trimmed };
}
export function rewriteJsonl(file, rows) {
  withLockRetry(path.join(path.dirname(file), ".lock"), () => rewriteJsonlUnlocked(file, rows));
}

// 已经在锁里的调用方（rotateJsonl 就是）用这个：再取一次锁会自锁死。
//
// badLines 是「解析失败的原始行」，原样附在末尾写回（第 22 轮）。不传就等于用
// 给定的 rows 完全替换文件 —— 那会把坏行抹掉，所以公开的 `rewriteJsonl` 只该被
// 「确实要整份替换」的地方调用；要「读改写」请用 `mutateJsonl`。
function rewriteJsonlUnlocked(file, rows, badLines = []) {
  const good = rows.map((row) => JSON.stringify(row));
  const all = [...good, ...badLines];
  writeAtomic(file, all.join("\n") + (all.length ? "\n" : ""));
}

/**
 * 在锁内完成「读全量 → 改 → 写回」。
 *
 * 为什么必须有它：`rewriteJsonl` 的锁只包住最后一笔写，而调用方真正要做的事是
 * 「读到当前状态 → 基于它决定改成什么 → 写回」。这三段里前两段在锁外，
 * 两个进程交错时，后写的一方带着**旧快照**覆盖掉先写的一方 —— 这是教科书式的丢更新。
 *
 * 实测（test/concurrency.test.mjs 第 3 段）：两个 worker 各自标记 10 行，
 * 锁只包住写的话，其中一方最终只剩 0 行。改成整段进锁后各自 10 行都在。
 *
 * mutate(rows) 返回数组 = 用返回值替换；返回 null/undefined = 这次不改。
 */
export function mutateJsonl(file, mutate) {
  return withLockRetry(path.join(path.dirname(file), ".lock"), () => {
    // 最多重做 3 次：每次重做都意味着「读完之后有人往里追加了行」。
    // 3 次还抢不到稳定快照，说明这个文件的追加压力异常，宁可报错让人看现场，
    // 也不要静默覆盖掉别人的行。
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const sizeBefore = fileSizeOrNull(file);
      const { rows, skipped, badLines } = readJsonl(file);
      const next = mutate(rows);
      if (!Array.isArray(next)) return { changed: false, count: rows.length, skipped, badLines: badLines.length };
      // 读完之后、覆盖之前，appendJsonl 可能已经追加了新行。writeAtomic 是整份 rename，
      // 会把那些行一起盖掉（review-impl F1：一条 append 只花几十微秒，窗口却是整个读改写）。
      // 文件变大 = 我们手里这份是旧的 → 重读重做，而不是覆盖。
      if (fileSizeOrNull(file) !== sizeBefore) continue;
      const good = next.map((row) => JSON.stringify(row));
      const all = [...good, ...badLines];
      writeAtomic(file, all.join("\n") + (all.length ? "\n" : ""));
      return { changed: true, count: next.length, skipped, badLines: badLines.length };
    }
    throw new Error(
      `mutateJsonl 连续 3 次在读写之间被追加打断（${file}）。这不正常：要么有进程在疯狂 append，要么锁没起作用。`,
    );
  });
}

/** 文件不存在当作 0 字节；读不到就抛（不要用 0 冒充「没变」）。 */
function fileSizeOrNull(file) {
  try {
    return fs.statSync(file).size;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
}

/**
 * 状态根目录解析。优先级：
 * 1. 显式配置 stateDir
 * 2. 环境变量 DSH_AUTONOMY_STATE
 * 3. <包目录>/.state
 */
export function resolveStateDir({ stateDir, packageRoot }) {
  const explicit =
    pickPath(stateDir, "stateDir") || pickPath(process.env.DSH_AUTONOMY_STATE, "DSH_AUTONOMY_STATE");
  if (explicit) return path.resolve(explicit);
  return path.join(packageRoot, ".state");
}

/**
 * 只接受字符串路径；对象 / 数字 / 布尔一律抛错。
 *
 * 以前这里是 `String(stateDir || "")`：配置里写成 `stateDir: {}` 时，`String({})`
 * 得到 "[object Object]"，于是 `path.resolve` 在仓库里凭空长出一个叫
 * "[object Object]" 的目录，状态被写进去，而人以为写到了配置的位置。
 * 配置写错必须当场响 —— 悄悄换个地方存，比直接失败危险得多。
 */
function pickPath(value, label) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new TypeError(`${label} 必须是字符串路径，收到 ${Object.prototype.toString.call(value)}`);
  }
  return value.trim();
}

/**
 * 老文件名 → 新文件名的迁移表。
 *
 * 只在**新文件不存在、旧文件存在**时重命名（同目录 rename，Windows 上也原子）。
 * 重复调用是幂等的：迁移过一次之后旧文件不在了，直接返回空数组。
 */
const LEGACY_FILES = [["evidence-ledger.jsonl", "hypotheses.jsonl"]];

/** 迁移历史文件名，返回实际发生的迁移列表（空数组表示无事可做）。 */
export function migrateLegacyFiles(stateRoot) {
  const moved = [];
  if (!stateRoot || typeof stateRoot !== "string") return moved;
  for (const [next, prev] of LEGACY_FILES) {
    const nextPath = path.join(stateRoot, next);
    const prevPath = path.join(stateRoot, prev);
    try {
      // 没有旧文件就不创建 .lock —— 启动路径每次都跑迁移，不能把空状态目录也弄脏。
      if (!fs.existsSync(prevPath)) continue;
      withLockRetry(path.join(stateRoot, ".lock"), () => {
        // 进锁后重查：另一个进程可能已经在锁外判断与抢锁之间完成了迁移。
        if (!fs.existsSync(prevPath)) return;
        if (!fs.existsSync(nextPath)) {
          fs.renameSync(prevPath, nextPath);
          // 第 39 轮：迁移也是写出口。旧名可能刚被读过（缓存里留着旧内容），
          // 新名此后会被 readJsonl 读到，两边都必须失效，否则同进程内读到迁移前的行。
          invalidateReadCache(prevPath);
          invalidateReadCache(nextPath);
          moved.push(`${prev} -> ${next}`);
          return;
        }
        // 两份并存：说明改名之后又有旧代码写过旧文件（真机上换 bundle 前就有这个窗口）。
        // 不能"跳过"—— 那样旧文件里的新记录永远读不到，两份账本各自长。
        // 做法是把旧文件里新文件没有的行追加过去，然后删旧文件：按整行去重，
        // 同一行（同一次调用）重复出现没有意义。
        const nextText = fs.readFileSync(nextPath, "utf8");
        const seen = new Set(nextText.split("\n").map((line) => line.trim()).filter(Boolean));
        const extra = fs
          .readFileSync(prevPath, "utf8")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line && !seen.has(line));
        if (extra.length) {
          const tail = nextText.endsWith("\n") || nextText === "" ? "" : "\n";
          fs.appendFileSync(nextPath, redact(tail + extra.join("\n") + "\n"), "utf8");
          invalidateReadCache(nextPath);
        }
        fs.rmSync(prevPath, { force: true });
        invalidateReadCache(prevPath);
        moved.push(`${prev} -> ${next}（合并 ${extra.length} 行）`);
      });
    } catch {
      // 迁移失败不是致命错误：新文件会重新长出来，旧数据留在原地，人能看到两份。
    }
  }
  return moved;
}

/** 把状态目录下的相对名展开成绝对路径。 */
export function at(stateRoot, ...parts) {
  return path.join(stateRoot, ...parts);
}

/** 统计目录大小，给"上下文经济学"和面板用。 */
export function dirSize(dir) {
  let total = 0;
  let files = 0;
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        try {
          total += fs.statSync(full).size;
          files += 1;
        } catch {
          /* 文件在遍历中被删，忽略 */
        }
      }
    }
  };
  walk(dir);
  return { bytes: total, files };
}

/** 同步睡眠 —— 等锁时用。Atomics.wait 是 Node 内建，不引第三方依赖。 */
function sleepSync(ms) {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

/**
 * 按**锁文件路径**互斥。抢不到返回 `{ran:false}`，由调用方决定等还是放弃。
 *
 * 2026-11-29：这个函数写了很久却零调用，直到「覆盖审计」把它列出来才看见。
 * 当初的注释写的是"重建索引"，但真正需要它的地方是 `appendJsonl` / `rewriteJsonl` ——
 * `appendJsonl` 上面那句「单进程宿主，appendFileSync 足够」是错的：
 * **插件与 CLI 是两个进程**。`rewriteJsonl` 走 tmp+rename，并发时后写的会整份
 * 覆盖先写的 —— 丢的不是一行日志，是一次状态流转（比如刚关闭的假设又变回 open）。
 */
const LOCK_NONCE = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * 锁文件里记着持有者标识。读不出来时按「有人持有」处理 —— 宁可多等一轮，
 * 也不要在读文件失败时把别人的锁当成僵死锁抢走。
 */
function lockHolderAlive(lock) {
  try {
    const text = fs.readFileSync(lock, "utf8").trim();
    const pid = Number.parseInt(text.split("-")[0], 10);
    if (!Number.isFinite(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  } catch {
    return true;
  }
}

export function withLockPath(lock, fn) {
  ensureDir(path.dirname(lock));
  let handle;
  let mine = false;
  try {
    handle = fs.openSync(lock, "wx");
    fs.writeSync(handle, LOCK_NONCE);
    mine = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    // 锁存在：先看是不是僵死锁（> 30 秒，且持有者进程确实不在了）。进程被 kill 时不会有人删锁。
    try {
      const age = Date.now() - fs.statSync(lock).mtimeMs;
      if (age < 30_000) return { ran: false, reason: "locked" };
      if (lockHolderAlive(lock)) return { ran: false, reason: "locked" };
      // 抢占必须原子：rename 只有一个进程能成功，其余人拿 ENOENT 直接放弃。
      const stale = `${lock}.stale.${LOCK_NONCE}`;
      try {
        fs.renameSync(lock, stale);
        fs.rmSync(stale, { force: true });
      } catch {
        return { ran: false, reason: "locked" };
      }
      handle = fs.openSync(lock, "wx");
      fs.writeSync(handle, LOCK_NONCE);
      mine = true;
    } catch {
      return { ran: false, reason: "locked" };
    }
  }
  try {
    return { ran: true, value: fn() };
  } finally {
    try {
      fs.closeSync(handle);
    } catch {
      /* ignore */
    }
    if (mine) {
      // 只删自己的：锁被判定僵死并换过主人时，这里会读到别人的标识，那就什么都别删。
      try {
        if (fs.readFileSync(lock, "utf8") === LOCK_NONCE) fs.rmSync(lock, { force: true });
      } catch {
        /* 锁已经被别人清掉了，没东西可删 */
      }
    }
  }
}

/** 兼容旧签名：锁落在状态目录根。 */
export function withLock(stateRoot, fn) {
  return withLockPath(path.join(stateRoot, ".lock"), fn);
}

/**
 * 按「文件所在目录」加锁 —— 与 `mutateJsonl` 用的是**同一把锁**。
 *
 * 为什么必须有这个而不是用 `withLock(stateRoot, …)`：`mutateJsonl` 的锁是
 * `dirname(file)/.lock`（见上），而 `withLock` 锁的是 `stateRoot/.lock`。锚点分片在
 * `stateRoot/anchors/*.jsonl`，两把锁不同名 —— 拿 `withLock` 去护「算 id + 追加」时
 * 与同目录的整份改写**根本不互斥**，看起来加了锁，实际什么都没挡住（第 50 轮外部审查 F3 的复现里，
 * 换成 withFileLock 之前 4 个进程并发首写全部拿到 A-001）。
 */
export function withFileLock(file, fn) {
  // 等到 2 秒再放弃：宿主的锁是「创建/删除一个文件」，实测单次临界区只有几毫秒，
  // 但 8 个进程同时抢时默认的 500ms 会让一半写入直接失败（第 50 轮复现：8 进程 4 条成功，
  // 另外 4 条抛「被另一个实例占用」）。写锚点/建假设都是低频操作，多等一会儿比劝用户重试好。
  return withLockRetry(path.join(path.dirname(file), ".lock"), fn, { tries: 40, waitMs: 50 });
}

/**
 * 抢不到就等，等不到就抛。
 *
 * 写入路径用这个而不是静默跳过：丢掉一次「假设已关闭」比让用户重试一次糟得多。
 * 抛出的错误里带锁路径与等待时长 —— 「写入失败」四个字救不了任何人。
 */
export function withLockRetry(lock, fn, { tries = 10, waitMs = 50 } = {}) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const result = withLockPath(lock, fn);
    if (result.ran) return result.value;
    sleepSync(waitMs);
  }
  throw new Error(
    `状态目录被另一个实例占用超过 ${tries * waitMs}ms（锁：${lock}）。稍后重试，或关掉另一个正在写状态的进程。`,
  );
}
