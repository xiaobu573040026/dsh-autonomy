/**
 * state.js —— 一份状态快照，所有入口共用。
 *
 * 为什么要有这个文件（2026-11-29 审查）：
 * `/dsh-autonomy/api/state`（面板）与 `autonomy status --json`（命令行）原本各写一份
 * 「读什么、叫什么名字」，两份立刻分叉：
 *   ① 面板用 `loadObjectives(stateRoot, { includeClosed: true })`，CLI 用 `loadObjectives(stateRoot)`
 *      —— 同一条已关闭目标在面板里看得见、在 CLI 里看不见；
 *   ② CLI 完全没有 `registration` / `unresolvedL2` / `pinned` / `gateCount`，
 *      于是用户用命令行自查时**看不到「8 个工具没注册成功」这种最要紧的事**（F5/F6 的现场）；
 *   ③ 字段名不同，脚本处理两边要写两套。
 *
 * 判据：一个系统对同一个问题只该有一个答案。三处入口（面板 / CLI / 工具的 autonomy_state）
 * 可以有不同的**排版**，但不能有不同的**数字**。
 *
 * 注意这里是**纯读**：`loadKpi` 内部重算但不落盘（A-DSH38 的同族问题 —— 读不该改变被读的东西）。
 */
import { at, readCacheStats, readJson, readJsonl, withReadSnapshot, LAYOUT } from "./store.js";
import { loadAnchors } from "./anchors.js";
import { loadPending, unresolvedL2 } from "./gate.js";
import { loadKpi } from "./economics.js";
import { loadObjectives, loadSteps } from "./driver.js";
import { renderPinned } from "./kb.js";
import { catalogWriteStats, loadCatalog } from "./catalog.js";
import { triagePending } from "./triage.js";
import { selfAudit } from "./selfaudit.js";
import { archiveCacheStats, archiveStats } from "./archive.js";

/**
 * 找出「数据最后一次变化」的时刻（第 25 轮审查，2026-12-01）。
 *
 * 为什么要有它：buildState 返回的 `at` 是**读取时刻**（我什么时候来读的），
 * 面板把它显示成「快照 09:05:12」，读起来像「数据是 09:05 的」——
 * 可插件卡住两小时不动时，`at` 每次读都是现在，页面照样显示一个新鲜时间戳。
 * 读取时刻与数据时刻是两个量，混为一谈就是在假装新鲜。
 *
 * 取哪几个来源：gates（每次闸门判定都写）与 events（假设/锚点/目标变动都写）。
 * 两个都覆盖不了「什么活动都没有」—— 那时候数据本来就该是旧的，
 * 所以这个值不是「系统健康度」，只是「数字是什么时候的」。
 */
function latestActivityTs(rowGroups) {
  let best = null;
  let bestMs = -Infinity;
  for (const rows of rowGroups) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const ts = row?.ts;
      if (typeof ts !== "string") continue;
      const ms = Date.parse(ts);
      if (!Number.isFinite(ms) || ms <= bestMs) continue;
      bestMs = ms;
      best = ts;
    }
  }
  return best;
}

/**
 * @param {string} stateRoot
 * @param {object} config 生效配置（插件运行时传自己的 config；CLI 传 loadConfig() 的结果）
 */
export function buildState(stateRoot, config = {}) {
  // 一次快照 = 一个只读窗口：窗口内每份账本只读一次，数字不会一半来自 t0、一半来自 t1（A-DSH98）。
  return withReadSnapshot(() => collectState(stateRoot, config));
}

function collectState(stateRoot, config = {}) {
  const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
  const events = readJsonl(at(stateRoot, LAYOUT.events)).rows;
  const anchors = loadAnchors(stateRoot);
  const registration = readJson(at(stateRoot, LAYOUT.registration), null);
  const pending = loadPending(stateRoot);
  // 数据时刻：最后一次有写入的时刻（读取时刻另算，两者不混）。
  const dataAt = latestActivityTs([gates, events]);
  const dataAgeMs = dataAt ? Math.max(0, Date.now() - Date.parse(dataAt)) : null;
  return {
    // 读取时刻：这份快照是什么时候算出来的。
    at: new Date().toISOString(),
    // 数据时刻：底层记录最后一次变化是什么时候。空库时为 null（不是 0、不是现在）。
    dataAt,
    // 数据年龄（毫秒）：没有数据时为 null。
    dataAgeMs,
    stateRoot,
    config,
    // includeClosed: true —— 「做完的事也要能查到」是 CLI 与面板共同的要求，
    // 之前 CLI 不带这个参数，于是 done 的目标在命令行里消失。
    objectives: loadObjectives(stateRoot, { includeClosed: true }),
    // pending 不传 sessionId：这里是「全库视图」，会话隔离只影响闸门判定，不影响清点。
    pending,
    // 分诊只在内存里算，不落盘（读不该改变被读的东西）。
    // 面板据此告诉用户「这 N 条里有几条其实可以关掉」，而不是让人对着一堆
    // 「本次 ops_bash 以 error 结束」自己去猜哪条还算数。
    triage: triagePending({
      pending,
      gates,
      records: readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows,
    }).summary,
    // 自检同样只在内存里算。面板要回答的是「这套机制现在有没有在骗自己」，
    // 光看锚点数、未决数这些"存量指标"看不出来 —— 必须有一套主动巡检的判据。
    // 只取 score + 计数，不把七项明细全塞进快照（那是 autonomy_audit 的活）。
    audit: (() => {
      try {
        const result = selfAudit(stateRoot);
        return {
          ...result.score,
          verdict: result.verdict,
          // 最该看的那一条（severity 权重：bad > warn > ok），面板拿它当一行摘要。
          top: result.checks
            .filter((check) => check.severity !== "ok" && check.count > 0)
            .sort((a, b) => (a.severity === "bad" ? -1 : 1) - (b.severity === "bad" ? -1 : 1))[0]?.title ?? null,
        };
      } catch (error) {
        // 第 41 轮：自检读失败是真失败，不能把「账本读取时消失」降级成 audit=null。
        throw new Error("自检统计读取失败：" + String(error?.message ?? error));
      }
    })(),
    kpi: loadKpi(stateRoot),
    // 第 42 轮：状态快照是只读入口；PINNED.md 由 pre-step / pinned 命令显式刷新，不许轮询顺手写盘。
    pinned: renderPinned(stateRoot, { persist: false }),
    steps: loadSteps(stateRoot),
    // 面板必须能看见「工具到底注册成功没有」—— F5/F6 的直接证据，
    // 也决定了当前闸门是真在拦还是已降级（A-DSH57 装上了 ≠ 启用了）。
    registration: registration.value ?? null,
    registrationReadFailed: registration.corrupt === true,
    tools: loadCatalog(stateRoot),
    unresolvedL2: unresolvedL2(stateRoot, { limit: 10 }),
    anchorCount: anchors.length,
    gateCount: gates.length,
    gateLatest: gates.at(-1) ?? null,
    // 第 36 轮：归档统计 —— 上面的 gateCount / triage / kpi 都只算**活动窗口**
    // （轮转后主文件只留最近 N 行）。归档里的历史行存在，但不在这些数字里。
    // 面板必须能说出这件事，否则用户会把「活动窗口」误当成「全部历史」。
    archives: (() => {
      try {
        const out = {};
        for (const key of ["gates", "evidenceLedger", "pending"]) {
          const stats = archiveStats(stateRoot, LAYOUT[key]);
          if (stats.rows > 0) out[key] = stats;
        }
        return out;
      } catch (error) {
        // 第 41 轮：归档读失败不等于「没有归档」，不能降级成 {}。
        throw new Error("归档统计读取失败：" + String(error?.message ?? error));
      }
    })(),
    // 第 41 轮：缓存优化不能是黑箱。命中率、驱逐、超大文件、退出 flush 钩子
    // 只从 buildState 这一份快照发出，面板与 CLI 不再各算一份（A-DSH25 / A-DSH98）。
    cacheHealth: {
      readJsonl: readCacheStats(),
      catalog: catalogWriteStats(stateRoot),
      archive: archiveCacheStats(),
    },
  };
}
