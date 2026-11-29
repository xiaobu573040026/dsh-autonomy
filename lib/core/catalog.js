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

import { LAYOUT, at, readJson, writeJson, readJsonl } from "./store.js";
import { OUTCOME } from "./judge.js";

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

export function loadCatalog(stateRoot) {
  const { value } = readJson(at(stateRoot, LAYOUT.tools), null);
  if (value && typeof value === "object") return value;
  return { version: 1, builtAt: null, probe: null, entries: {} };
}

export function saveCatalog(stateRoot, catalog) {
  catalog.builtAt = new Date().toISOString();
  writeJson(at(stateRoot, LAYOUT.tools), catalog);
  return catalog;
}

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
  const name = String(execution?.name ?? "");
  if (!name) return catalog;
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
  return saveCatalog(stateRoot, catalog);
}

/** 观测一次结果。 */
export function observeToolResult(stateRoot, execution, outcome, signals) {
  const catalog = loadCatalog(stateRoot);
  const name = String(execution?.name ?? "");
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
  return saveCatalog(stateRoot, catalog);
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
  saveCatalog(stateRoot, catalog);
  return { fresh, flipped, total: Object.keys(catalog.entries).length };
}

/** 给 systemPrompt / 面板用的紧凑清单。 */
export function renderCatalog(stateRoot, limit = 40) {
  const catalog = loadCatalog(stateRoot);
  const rows = Object.values(catalog.entries)
    .sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0))
    .slice(0, limit)
    .map((entry) => {
      const rate = entry.successRate === null || entry.successRate === undefined ? "n/a" : `${Math.round(entry.successRate * 100)}%`;
      const modes = (entry.failureModes ?? []).slice(-2).join(" | ") || "-";
      return `| ${entry.name} | ${entry.calls} | ${rate} | ${entry.verdict ?? "unknown"} | ${modes} |`;
    });
  return rows.length
    ? ["| 工具 | 调用 | 成功率 | 判定 | 失败模式 |", "|---|---|---|---|---|", ...rows].join("\n")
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
  saveCatalog(stateRoot, catalog);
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
