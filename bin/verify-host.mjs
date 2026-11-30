#!/usr/bin/env node
/**
 * verify-host.mjs —— 重启 DSH 之后，验证插件是否真的被宿主加载并在工作。
 *
 * 为什么需要这个脚本：
 *   1. 宿主没有 logs 目录，插件加载与否没有官方日志可读（已确认：~/.dsh 下无 logs）。
 *   2. HTTP 端点探测没有分辨力 —— 实测 /api/dsh-autonomy/state、/api/不存在-xyz、/
 *      三者全部返回 401，无法区分「路由注册了但要鉴权」与「路由根本不存在」。
 *      一个对两种假设给出相同输出的观测，不能当证据用。
 *   3. 唯一有分辨力的信号是**只有真宿主才会写的磁盘痕迹**：
 *      - steps.json 的 count 只在 tools/pre-execute 被真实调用时增长（CLI 不 tick，测试用临时目录）
 *      - tools.json 只在 observeToolCall 时写入
 *      - gates.jsonl 只在闸门真的拦了东西时写入
 *
 * 用法：
 *   node bin/verify-host.mjs              # 人类可读
 *   node bin/verify-host.mjs --json       # 机器可读
 *   node bin/verify-host.mjs --state DIR  # 指定状态目录
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../lib/index.js";
import { LAYOUT, at, readJson, readJsonl, resolveStateDir } from "../lib/core/store.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseArgs(argv) {
  const out = { json: false, state: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--state") { out.state = argv[i + 1] ?? null; i += 1; }
    else if (a === "-h" || a === "--help") {
      process.stdout.write("用法: node bin/verify-host.mjs [--json] [--state DIR]\n");
      process.exit(0);
    }
  }
  return out;
}

function statOf(file) {
  try {
    const s = fs.statSync(file);
    return { exists: true, mtime: s.mtime.toISOString(), size: s.size };
  } catch {
    return { exists: false, mtime: null, size: 0 };
  }
}

function fmtTs(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  // 用本地时区渲染：toISOString 出来的是 UTC，本机 UTC+8，
  // 直接截断会让「18:47 安装」显示成「10:47」，误判成"几小时前"。
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 从策略上比对：宿主进程启动时间 < 配置安装时间 ⇒ 本轮进程不可能加载新插件。
 * Node 拿不到别的进程启动时间，所以这里只对比「状态目录创建时间」与「profile 安装时间」，
 * 给出的是**下界推断**，结论里必须标明这是推断而不是观测。
 */
function profileInstallTime() {
  const pkg = path.join(process.env.DSH_PROFILE_DIR ?? "", "package.json");
  if (!pkg) return null;
  const s = statOf(pkg);
  // statOf 已经把 mtime 转成 ISO 字符串，这里要还原成 Date ——
  // 否则调用方 .getTime() 会报 TypeError: installTime.getTime is not a function。
  return s.exists ? new Date(s.mtime) : null;
}

/**
 * 查宿主进程的启动时间（决定性证据，不是推断）。
 *
 * 为什么要它：插件改了 profile 的 package.json，但**已经在跑的宿主进程不会重新读**。
 * 如果进程启动时间早于安装时间，那么"未加载"就是证明过的事实，而不是"可能重启一下就好了"。
 * 拿不到就返回 null —— 拿不到时结论必须退回 unclear，不许猜。
 *
 * 实测踩过的坑（E3 环境错，不是方法错）：
 *  - `pwsh` 在 PATH 里**不存在**：`spawnSync pwsh ENOENT`（15ms 就失败）。
 *  - `powershell`（5.1）冷启动在沙箱里能超过 12 秒：`spawnSync powershell ETIMEDOUT`。
 * 所以候选表要带绝对路径，且给 5.1 更长的超时。全都拿不到才返回 null。
 */
function hostProcessStart() {
  const url = process.env.DSH_WEB_URL ?? "";
  let port = 0;
  try {
    port = Number(new URL(url).port || 0);
  } catch {
    return null;
  }
  if (!port) return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "try {",
    `  $pid2 = (Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop | Select-Object -First 1).OwningProcess`,
    "  (Get-Process -Id $pid2 -ErrorAction Stop).StartTime.ToString('o')",
    "} catch { '' }",
  ].join("; ");
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  const candidates = [
    { exe: "pwsh", timeout: 12000 },
    { exe: "pwsh.exe", timeout: 12000 },
    { exe: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, timeout: 30000 },
    { exe: "powershell.exe", timeout: 30000 },
    { exe: "powershell", timeout: 30000 },
  ];
  for (const { exe, timeout } of candidates) {
    try {
      const out = execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        timeout,
      }).trim();
      if (out) return new Date(out);
    } catch {
      // 换下一个候选；全都拿不到就返回 null（环境受限是正常的，不当作失败）
    }
  }
  return null;
}

/**
 * 哪些源文件比宿主进程还新？
 *
 * F11（2026-11-28 真宿主）：`steps.count = 210` 让本脚本判定 loaded-and-working，
 * 但同一时刻会话里显示「8 个 autonomy_ 工具注册失败」——两条证据互相矛盾。
 * 矛盾的解释只有一个：Node 在进程启动时就把 import 过的模块固化了，
 * 之后改磁盘上的 .js 完全不影响这个进程。所以 steps.count 只能证明「加载过」，
 * 不能证明「加载的是哪一版」。判定缺了这一维，就成了会撒谎的面板（A-DSH25）。
 */
function listStaleSources(hostStart) {
  if (!hostStart) return [];
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        walk(full);
      } else if (/\.(js|mjs)$/.test(entry.name)) {
        try {
          const mtime = fs.statSync(full).mtime;
          if (mtime.getTime() > hostStart.getTime()) {
            out.push({ file: path.relative(PACKAGE_ROOT, full).replaceAll("\\", "/"), mtime: mtime.toISOString() });
          }
        } catch {
          /* 读不到就不计入 —— 宁可漏报一个文件，不要凭空造一条"过期" */
        }
      }
    }
  };
  walk(path.join(PACKAGE_ROOT, "lib"));
  return out.sort((a, b) => a.mtime.localeCompare(b.mtime));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.state ? { stateDir: args.state } : {});
  const stateRoot = resolveStateDir({ stateDir: config.stateDir, packageRoot: PACKAGE_ROOT });

  const dirStat = statOf(stateRoot);
  const configStat = statOf(at(stateRoot, LAYOUT.config));
  const stepsStat = statOf(at(stateRoot, LAYOUT.steps));
  const toolsStat = statOf(at(stateRoot, LAYOUT.tools));

  // readJson / readJsonl 都返回包装对象，不是裸值：
  //   readJson(file, fallback) → { value, corrupt }   (store.js:64-73)
  //   readJsonl(file, limit)   → { rows, skipped }    (store.js:86-106)
  // 第一版这里直接当裸值用，报了两类错：tools 变成 {value,corrupt} 两个"工具"，
  // hypotheses.filter is not a function。凡是"猜返回形状"的地方都要先读实现。
  const stepsRead = readJson(at(stateRoot, LAYOUT.steps), null);
  const toolsRead = readJson(at(stateRoot, LAYOUT.tools), null);
  const steps = stepsRead.value;
  const tools = toolsRead.value ?? {};
  const hypotheses = readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows;
  const objectives = readJsonl(at(stateRoot, LAYOUT.objectives)).rows;
  const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;

  // 2026-11-29：原来直接 `Object.entries(tools)`，而 tools.json 的顶层是 catalog 元信息
  // （version / builtAt / probe / entries / knownNames / discovered），工具在 entries 里。
  // 于是面板上出现 5 个"被观测的工具"，名字叫 version、builtAt、probe、entries、knownNames
  // —— 全都 calls=0 ok=0。这是「读错形状」的第五次（A-DSH38），
  // 而且它伪装成"工具表"，比报错更难发现。
  const toolRows = Object.entries(tools?.entries ?? {})
    .map(([name, v]) => ({
      name,
      calls: v?.calls ?? 0,
      ok: v?.ok ?? 0,
      fail: v?.fail ?? 0,
      verdict: v?.verdict ?? "—",
      lastTs: v?.lastTs ?? null,
    }))
    .sort((a, b) => b.calls - a.calls);

  const openHypotheses = hypotheses.filter((h) => h?.status === "open");
  const activeObjectives = objectives.filter((o) => o?.status === "active");

  // ---- 判定 ----
  const stepCount = Number(steps?.count ?? 0);
  const installTime = profileInstallTime();
  const hostStart = hostProcessStart();
  // 决定性：宿主进程启动早于插件安装 ⇒ 这一轮进程的插件列表是旧快照，不可能加载到新插件。
  const restartNeeded = Boolean(hostStart && installTime && hostStart.getTime() < installTime.getTime());
  // 第二维：宿主确实加载了插件，但加载的是**改动之前**那版代码。
  const staleSources = listStaleSources(hostStart);

  let verdict;
  let verdictWhy;
  if (!dirStat.exists) {
    verdict = "not-loaded";
    verdictWhy = "状态目录不存在 —— 宿主启动时 ensureLayout() 没有跑过，插件没有被加载";
  } else if (staleSources.length > 0 && stepCount > 0) {
    // 这一支必须排在 loaded-and-working 前面：否则「跑的是旧代码」会被误判成「一切正常」。
    verdict = "stale-code-needs-restart";
    verdictWhy =
      `宿主确实加载了插件（工具被真实调用 ${stepCount} 次），但加载的是 ${fmtTs(hostStart.toISOString())} 那一刻的代码 —— ` +
      `有 ${staleSources.length} 个源文件比进程新（最新一个 ${staleSources.at(-1).file} 改于 ${fmtTs(staleSources.at(-1).mtime)}）。` +
      `Node 在进程启动时固化已 import 的模块，改磁盘文件不影响运行中的进程。当前行为不代表当前代码。`;
  } else if (stepCount > 0) {
    verdict = "loaded-and-working";
    verdictWhy = `宿主真实调用过 ${stepCount} 次工具（steps.json 的 count 只有 tools/pre-execute 被真实调用才会增长），且没有源文件比进程更新`;
  } else if (restartNeeded) {
    verdict = "not-loaded-needs-restart";
    verdictWhy = `宿主进程 ${fmtTs(hostStart.toISOString())} 启动，插件 ${fmtTs(installTime.toISOString())} 才装进 profile —— 这一轮进程的插件列表是旧快照，必然没加载。这是证明过的事实，不是猜测`;
  } else if (configStat.exists && toolRows.length > 0) {
    verdict = "loaded-but-idle";
    verdictWhy = "配置与工具观测都存在，但步数计数为 0 —— 可能是刚重启还没调工具，也可能 pre-step 未被触发";
  } else {
    verdict = "unclear";
    verdictWhy = hostStart
      ? "状态目录存在但没有宿主活动痕迹；进程启动时间晚于安装时间，理论上该加载了 —— 需要人工确认"
      : "状态目录存在但没有任何宿主活动痕迹，且拿不到宿主进程启动时间（无法排除「未加载」）";
  }
  const report = {
    stateRoot,
    verdict,
    verdictWhy,
    dir: dirStat,
    config: configStat,
    steps: { ...stepsStat, data: steps },
    toolCount: toolRows.length,
    tools: toolRows.slice(0, 12),
    hypotheses: { total: hypotheses.length, open: openHypotheses.length, latest: hypotheses.at(-1) ?? null },
    objectives: { total: objectives.length, active: activeObjectives.length },
    gates: { total: gates.length, latest: gates.at(-1) ?? null },
    profileInstallTime: installTime,
    hostProcessStart: hostStart ? hostStart.toISOString() : null,
    restartNeeded,
    staleSources,
    effectiveConfig: {
      gateEnabled: config.gateEnabled,
      hardAfter: config.hardAfter,
      maxOpen: config.maxOpen,
      reportEvery: config.reportEvery,
      injectEnabled: config.injectEnabled,
    },
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = verdict === "not-loaded" || verdict === "stale-code-needs-restart" ? 1 : 0;
    return;
  }

  const L = [];
  L.push("=== dsh-autonomy 宿主验证 ===");
  L.push(`状态目录: ${stateRoot}`);
  L.push(`目录       ${dirStat.exists ? `存在，创建/修改 ${fmtTs(dirStat.mtime)}` : "不存在"}`);
  L.push(`config.json ${configStat.exists ? `存在 ${fmtTs(configStat.mtime)} (${configStat.size}B)` : "不存在（宿主 ensureLayout 未跑过）"}`);
  L.push(`steps.json  ${stepsStat.exists ? `count=${stepCount} lastTool=${steps?.lastTool ?? "—"} lastTs=${fmtTs(steps?.lastTs)}` : "不存在"}${stepsRead.corrupt ? "  ⚠ 文件损坏，已退回 fallback" : ""}`);
  L.push(`tools.json  ${toolsStat.exists ? `${toolRows.length} 个工具被观测` : "不存在"}${toolsRead.corrupt ? "  ⚠ 文件损坏，已退回 fallback" : ""}`);
  if (toolRows.length > 0) {
    for (const r of toolRows.slice(0, 8)) {
      L.push(`  - ${r.name.padEnd(22)} calls=${r.calls} ok=${r.ok} fail=${r.fail} verdict=${r.verdict}`);
    }
    if (toolRows.length > 8) L.push(`  … 另有 ${toolRows.length - 8} 个`);
  }
  L.push(`假设       ${hypotheses.length} 条（未决 ${openHypotheses.length}）`);
  if (openHypotheses.length > 0) {
    for (const h of openHypotheses.slice(-3)) {
      L.push(`  - ${h.id} [${h.tool ?? "?"}/${h.outcome ?? "?"}] ${String(h.title ?? "").slice(0, 60)}`);
    }
  }
  L.push(`目标       ${objectives.length} 个（active ${activeObjectives.length}）`);
  L.push(`闸门拦截   ${gates.length} 次`);
  L.push(`生效配置   gateEnabled=${config.gateEnabled} hardAfter=${config.hardAfter} maxOpen=${config.maxOpen} reportEvery=${config.reportEvery} injectEnabled=${config.injectEnabled}`);
  L.push(`宿主进程   ${hostStart ? `启动于 ${fmtTs(hostStart.toISOString())}` : "启动时间不可读（拿不到就不断言）"}`);
  if (installTime) L.push(`profile 安装 ${fmtTs(installTime.toISOString())}${restartNeeded ? "   ← 晚于宿主启动，必须重启才生效" : ""}`);
  if (staleSources.length > 0) {
    L.push(`源码更新   ${staleSources.length} 个文件比宿主进程新 —— 这些改动不在运行中的进程里：`);
    for (const s of staleSources.slice(-6)) L.push(`  - ${s.file}  ${fmtTs(s.mtime)}`);
    if (staleSources.length > 6) L.push(`  … 另有 ${staleSources.length - 6} 个`);
  }
  L.push("");
  L.push(`判定: ${verdict}`);
  L.push(`原因: ${verdictWhy}`);
  if (verdict === "not-loaded" || verdict === "unclear" || verdict === "not-loaded-needs-restart" || verdict === "stale-code-needs-restart") {
    L.push("");
    L.push("下一步：");
    L.push("  1) 完全退出并重启 DSH（关掉 DeepSeekRuntime.exe，重新打开）；");
    L.push("  2) 在新会话里随便调用一次工具（例如读一个文件）；");
    L.push("  3) 再跑一次 `node bin/verify-host.mjs`，判定应为 loaded-and-working 且不列任何过期源文件；");
    L.push("  4) 读 `.state/registration.json`：ok 里有 8 个工具名 = 注册成功；failed 里有 error = 按 error 修。");
  }
  process.stdout.write(`${L.join("\n")}\n`);
  process.exitCode = verdict === "not-loaded" || verdict === "stale-code-needs-restart" ? 1 : 0;
}

main();
