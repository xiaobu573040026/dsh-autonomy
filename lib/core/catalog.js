/**
 * 工具自发现。
 *
 * 诚实前提（实测得出）：宿主的 ctx.tools 只暴露 register/guard/checkGuards/restrict，
 * **没有确认有 list/枚举接口**。所以这里不假装能"枚举注册表"，改用两条可用的信号：
 *
 *  1. 被动：从 tools/pre-execute + tools/result 观测每一次真实调用
 *     → 每个工具的调用数、成功率、典型参数形态、失败模式。
 *     这比静态清单更有用：它能发现"这个工具在这个环境里总是失败"（E3 环境错）。
 *  2. 主动：运行时探测 ctx.tools 上有没有可枚举的键（ownKeys），有就登记，
 *     没有就标记 probe:false，不编造。
 *
 * 输出的 tools.json 是"什么时候该用"的说明书 —— 每个工具一条 usage 建议，
 * 由观测数据推导，不是抄文档。
 */

import fs from "node:fs";
import { LAYOUT, at, fileStamp, readJson, writeJson, readJsonl } from "./store.js";
import { OUTCOME } from "./judge.js";

/* ------------------------------------------------------------------ 工具名合法性
 *
 * 宿主传进来的 `execution.name` 是**任意文本**，不是可信的工具名。
 * 第 37 轮实测：tools.json 的 82 个条目里有一个 name 是 **613 字符的 assistant 消息**
 * （内容还带 acp 标签与换行）—— 宿主把一条聊天记录当成工具调用送进了 tools/pre-execute。
 *
 * 后果有两条，都很贵：
 *  1. entries 是以 name 为键的 ⇒ 每来一条这样的消息就多一个键 ⇒ 账本无界增长；
 *  2. 名字会被渲染进 Markdown 表格（renderCatalog）与面板 ⇒ 换行与超长会破版。
 *
 * 所以名字必须先过白名单：合法工具名是 [A-Za-z0-9_.-] 且不超过 64 字符
 * （mcp__server__tool、ops_bash、read_image 都满足）。
 * 不合法的名字**不进 entries**，只记一条计数 + 一段清洗过的样本（清洗是为了不把
 * 任意文本原样存进账本再渲染出去）。
 */
const TOOL_NAME_RE = /^[A-Za-z0-9_.\-]{1,64}$/;

/** 这个名字像不像一个工具名？（不判定工具是否存在，只判定形状合法。） */
export function isValidToolName(name) {
  return TOOL_NAME_RE.test(String(name ?? ""));
}

/** 样本清洗：只留可打印的白名单字符，别的换成 ·，并截断到 80 字符。 */
function sanitizeSample(raw) {
  const cleaned = String(raw ?? "").replace(/[^A-Za-z0-9_.\-:\/ ]/g, "·").replace(/\s+/g, " ").trim();
  return { len: String(raw ?? "").length, sample: cleaned.slice(0, 80) };
}

/* ------------------------------------------------------------------ 内存真源 + 写盘节流
 *
 * 第 37 轮实测（bench，真实函数、真实 46 KB 文件）：
 *   observeToolCall + observeToolResult = **16.461 ms / 每次工具调用**（同步阻塞宿主主线程），
 *   历史 14066 次调用 ≈ 1.31 GB 写放大（每次全量 parse + stringify + 原子写）。
 *
 * 修法不是"少记点数据"，而是**把真源从磁盘搬到内存**：读走缓存（免费、且总是最新），
 * 写走节流（每 20 次或每 5 秒落盘一次），读侧与维护点再强制 flush。
 * 代价：进程猝死会丢最近 ≤20 次的**观测统计**（不是账本真相，账本在别处）。
 */
const cache = new Map(); // stateRoot -> catalog
const cacheMeta = new Map(); // stateRoot -> { mtimeMs }
const pending = new Map(); // stateRoot -> { count, lastWrite }
const writeStats = new Map(); // stateRoot -> { writes }
let exitHookRegistered = false;

/** 落盘节流：每满这么多条就写一次。 */
export const CATALOG_FLUSH_EVERY = 20;
/** 或者距上次落盘超过这么久也写一次（低频调用时靠它保证不长期滞后）。 */
export const CATALOG_FLUSH_INTERVAL_MS = 5000;

/**
 * 第 40 轮：正常退出前把节流里没落盘的观测统计写回去。
 *
 * `work/tmp/audit-40.mjs` (d) 实测：3 次 observeToolCall 后直接 process.exit(0)，
 * 磁盘上 `entries.exit_probe_tool.calls` 是 0；显式 flush 才是 3。
 * `process.once("exit", ...)` 覆盖 process.exit() 与正常跑完退出；SIGKILL、
 * 宿主硬崩溃仍然丢最近 ≤20 次统计（这个代价写在 docs/state-schema.md §2.1）。
 * exit 事件里只允许同步操作，flushCatalog 走的正是同步 writeJson。
 */
function flushAllCatalogs() {
  for (const key of [...pending.keys()]) {
    const p = pending.get(key);
    if (!p || p.count === 0) continue;
    try {
      // 测试临时目录常被清掉；目录没了就别在退出钩子里把它 recreate 出来。
      if (!fs.existsSync(key)) {
        pending.delete(key);
        continue;
      }
      flushCatalog(key, { force: true });
    } catch {
      // 退出钩子不能抛：它抛了会盖掉进程原本的退出原因。
    }
  }
}
process.once("exit", flushAllCatalogs);
exitHookRegistered = true;

// 第 46 轮：`mtimeOf()` 已删除。
// 它返回裸 mtimeMs，配合 `<=` 比较时，同一毫秒内的改写会被判成「没变」。
// 现在全仓只有 store.js 的 fileStamp() 一个版本戳判据 —— 一个系统对同一个问题只一个答案。

function emptyCatalog() {
  return { version: 1, builtAt: null, probe: null, entries: {} };
}

/** 把不合法的历史条目清出去（读盘后做一次，脏数据只此一次机会）。 */
function sanitizeEntries(catalog) {
  const entries = catalog.entries ?? {};
  if (Array.isArray(catalog.knownNames)) {
    catalog.knownNames = catalog.knownNames.filter((name) => isValidToolName(name));
  }
  const bad = Object.keys(entries).filter((name) => !isValidToolName(name));
  if (!bad.length) return catalog;
  for (const name of bad) {
    catalog.ignoredCount = (catalog.ignoredCount ?? 0) + 1;
    catalog.ignoredSamples = [...(catalog.ignoredSamples ?? []), sanitizeSample(name)].slice(-3);
    delete entries[name];
  }
  catalog.entries = entries;
  return catalog;
}

/**
 * 读工具目录。优先用内存真源（面板 5 秒轮询时零写盘、且总是最新）。
 * 外部改动检测：磁盘比缓存新、或文件被删了 ⇒ 以磁盘为准（多进程场景不瞎）。
 */
export function loadCatalog(stateRoot) {
  const key = String(stateRoot);
  const file = at(stateRoot, LAYOUT.tools);
  // 用四元组版本戳而不是单 mtime：`<=` 比较在同毫秒改写时会误判「没变」。
  // stamp 为 null 表示文件不存在 —— 与「缓存里也标记不存在」是同一个状态，可以复用。
  const stamp = fileStamp(file);
  const cached = cache.get(key);
  if (cached) {
    const meta = cacheMeta.get(key);
    if (meta) {
      // 完全相等才复用：null===null 表示「磁盘上没有、缓存也标记没有」——
      // 这一条很关键：新目录的第一次观测就是这种状态，若在这里作废缓存，
      // 每读一次就丢一次统计（实测 50 次调用只剩 31 次）。
      // 缓存里有、磁盘上没了（stamp 变 null）⇒ 文件被删 ⇒ 以磁盘为准，落到下面作废。
      if (meta.stamp === stamp) return cached;
    }
    // 文件被别人改过（或被删）⇒ 缓存作废，重新以磁盘为准。
    //
    // 但内存里可能还攒着没落盘的统计（pending）。磁盘已经不是刚才那份了，
    // 这时再整份写回就是覆盖别人的修改 —— 宁可丢自己的增量，也不能改别人的文件。
    // 丢多少必须看得见（staleDrops），否则「统计偶尔少几次」这种账永远查不清
    //（第 50 轮外部审查 F4）。
    const inflight = pending.get(key);
    if (inflight && inflight.count > 0) {
      bumpStaleDrop(key, inflight.count);
      inflight.count = 0;
      inflight.lastWrite = Date.now();
    }
    cache.delete(key);
    cacheMeta.delete(key);
  }
  const { value } = readJson(file, null);
  const catalog = value && typeof value === "object" ? value : emptyCatalog();
  catalog.entries = catalog.entries ?? {};
  sanitizeEntries(catalog);
  cache.set(key, catalog);
  cacheMeta.set(key, { stamp });
  return catalog;
}

/** 立即落盘（显式用；平时走节流）。 */
export function saveCatalog(stateRoot, catalog) {
  catalog.builtAt = new Date().toISOString();
  const file = at(stateRoot, LAYOUT.tools);
  writeJson(file, catalog);
  cache.set(String(stateRoot), catalog);
  cacheMeta.set(String(stateRoot), { stamp: fileStamp(file) });
  const key = String(stateRoot);
  const prev = writeStats.get(key) ?? { writes: 0 };
  writeStats.set(key, { ...prev, writes: (prev.writes ?? 0) + 1 });
  return catalog;
}

/** 标记有未落盘的变更；到阈值就写。 */
function markDirty(stateRoot) {
  const key = String(stateRoot);
  const p = pending.get(key) ?? { count: 0, lastWrite: Date.now() };
  p.count += 1;
  pending.set(key, p);
  if (p.count >= CATALOG_FLUSH_EVERY || Date.now() - p.lastWrite >= CATALOG_FLUSH_INTERVAL_MS) {
    flushCatalog(stateRoot, { force: true });
  }
}

/**
 * 把内存里的统计落盘。
 * force=false 时只在「攒够条数或超了时间窗」时才真写。
 * 返回是否真的写了盘。
 */
export function flushCatalog(stateRoot, { force = true } = {}) {
  const key = String(stateRoot);
  const p = pending.get(key);
  if (!p || p.count === 0) return false;
  const due = p.count >= CATALOG_FLUSH_EVERY || Date.now() - p.lastWrite >= CATALOG_FLUSH_INTERVAL_MS;
  if (!force && !due) return false;
  const catalog = cache.get(key);
  if (!catalog) {
    pending.delete(key);
    return false;
  }
  // 写前再确认一次：这中间别人可能写过 tools.json（真宿主里插件与 CLI 是两个进程）。
  // 版本戳不一致就不写 —— 整份覆盖会把别人刚加的条目抹掉（第 50 轮外部审查 F4）。
  const meta = cacheMeta.get(key);
  const stamp = fileStamp(at(stateRoot, LAYOUT.tools));
  if (!meta || meta.stamp !== stamp) {
    bumpStaleDrop(key, p.count);
    p.count = 0;
    p.lastWrite = Date.now();
    cache.delete(key);
    cacheMeta.delete(key);
    return false;
  }
  saveCatalog(stateRoot, catalog);
  p.count = 0;
  p.lastWrite = Date.now();
  return true;
}

/** 写盘次数统计（守卫用：写放大必须肉眼可见地降下来）。 */
export function catalogWriteStats(stateRoot) {
  const key = String(stateRoot);
  return {
    writes: writeStats.get(key)?.writes ?? 0,
    pending: pending.get(key)?.count ?? 0,
    staleDrops: writeStats.get(key)?.staleDrops ?? 0,
    exitHookRegistered,
  };
}

function bumpStaleDrop(key, count) {
  if (!(count > 0)) return;
  const prev = writeStats.get(key) ?? { writes: 0 };
  writeStats.set(key, { ...prev, writes: prev.writes ?? 0, staleDrops: (prev.staleDrops ?? 0) + count });
}

const SEED_USAGE = {
  pwsh: "Windows 原生终端。PowerShell / 文件 / 进程 / 网络 / 包管理一律走这里。",
  bash: "Linux 侧 shell。WSL 用 `wsl.exe -- bash -lc '...'` 从 pwsh 进入。",
  read: "读文本文件唯一正确方式。不要用 cat/sed/head/tail。",
  write: "新建或整体覆盖 UTF-8 文本文件。覆盖前先 read。",
  edit: "定点替换已有文件内容。改前必须 read 过。",
  glob: "按路径模式找文件。不要用 shell find。",
  grep: "搜文件内容。不要用 shell grep/rg。",
  web_search: "外部情报，返回候选 URL，不抓正文。",
  web_fetch: "抓单个 URL 正文。搜索之后才用。",
  research: "需要多来源交叉验证时用，一次给证据包。",
  route_task: "遇到不熟悉的样本/技术先路由，它会指定先读哪篇 reference。",
  read_reference: "读方法论 reference。没读过就下结论会被 record_finding 拒。",
  ig5_open: "静态分析入口，先开再问。",
  toolbox: "外部工具目录与安装状态。缺工具先查这里。",
  skill: "任务匹配某个 skill 时先加载，不要凭记忆执行。",
};

/**
 * 运行时探测宿主工具注册表。
 * 只做只读探测，任何异常都吞掉并返回 {ok:false, reason}，绝不因为探测失败影响主流程。
 */
export function probeToolRegistry(tools) {
  if (!tools || typeof tools !== "object") return { ok: false, reason: "tools 服务不可用" };
  let keys;
  try {
    keys = Object.keys(tools).filter((key) => !key.startsWith("_") && typeof tools[key] === "function");
  } catch (error) {
    return { ok: false, reason: `ownKeys 失败：${String(error?.message ?? error)}` };
  }
  const KNOWN = ["register", "guard", "checkGuards", "restrict", "get", "list", "entries", "keys", "has"];
  const enumerable = keys.filter((key) => ["list", "entries", "keys", "all", "values"].includes(key));
  return {
    ok: enumerable.length > 0,
    reason: enumerable.length ? "" : `未发现可枚举接口（可见方法：${keys.join(",") || "无"}）`,
    methods: keys,
    known: KNOWN.filter((key) => keys.includes(key)),
    enumerable,
  };
}

/** 观测一次调用。 */
export function observeToolCall(stateRoot, execution) {
  const catalog = loadCatalog(stateRoot);
  const raw = String(execution?.name ?? "");
  const name = raw.trim();
  if (!name) return catalog;
  // 名字不像工具名 ⇒ 不进 entries（第 37 轮实测：宿主把一条 613 字符的 assistant 消息
  // 当成工具调用送进了 tools/pre-execute，那条消息至今还在 entries 里当"工具名"）。
  // entries 以 name 为键 ⇒ 不拦住就等于每来一条消息多一个键，账本无界；
  // 而名字还会被渲染进 Markdown 表格，换行与超长会破版。
  // 只留计数 + 清洗过的样本：不让账本无界，也不把任意文本原样存下来再渲染出去。
  if (!isValidToolName(name)) {
    catalog.ignoredCount = (catalog.ignoredCount ?? 0) + 1;
    catalog.ignoredSamples = [...(catalog.ignoredSamples ?? []), sanitizeSample(raw)].slice(-3);
    markDirty(stateRoot);
    return catalog;
  }
  const entry = catalog.entries[name] ?? {
    name,
    calls: 0,
    ok: 0,
    fail: 0,
    outcomes: {},
    firstSeen: new Date().toISOString(),
    usage: SEED_USAGE[name] ?? "",
    argShapes: [],
    failureModes: [],
  };
  entry.calls += 1;
  entry.lastSeen = new Date().toISOString();
  const shape = Object.keys(execution?.arguments ?? {}).sort().join(",");
  if (shape && !entry.argShapes.includes(shape)) entry.argShapes = [...entry.argShapes, shape].slice(-5);
  catalog.entries[name] = entry;
  markDirty(stateRoot);
  return catalog;
}

/** 观测一次结果。 */
export function observeToolResult(stateRoot, execution, outcome, signals) {
  const catalog = loadCatalog(stateRoot);
  const name = String(execution?.name ?? "").trim();
  const entry = catalog.entries[name];
  if (!entry) return catalog;
  entry.outcomes[outcome] = (entry.outcomes[outcome] ?? 0) + 1;
  if (outcome === OUTCOME.OK) entry.ok += 1;
  else {
    entry.fail += 1;
    const mode = `${outcome}:${(signals ?? []).slice(0, 2).join(",") || "无信号"}`;
    if (!entry.failureModes.includes(mode)) entry.failureModes = [...entry.failureModes, mode].slice(-6);
  }
  entry.successRate = entry.calls ? Number((entry.ok / entry.calls).toFixed(3)) : null;
  // 环境级不可用判定：连续失败且从未成功 —— 这是 E3 环境错的强信号，
  // 但仍然只是"暂不可用"，不是"不存在"（第二十原则：否定之前至少试 3 个样本）。
  entry.verdict =
    entry.calls >= 3 && entry.ok === 0
      ? "suspect-unusable（≥3 次全失败：可能是环境限制，不是能力不存在）"
      : entry.fail > 0 && entry.ok > 0
        ? "flaky（部分成功：先查参数形态差异）"
        : entry.ok > 0
          ? "usable"
          : "unknown";
  catalog.entries[name] = entry;
  markDirty(stateRoot);
  return catalog;
}

/**
 * 这一轮"能力增量"：新出现的工具 / 状态翻转的工具。
 * 用来回答"主动发现并集成一切可用工具"。
 */
export function diffCapabilities(stateRoot) {
  const catalog = loadCatalog(stateRoot);
  const known = new Set(catalog.knownNames ?? []);
  const fresh = Object.keys(catalog.entries).filter((name) => !known.has(name));
  const flipped = Object.entries(catalog.entries)
    .filter(([, entry]) => entry.verdict?.startsWith("suspect-unusable"))
    .map(([name]) => name);
  catalog.knownNames = Object.keys(catalog.entries);
  markDirty(stateRoot);
  return { fresh, flipped, total: Object.keys(catalog.entries).length };
}

/** 中位数。空数组返回 null —— 面板要能显示「—」，不能把「没有样本」显示成 0。 */
export function medianOf(values) {
  const list = (Array.isArray(values) ? values : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (list.length === 0) return null;
  const mid = Math.floor(list.length / 2);
  // 偶数个取中间两个的平均，保留一位小数：把 2.5 四舍五入成 3 会让人以为
  // 真的观测到过 3ms —— 面板上的数字要么是观测值，要么明确是算出来的。
  return list.length % 2 === 0 ? Number(((list[mid - 1] + list[mid]) / 2).toFixed(1)) : list[mid];
}

/**
 * 记一次工具调用的耗时。
 *
 * 只存最近 20 个原始毫秒值，中位数由读取方现算 —— 不缓存派生指标（A-DSH25）：
 * 缓存 avg 就得决定什么时候失效，而样本每来一次就失效一次，纯属自找麻烦。
 */
export function observeToolDuration(stateRoot, execution, durationMs) {
  const catalog = loadCatalog(stateRoot);
  const name = String(execution?.name ?? "").trim();
  const entry = catalog.entries[name];
  const ms = Math.round(Number(durationMs));
  if (!entry || !Number.isFinite(ms) || ms < 0) return catalog;
  entry.lastMs = ms;
  entry.maxMs = Math.max(Number(entry.maxMs) || 0, ms);
  entry.durations = [...(Array.isArray(entry.durations) ? entry.durations : []), ms].slice(-20);
  markDirty(stateRoot);
  return catalog;
}

/** 给 systemPrompt / 面板用的紧凑清单。 */
export function renderCatalog(stateRoot, limit = 40) {
  const catalog = loadCatalog(stateRoot);
  const rows = Object.values(catalog.entries)
    .sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0))
    .slice(0, limit)
    .map((entry) => {
      const rate = entry.successRate === null || entry.successRate === undefined ? "n/a" : `${Math.round(entry.successRate * 100)}%`;
      // 表格是给眼睛看的：一格一行，不许有换行或超长把它撑破。
      const modes =
        (entry.failureModes ?? []).slice(-2).map((m) => String(m).replace(/\s+/g, " ")).join(" | ") || "-";
      const name = String(entry.name ?? "").replace(/\s+/g, " ").slice(0, 64);
      const median = medianOf(entry.durations);
      const ms = median === null ? "—" : median >= 1000 ? `${(median / 1000).toFixed(1)}s` : `${median}ms`;
      return `| ${name} | ${entry.calls} | ${rate} | ${ms} | ${entry.verdict ?? "unknown"} | ${modes} |`;
    });
  return rows.length
    ? ["| 工具 | 调用 | 成功率 | 中位耗时 | 判定 | 失败模式 |", "|---|---|---|---|---|---|", ...rows].join("\n")
    : "（还没观测到任何工具调用）";
}

/** 从 gates 日志细看某工具最近的失败原文，供面板排障。 */
export function recentFailures(stateRoot, name, limit = 5) {
  const { rows } = readJsonl(at(stateRoot, LAYOUT.pending));
  return rows
    .filter((row) => row.tool === name)
    .slice(-limit)
    .map((row) => ({ id: row.id, outcome: row.outcome, signals: row.signals, head: (row.head ?? "").slice(0, 200) }));
}

/* ------------------------------------------------------------------ 能力清单发现 */

/**
 * 只有"能力清单类"的输出才值得解析。
 *
 * 这条白名单是必须的：别的工具输出里满是反引号包起来的标识符（代码、路径、变量名），
 * 把它们当工具名登记进来，`tools.json` 会变成一座垃圾场 —— 那比没有清单更糟，
 * 因为没有地方告诉你哪些是真的。
 */
const DISCOVERY_SOURCES = new Set(["toolbox", "skill_catalog", "skill"]);

const DISCOVERY_PATTERNS = [
  // MCP 工具名是唯一有严格命名空间的：mcp__server__tool。零误报。
  { key: "mcp", re: /mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+/g },
  // skill 清单里的条目：`- \`skill-name\`: 描述` 或 `- **skill-name**: 描述`
  { key: "skill", re: /(?:^|\n)\s*[-*]\s*(?:\*\*)?`?([a-z][a-z0-9]+(?:-[a-z0-9]+){0,4})`?(?:\*\*)?\s*[:：]/g },
  // toolbox 目录表格的首列：`| jadx | 反编译器 | ... |`
  { key: "tool", re: /(?:^|\n)\|\s*([a-z][a-z0-9._-]{1,40})\s*\|/g },
];

/**
 * 从真实工具输出里学"这个环境到底有什么能用"。
 *
 * 为什么需要它：`ctx.tools` 没有可枚举接口（见上），所以插件无法问宿主"你注册了哪些工具"。
 * 但工具**输出**里就写着答案 —— `toolbox action=catalog` 列出外部工具，`skill_catalog`
 * 列出 skill，MCP 工具名带 `mcp__` 前缀。被动观测这些输出，等于让宿主自己告诉我们。
 *
 * 返回本次新增的名字（用于"能力增量"通报），没有新增则返回 null。
 */
export function learnFromResult(stateRoot, execution, text, callId) {
  const name = String(execution?.name ?? "");
  if (!DISCOVERY_SOURCES.has(name)) return null;
  const body = String(text ?? "");
  if (!body) return null;

  const catalog = loadCatalog(stateRoot);
  catalog.discovered = catalog.discovered ?? { mcp: [], skill: [], tool: [], updatedAt: null };
  const fresh = [];
  for (const { key, re } of DISCOVERY_PATTERNS) {
    const bucket = catalog.discovered[key] ?? [];
    const seen = new Set(bucket.map((row) => row.name));
    // lastIndex 复位：re 带 g 标志，模块级常量会跨调用携带状态（这是常见的静默 bug）。
    re.lastIndex = 0;
    for (const match of body.matchAll(re)) {
      const found = String(match[1] ?? match[0] ?? "").trim();
      if (!found || seen.has(found)) continue;
      // 表格首列可能是表头分隔行（---/===）或状态词，过滤掉。
      if (/^[-=:|]+$/.test(found)) continue;
      if (["id", "name", "tool", "skill", "category", "purpose"].includes(found.toLowerCase())) continue;
      seen.add(found);
      bucket.push({ name: found, firstSeen: new Date().toISOString(), source: name, callId: callId ?? null });
      fresh.push(`${key}:${found}`);
    }
    catalog.discovered[key] = bucket.slice(-200);
  }
  if (!fresh.length) return null;
  catalog.discovered.updatedAt = new Date().toISOString();
  markDirty(stateRoot);
  return fresh;
}

/** 面板用：能力清单摘要。 */
export function renderDiscovered(stateRoot) {
  const catalog = loadCatalog(stateRoot);
  const found = catalog.discovered;
  if (!found || !(found.mcp?.length || found.skill?.length || found.tool?.length)) {
    return "（还没读到任何能力清单。想让这里长出来：跑一次 `toolbox action=catalog` 或 `skill_catalog`。）";
  }
  const line = (label, rows) =>
    rows?.length ? `- ${label} ${rows.length} 个：${rows.slice(-12).map((row) => row.name).join("、")}` : null;
  return [
    line("MCP 工具", found.mcp),
    line("skill", found.skill),
    line("外部工具", found.tool),
    `（来源：真实工具输出；最后更新 ${found.updatedAt ?? "未知"}）`,
  ]
    .filter(Boolean)
    .join("\n");
}
