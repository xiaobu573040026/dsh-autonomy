#!/usr/bin/env node
/**
 * dsh-autonomy 命令行入口。
 *
 * 存在的理由：面板和工具调用都要经过模型；当宿主没起来、或者你想在终端里
 * 直接看"现在到底有几条未决假设"时，需要一个不依赖 LLM 的只读入口。
 *
 * 只读命令（一个字节都不改状态目录）：status / anchors / pending / uptime /
 * report / audit / selfaudit / review / triage / tools / kpi / panel / dir。
 * 会写状态的：resolve（关闭一条假设）、mark-evidence（补凭据）、import / export
 * （锚点 Markdown 文件）、pack import（并入整包）。
 * 半只读的：kb 与 pinned 名义只读，实际会刷新 kb/PINNED.md 缓存 ——
 *   那是给压缩器读的缓存文件；脚本用 --json 取数时不会写（persist:false）。
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../lib/index.js";
import { resolveStateDir, dirSize, at, LAYOUT, migrateLegacyFiles, readJson, readJsonl } from "../lib/core/store.js";
import { archiveStats, readArchive } from "../lib/core/archive.js";
import { redact } from "../lib/core/redact.js";
import { loadAnchors, consistency, factConflicts, linkedFrom, renderAnchorsMarkdown, supersedeAnchor } from "../lib/core/anchors.js";
import { loadPending, markEvidence, reopenHypothesis, resolveHypothesis, validityOf, validitySpan } from "../lib/core/gate.js";
import { abandonedReview, renderReview, triagePending, renderTriage } from "../lib/core/triage.js";
import { fmtLocalTime } from "../lib/core/time.js";
import { buildPack, mergePack, readPackFile, renderPack, writePackFile } from "../lib/core/pack.js";
import { buildReport, renderReport } from "../lib/core/report.js";
import { renderSpan, runtimeSpan } from "../lib/core/uptime.js";
import { renderAudit, selfAudit } from "../lib/core/selfaudit.js";
import { loadObjectives, loadSteps, renderDriverState } from "../lib/core/driver.js";
import { computeKpi, renderKpi } from "../lib/core/economics.js";
import { renderCatalog, renderDiscovered } from "../lib/core/catalog.js";
import { renderPinned, listDomains, readShard } from "../lib/core/kb.js";
// 与 HTTP 面板共用同一份快照 —— 两处入口可以有不同排版，不能有不同数字。
import { buildState } from "../lib/core/state.js";
import { exportAnchorsMarkdown, importAnchorsFile } from "../lib/core/mdimport.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** 毫秒 → 「3 天 4 小时」。面板与 CLI 共用一套说法，别一边说"3.4 天"一边说"82 小时"。 */
function fmtSpan(ms) {
  if (ms == null) return "—";
  const h = Math.floor(ms / 3600000);
  if (h < 1) return `${Math.max(1, Math.floor(ms / 60000))} 分钟`;
  if (h < 48) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

const USAGE = `dsh-autonomy 命令行

用法： node bin/autonomy.mjs <命令> [选项]

命令：
  status              总览：目标 / 未决假设 / 锚点 / 保真度 / 工具 / 步数（默认）
  anchors             列出锚点
  anchors render      输出人读视图（同 kb/ANCHORS.generated.md 的内容）
  anchors conflicts   可能冲突的锚点对（同域内触发词重叠）—— 与 autonomy_state 同一份数据
  anchors orphans     孤立锚点（无 links）—— 孤立锚点等于没有锚点
  pending             列出未决假设（含原始输出片段）
  review   复核 abandoned：放弃之后同一工具又成功过几次（只读）
  triage              分诊未决假设：同工具之后成功过的判 refuted，久不复现的判 stale
  audit               自检：L2 缺证据 / 假设挂太久 / 孤立锚点 / 空知识库 / 闸门抑制率
                      默认干跑只给建议，加 --apply 才真的关（剩下的「要人看」永不自动关）
  pack export <file.json>
                      打包：锚点 + 知识库 + 教训聚合（机器可加载的整包，不是状态备份）
  pack import <file.json> [--apply]
                      并入本机：干跑只报会新增什么；本地优先，同 title 冲突只报不改
  import <file.md>    把 Markdown 锚点库（如 work/refs/ANCHORS.md）导入锚点网络
                      幂等：已存在的 id 跳过；links 指向不存在的条目会被记进报告
  export <file.md>    把锚点网络导出成同一种 Markdown（可再 import 回来）
  archive [账本|all] [all]
                      查归档里的历史行（第 36 轮：归档原本只写不读，「仍然可查」是假承诺）
                      账本名：gates / evidenceLedger / pending；第二个 all 表示全部行都要
  resolve <id> <verdict> <证据...>
  mark-evidence <callId> <锚点id|假设id>   给某次 L2 调用补凭据（自检报「缺证据」时用这个）
                      关闭一条假设；verdict 只能是 refuted / confirmed / abandoned
  kpi                 保真度 KPI
  tools               工具观测与可用性判定
  kb                  知识库域与 PINNED 摘要
  pinned              输出「不许压缩」清单
  panel               打印只读控制台的地址（宿主 webServer 上的 HTML 页面）
  dir                 打印状态目录路径与体积

选项：
  --state <dir>       指定状态目录（默认：config.json → 包目录/.state）
  --json              机器可读输出。只读命令都支持：status / anchors / pending /
                      uptime / report / audit / selfaudit / review / triage / tools /
                      kpi / kb / pinned / panel / dir；
                      resolve / mark-evidence / import / export / pack 是写操作或需要
                      子命令，不提供 --json（它们的结果直接是人读文本）。
  --out <file>        把输出写成 UTF-8 文件（Windows 上一定要用它代替 > 重定向：
                      PowerShell 的 > 会写成 UTF-16LE，下游 JSON.parse 必炸）
  -h, --help          显示本帮助

退出码：0 正常 / 1 参数或状态错误 / 2 命令不存在
`;

function parseArgv(argv) {
  const options = { state: "", json: false, out: "", positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--out") {
      options.out = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--out=")) options.out = arg.slice("--out=".length);
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--state") {
      options.state = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--state=")) options.state = arg.slice("--state=".length);
    // 这三个是「值型」选项，跟工具参数同名：用过 autonomy_resolve 的人自然会写 --evidence，
    // 而旧版把它们当位置参数，证据里就多出一个 `--evidence` 前缀（真实踩过：关闭 H-237 时
    // 证据文本变成 "--evidence 工具名写错…"，看日志时还以为是解析出错）。
    else if (arg === "--evidence") {
      options.evidence = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--evidence=")) options.evidence = arg.slice("--evidence=".length);
    else if (arg === "--reason") {
      options.reason = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--reason=")) options.reason = arg.slice("--reason=".length);
    else if (arg === "--note") {
      options.note = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--note=")) options.note = arg.slice("--note=".length);
    else options.positional.push(arg);
  }
  return options;
}

/**
 * 状态目录解析必须和插件走同一条路径，否则 CLI 看到的是另一个世界。
 * loadConfig 会读 <stateDir>/config.json，所以先按默认算一次拿到 stateDir，
 * 再让 loadConfig 覆盖 —— 与 apply() 里的两行完全一致。
 */
function stateRootOf(options) {
  const config = loadConfig(options.state ? { stateDir: options.state } : {});
  const stateRoot = resolveStateDir({ stateDir: config.stateDir, packageRoot: PACKAGE_ROOT });
  try { migrateLegacyFiles(stateRoot); } catch { /* 同 lib/index.js：迁移失败不拦 CLI */ }
  return { config, stateRoot };
}

function pad(text, width) {
  // 中文按 2 列宽算，否则表格会歪
  let w = 0;
  for (const ch of String(text)) w += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1;
  return String(text) + " ".repeat(Math.max(0, width - w));
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

/**
 * 输出通道。默认直接写 stdout；给了 --out 就先攒在内存里，结束时一次性写 UTF-8 文件。
 * 为什么要这一层：PowerShell 的 `>` 重定向会把 UTF-8 重新编码成 UTF-16LE+BOM，
 * 下游 JSON.parse 直接报 `Unexpected token '\uFFFD'`。CLI 自己写盘就不经过 shell 转码。
 */
const outBuffer = [];
let outFile = "";
function emit(text) {
  if (outFile) {
    outBuffer.push(typeof text === "string" ? text : String(text));
    return;
  }
  process.stdout.write(text);
}

function flushOut() {
  if (!outFile) return;
  const text = outBuffer.join("");
  try {
    // 目录不存在时先建：`--out .test-tmp/x.json` 是用户自然会写的路径，
    // 而 .test-tmp/ 这类目录平时不存在 —— 报 ENOENT 失败是把「目录没建」
    // 说成「写文件失败」，用户看到的是一次没有线索的工具失败。
    const absolute = path.resolve(outFile);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, redact(text), "utf8");
  } catch (error) {
    process.stderr.write(`写文件失败：${outFile} —— ${error?.message ?? error}\n`);
    process.exitCode = 1;
    return;
  }
  // 落了盘就不要再把同样一份内容打到控制台；只留一行可核对的事实。
  process.stdout.write(`已写入 ${outFile}（${text.length} 字符，UTF-8 无 BOM）\n`);
}

function main() {
  const options = parseArgv(process.argv.slice(2));
  if (options.help) {
    emit(USAGE);
    return;
  }
  const command = options.positional[0] ?? "status";
  outFile = options.out ? path.resolve(options.out) : "";
  const { config, stateRoot } = stateRootOf(options);

  switch (command) {
    case "status": {
      // 与 /dsh-autonomy/api/state 用**同一份** buildState：两处入口可以有不同排版，
      // 不能有不同数字。之前 CLI 自己读一遍，于是 ①已关闭目标在 CLI 里消失
      // （面板传了 includeClosed，CLI 没传）②CLI 完全看不到「8 个工具没注册成功」。
      const snapshot = buildState(stateRoot, config);
      const { pending, anchorCount, kpi, registration, unresolvedL2: l2Debts, gateCount, steps } = snapshot;
      const check = consistency(stateRoot);
      if (options.json) {
        emit(`${JSON.stringify({ ...snapshot, stateRoot, consistency: check }, null, 2)}\n`);
        return;
      }
      emit(`状态目录  ${stateRoot}\n`);
      // 数据时刻 vs 读取时刻（第 25 轮审查）：CLI 以前完全不说时间，
      // 于是「这些数字是什么时候的」只有面板知道 —— 命令行看到的和面板看到的
      // 少一个维度。读取时刻是「我什么时候读的」，数据时刻是「数字最后变化于何时」，
      // 后者才是「这些数字有多旧」。
      if (snapshot.dataAt) {
        emit(
          `数据时刻  ${fmtLocalTime(snapshot.dataAt, { seconds: true })}（${fmtSpan(snapshot.dataAgeMs)}前）\n`,
        );
      } else {
        emit(`数据时刻  —（还没有任何记录，谈不上数据时刻）\n`);
      }
      const size = dirSize(stateRoot);
      emit(`体积      ${(size.bytes / 1024).toFixed(1)} KB（${size.files} 个文件）\n`);
      emit(
        `闸门      ${config.gateEnabled ? "开" : "关"}（同类失败 ${config.hardAfter} 次升级硬拦，未决 ${config.maxOpen} 条无条件硬拦；累计判定 ${gateCount} 次）\n`,
      );
      // 工具注册是「插件到底能不能用」的唯一硬证据（F5/F6）：注册失败时闸门会自动降级。
      if (registration && Array.isArray(registration.ok)) {
        const failed = Array.isArray(registration.failed) ? registration.failed : [];
        emit(
          `工具注册  ${registration.ok.length}/${registration.total ?? registration.ok.length} 成功${failed.length ? ` —— 失败 ${failed.length} 个，闸门已降级为不拦` : ""}\n`,
        );
        for (const row of failed.slice(0, 5)) emit(`  ✗ ${row.name}：${row.error}\n`);
      } else {
        emit(`工具注册  —（没有 registration.json：当前进程还没写过注册结果，或插件未加载）\n`);
      }
      const driverView = renderDriverState(stateRoot).trim();
      if (driverView) emit(`\n${driverView}\n`);
      emit(`\n未决假设  ${pending.length} 条${pending.length ? "" : "（没有未决假设）"}\n`);
      for (const row of pending.slice(0, 10)) {
        emit(`  ${pad(row.id, 8)} ${pad(row.outcome, 16)} ${pad(row.tool, 16)} ${row.hypothesis ?? ""}\n`);
      }
      emit(`\n锚点      ${anchorCount} 条`);
      emit(check.orphans?.length ? `，孤立 ${check.orphans.length} 条\n` : "\n");
      emit(
        `保真度    ${
          typeof kpi?.fidelity === "number"
            ? `${(kpi.fidelity * 100).toFixed(1)}%（不可压 ${kpi.unpinnableTotal} 条，硬覆盖 ${kpi.coveredHard}，标称 ${kpi.covered}${kpi.coverage?.claimedButWeak > 0 ? `，其中 ${kpi.coverage.claimedButWeak} 条无凭据` : ""}${kpi.coverage?.legacyRejudged > 0 ? `，其中 ${kpi.coverage.legacyRejudged} 条按当前尺子重判（账本没记凭据）` : ""}）`
            : "—"
        }\n`,
      );
      emit(`L2 欠账   ${Array.isArray(l2Debts) ? l2Debts.length : "—"} 条（该做，但做完要能说清凭什么）\n`);
      emit(`步骤      count=${steps?.count ?? "—"} lastTool=${steps?.lastTool ?? "—"}\n`);
      const cache = snapshot.cacheHealth ?? {};
      const r = cache.readJsonl ?? {};
      const w = cache.catalog ?? {};
      const a = cache.archive ?? {};
      emit("缓存健康度  读缓存 hits=" + String(r.hits ?? "—") + " misses=" + String(r.misses ?? "—") + " reads=" + String(r.reads ?? "—") + " evictions=" + String(r.evictions ?? "—") + " oversized=" + String(r.oversized ?? "—") + "\n");
      emit("  工具账本    writes=" + String(w.writes ?? "—") + " pending=" + String(w.pending ?? "—") + " exitHook=" + String(w.exitHookRegistered ? "已注册" : "—") + "\n");
      emit("  归档缓存    files=" + String(a.files ?? "—") + " hits=" + String(a.hits ?? "—") + " misses=" + String(a.misses ?? "—") + "\n");
      emit(`\n${renderKpi(stateRoot)}\n`);
      emit(`\n${renderCatalog(stateRoot, 8)}\n`);
      return;
    }

    case "anchors": {
      if (options.positional[1] === "render") {
        // renderAnchorsMarkdown 的副作用是写 kb/ANCHORS.generated.md，返回值是 {count, path}
        // 不是 Markdown 文本 —— 直接打印返回值会得到 "[object Object]"。
        const result = renderAnchorsMarkdown(stateRoot);
        emit(fs.readFileSync(result.path, "utf8"));
        return;
      }
      if (options.positional[1] === "contradictions") {
        const pairs = factConflicts(stateRoot);
        if (!pairs.length) {
          emit("没有发现同概念不同说法的锚点（同标题或共享 ≥2 触发词，且 fact 相似度低）");
          return;
        }
        emit([`发现 ${pairs.length} 对「同概念、不同说法」：`,
          ...pairs.map((p) => `· [${p.severity}] ${p.a} ↔ ${p.b}（相似度 ${p.similarity}，共享 ${p.sharedTriggers.join("/") || "标题"}）`),
          "处理：该留一条就 autonomy_anchor action=merge 或 anchors supersede；两条都成立就改 title 区分开。"].join("\n"));
        return;
      }
      if (options.positional[1] === "refs") {
        const id = String(options.positional[2] ?? "").trim();
        if (!id) throw new Error("用法：autonomy.mjs anchors refs <A-012>");
        const inbound = linkedFrom(stateRoot, id);
        if (!inbound.count) {
          emit(`${inbound.id} 没有被任何锚点引用（它是叶子）`);
          return;
        }
        emit([`${inbound.id} 被 ${inbound.count} 条锚点引用：`,
          ...inbound.anchors.map((row) => `· ${row.id} [${row.kind}] ${row.title}${row.validUntil ? "（已失效）" : ""}`)].join("\n"));
        return;
      }
      if (options.positional[1] === "supersede") {
        // 推翻一条锚点：钉住 validUntil，记录留在库里。理由必填 ——
        // 「这条不再成立」如果没有理由，三个月后没人知道当初为什么撤它。
        const id = String(options.positional[2] ?? "").trim();
        if (!id) throw new Error("用法：autonomy.mjs anchors supersede <A-012> --reason \"为什么不再成立\"");
        const out = supersedeAnchor(stateRoot, id, {
          reason: String(options.flags.reason ?? ""),
          evidence: String(options.flags.evidence ?? ""),
        });
        emit(`已推翻 ${out.id}（validUntil=${out.validUntil}）\n理由：${out.supersededReason}`);
        return;
      }
      if (options.positional[1] === "conflicts") {
        // 与 autonomy_state 的「可能冲突的锚点」段同一份数据（consistency）——
        // 三处入口可以有不同排版，不能有不同数字（A-DSH98）。
        const pairs = consistency(stateRoot);
        if (options.json) {
          emit(`${JSON.stringify(pairs, null, 2)}\n`);
          return;
        }
        if (!pairs.length) {
          emit("没有检测到冲突（同域内触发词重叠、分值 ≥0.5）。\n");
          return;
        }
        emit(`可能冲突的锚点 ${pairs.length} 对（同域内触发词重叠、分值 ≥0.5）：\n`);
        for (const p of pairs) {
          // consistency() 返回的字段名是 titles: [a.title, b.title]，不是 titleA/titleB。
          // 用错字段不会报错，只会静默打印两个空行（A-DSH95：字段名对不上比崩溃更难发现）。
          const [titleA, titleB] = p.titles ?? [];
          emit(`  ${p.a} ↔ ${p.b}  分值 ${typeof p.score === "number" ? p.score.toFixed(2) : "—"}  共享触发词：${(p.shared ?? []).join(" / ") || "—"}\n    ${titleA ?? ""}\n    ${titleB ?? ""}\n`);
        }
        emit("\n先复检哪一条是对的，再用 autonomy_anchor action=merge 收敛同概念。冲突不要并列留着 —— 两条都信等于两条都不信。\n");
        return;
      }
      if (options.positional[1] === "orphans") {
        // 孤立锚点 = 没有 links。孤立锚点等于没有锚点（AGENTS.md 第六原则）——
        // 召回靠图扩散，没有入边也没有出边的条目只能靠触发词直接命中。
        const all = loadAnchors(stateRoot);
        const orphans = all.filter((a) => !a.links || a.links.length === 0);
        if (options.json) {
          emit(`${JSON.stringify({ total: all.length, orphans }, null, 2)}\n`);
          return;
        }
        emit(`锚点 ${all.length} 条，孤立（无 links）${orphans.length} 条${orphans.length ? "：" : ""}\n`);
        for (const a of orphans) emit(`  ${a.id}  ${a.title}\n`);
        if (orphans.length) emit("用 autonomy_anchor action=merge 补 links —— 补的是已经存在的语义关系，不要编造关联。\n");
        return;
      }
      const anchors = loadAnchors(stateRoot);
      if (options.json) {
        emit(`${JSON.stringify(anchors, null, 2)}\n`);
        return;
      }
      if (!anchors.length) {
        emit("还没有锚点。\n");
        return;
      }
      for (const a of anchors) {
        emit(
          `\n${a.id}  [${a.kind}/${a.confidence}]${a.pinned ? " ★pinned" : ""}\n  ${a.title}\n  ${a.fact}\n  触发词：${(a.triggers ?? []).join(" / ")}\n  关联：${(a.links ?? []).join(", ") || "（无）"}\n  反证：${a.falsify}\n`,
        );
      }
      return;
    }

    case "pending": {
      const pending = loadPending(stateRoot);
      if (options.json) {
        emit(`${JSON.stringify(pending, null, 2)}\n`);
        return;
      }
      if (!pending.length) {
        emit("没有未决假设。\n");
        return;
      }
      for (const row of pending) {
        emit(
          `\n${row.id}  ${row.outcome}  (${row.tool})  出现 ${row.occurrences} 次  已挂 ${fmtSpan(validitySpan(row))}（自 ${fmtLocalTime(validityOf(row).from)}）\n  ${row.hypothesis}\n  必须测：${(row.mustTest ?? []).join("；")}\n  原始输出：\n${String(row.head ?? "").split("\n").map((l) => `    ${l}`).join("\n")}\n`,
        );
      }
      return;
    }

    case "uptime": {
      // 缺口⑦：长跑这件事缺的是读数不是实验。--json 出结构化，方便脚本轮询。
      const span = runtimeSpan(stateRoot);
      emit(options.json ? `${JSON.stringify(span, null, 2)}\n` : `${renderSpan(span)}\n`);
      return;
    }

    case "report": {
      // emit() 自己按 --out 决定写文件还是打印，这里不要重复写盘：
      // 之前先 fs.writeFileSync 再 emit，结果 emit 又把"已写入…"这句覆盖回文件，长度归零。
      const markdown = renderReport(buildReport(stateRoot));
      if (options.json && !outFile) {
        const report = buildReport(stateRoot);
        emit(JSON.stringify({ verdict: report.verdict, pending: report.pending.open, anchors: report.anchors.total, objectives: report.objectives.length }, null, 2));
        break;
      }
      emit(markdown);
      break;
    }

    case "audit":
    case "selfaudit": {
      // 纯读。自检只报告"哪里在骗自己"，一个字节都不改 —— 这是它能被无脑定时跑的前提。
      const result = selfAudit(stateRoot, {
        staleDays: options.staleDays,
        windowHours: options.windowHours,
      });

      if (options.json) {
        emit(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      emit(`${renderAudit(result)}\n`);
      return;
    }

    case "review": {
      // 复核 abandoned：当初说"走不通"的，之后同一工具又成功过几次？
      // 只读，不改判 —— 改判要人看清单后自己 resolve，因为"能用了"不等于"当初那条结论错了"。
      // 必须 includeClosed：abandoned 是已关闭状态，只读 open 会把这一项清空成「没有问题」。
      const pending = loadPending(stateRoot, { includeClosed: true });
      const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
      const records = readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows;
      const result = abandonedReview({ pending, gates, records, minSuccesses: options.minSuccesses ?? 3 });
      if (options.json) {
        emit(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      emit(`${renderReview(result)}\n`);
      return;
    }

    case "triage": {
      // 干跑默认，--apply 才写。关闭假设是改状态，默认改状态的工具必须显式要。
      const pending = loadPending(stateRoot);
      const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
      const records = readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows;
      const result = triagePending({ pending, gates, records });

      if (options.json) {
        emit(`${JSON.stringify(result, null, 2)}\n`);
        if (!options.apply) return;
      } else {
        emit(`${renderTriage(result)}\n`);
      }

      if (!options.apply) {
        if (result.summary.refutable + result.summary.stale > 0) {
          emit("\n干跑：以上只是建议。加 --apply 才会真的关掉这些假设。\n");
        }
        return;
      }

      let closed = 0;
      for (const item of [...result.autoResolvable, ...result.stale]) {
        const verdict = item.verdict ?? "abandoned";
        try {
          resolveHypothesis(stateRoot, item.id, verdict, { evidence: item.evidence });
          closed += 1;
          emit(`  已关闭 ${item.id} → ${verdict}\n`);
        } catch (error) {
          // 单条失败不该中断整批：别的会话可能刚好关掉了同一条（id 已不存在 / 已关闭）。
          emit(`  跳过 ${item.id}：${error?.message ?? error}\n`);
        }
      }
      emit(`\n关闭 ${closed} 条。剩下的 ${result.escalate.length} 条需要人看现场。\n`);
      return;
    }

    case "resolve": {
      const [, targetId, verdict, ...evidenceParts] = options.positional;
      if (!targetId || !verdict) {
        fail("用法： node bin/autonomy.mjs resolve <id> <verdict> <证据...>");
        return;
      }
      // --evidence 优先于位置参数；两者都给时合并，避免"我明明写了却被忽略"。
      const evidence = [evidenceParts.join(" ").trim(), String(options.evidence ?? "").trim()]
        .filter(Boolean)
        .join(" ")
        .trim();
      // resolveHypothesis 成功返回记录、失败抛异常（verdict 非法 / 证据太短 / id 不存在 / 已关闭）。
      // 不能用返回值判断成败 —— 这里如实把异常文本透出去。
      try {
        // --reopen：改判已关闭的 abandoned（review 找出的错账走这条路，只允许 abandoned 改出）
        const record = options.reopen
          ? reopenHypothesis(stateRoot, targetId, verdict, { evidence, reason: options.reason ?? "" })
          : resolveHypothesis(stateRoot, targetId, verdict, { evidence });
        emit(`已关闭 ${record.id}：${record.status}\n证据：${record.resolution.evidence}\n`);
      } catch (error) {
        fail(`关闭失败：${error?.message ?? error}`, 1);
      }
      return;
    }

    case "mark-evidence": {
      // gate.js 里 markEvidence 一直存在，但从来没有入口 —— 自检报「L2 缺证据」时
      // 建议人跑 autonomy_mark_evidence（一个不存在的工具），等于给空头支票。
      const [, callId, ...refParts] = options.positional;
      const evidenceRef = refParts.join(" ").trim() || String(options.ref ?? "").trim();
      if (!callId || !evidenceRef) {
        fail("用法： node bin/autonomy.mjs mark-evidence <callId> <锚点id|假设id|E-id>");
        return;
      }
      const record = markEvidence(stateRoot, callId, evidenceRef);
      if (!record) {
        fail(`没找到可补的 L2 记录：${callId}（已补过或不是 L2 的调用也会走到这里）`, 1);
        return;
      }
      emit(`已补证据 ${record.callId} → ${record.evidenceRef}（${record.evidenceAt}）\n`);
      return;
    }

    case "kpi": {
      if (options.json) {
        // 机器可读就直接给原始字段：--json 的意义是不用去解析中文句子。
        // 口径与面板一致（A-DSH98），数字只此一份。
        const kpi = computeKpi(stateRoot, { persist: false });
        emit(`${JSON.stringify({ ...kpi, stateRoot }, null, 2)}\n`);
        return;
      }
      emit(`${renderKpi(stateRoot)}\n`);
      return;
    }

    case "tools": {
      if (options.json) {
        const { value } = readJson(at(stateRoot, LAYOUT.tools), null);
        emit(`${JSON.stringify(value ?? null, null, 2)}\n`);
        return;
      }
      emit(`${renderCatalog(stateRoot)}\n`);
      emit(`\n## 从工具输出里读到的能力清单\n${renderDiscovered(stateRoot)}\n`);
      return;
    }

    case "kb": {
      const domains = listDomains(stateRoot);
      if (options.json) {
        emit(`${JSON.stringify({ domains, shards: Object.fromEntries(domains.map((d) => [d, readShard(stateRoot, d)])), stateRoot }, null, 2)}\n`);
        return;
      }
      emit(domains.length ? `知识库域：${domains.join(" / ")}\n\n` : "知识库还没有域。\n\n");
      // renderPinned 返回 {count, text}，不是字符串。
      emit(`${renderPinned(stateRoot).text}\n`);
      return;
    }

    case "pinned": {
      if (options.json) {
        // persist:false —— 取数不该改状态目录（PINNED.md 是缓存，人跑命令时才刷新）。
        const pinned = renderPinned(stateRoot, { persist: false });
        emit(`${JSON.stringify({ count: pinned.count, total: pinned.total, text: pinned.text, stateRoot }, null, 2)}\n`);
        return;
      }
      emit(`${renderPinned(stateRoot).text}\n`);
      return;
    }

    case "panel": {
      // 面板是宿主 webServer 上的一条路由，靠 DSH_WEB_URL 拼出可点的地址。
      // 拿不到环境变量时给相对路径 + 说明，不编一个端口出来（编端口比不给更糟）。
      const base = String(process.env.DSH_WEB_URL ?? "").replace(/\/+$/, "");
      const path2 = "/dsh-autonomy/api/panel";
      if (options.json) {
        emit(`${JSON.stringify({ panel: base ? `${base}${path2}` : path2, state: base ? `${base}/dsh-autonomy/api/state` : "/dsh-autonomy/api/state", webUrlConfigured: Boolean(base), readOnly: true }, null, 2)}\n`);
        return;
      }
      if (base) {
        emit(`${base}${path2}\n`);
        emit(`状态数据：${base}/dsh-autonomy/api/state\n`);
      } else {
        emit(`${path2}\n`);
        emit("（DSH_WEB_URL 未设置 —— 这是宿主 webServer 上的相对路径，实际地址请用运行中 DSH 的地址前缀）\n");
      }
      emit("提示：面板是只读的；写操作走 autonomy_* 工具或 `node bin/autonomy.mjs`。\n");
      return;
    }

    case "pack": {
      // 与下面的 import（导 Markdown 锚点）区分：这里是机器可加载的整包。
      const sub = options.positional[1];
      const file = options.positional[2];
      if (!sub || !file) {
        emit(
          "用法：\n" +
            "  node bin/autonomy.mjs pack export <file.json>\n" +
            "  node bin/autonomy.mjs pack import <file.json> [--apply]\n",
        );
        process.exitCode = 1;
        return;
      }
      if (sub === "export") {
        const pack = buildPack(stateRoot);
        const written = writePackFile(pack, path.resolve(file));
        emit(`${renderPack(pack)}\n\n已写入 ${written.path}（${written.bytes} 字节）\n`);
        return;
      }
      if (sub === "import") {
        const pack = readPackFile(path.resolve(file));
        const dryRun = !options.apply;
        const report = mergePack(stateRoot, pack, { dryRun });
        if (options.json) {
          emit(`${JSON.stringify(report, null, 2)}\n`);
          return;
        }
        const head = dryRun ? "干跑（没写任何东西）" : "已导入";
        emit(
          `${head}：新增锚点 ${report.anchors.added} 条、跳过重复 ${report.anchors.skipped} 条、` +
            `知识库 +${report.kb.added} 条（${report.kb.domains} 个域）\n`,
        );
        if (report.danglingLinks > 0) {
          emit(`有 ${report.danglingLinks} 条链接在本机找不到锚点，已记进 linksDangling（不删也不假装连上）\n`);
        }
        if (report.anchors.conflicts.length > 0) {
          emit(`\n${report.anchors.conflicts.length} 条与本机结论冲突，本地版本原样保留：\n`);
          for (const item of report.anchors.conflicts.slice(0, 10)) {
            emit(`  - ${item.title}（本机 ${item.localId} / 包里 ${item.incomingId}）\n`);
          }
        }
        if (dryRun) emit("\n确认无误加 --apply 再跑一次。\n");
        return;
      }
      emit(`pack 只认 export / import，收到 ${sub}\n`);
      process.exitCode = 1;
      return;
    }
    case "import": {
      // positional[0] 是命令名本身，文件路径在 [1]。
      const file = options.positional[1];
      if (!file) {
        emit("用法： node bin/autonomy.mjs import <file.md>\n提示：本项目人写的锚点库在 work/refs/ANCHORS.md\n");
        process.exitCode = 1;
        return;
      }
      const absolute = path.resolve(file);
      if (!fs.existsSync(absolute)) {
        emit(`找不到文件：${absolute}\n`);
        process.exitCode = 1;
        return;
      }
      const report = importAnchorsFile(stateRoot, absolute);
      if (options.json) {
        emit(`${JSON.stringify({ ...report, stateRoot }, null, 2)}\n`);
        return;
      }
      emit(`导入 ${absolute}\n`);
      emit(`  解析块数  ${report.blocks}\n`);
      emit(`  新导入    ${report.imported} 条\n`);
      emit(`  已存在跳过 ${report.duplicate} 条\n`);
      if (report.droppedLinks.length) {
        // 不静默丢：Markdown 里的 `→ A-999` 可能指向还没写的条目，
        // 用户需要知道哪些关联没建立起来。
        emit(`  ⚠ 有 ${report.droppedLinks.length} 条的关联指向库外条目，关联被裁掉：\n`);
        for (const row of report.droppedLinks.slice(0, 8)) {
          emit(`    ${pad(row.id, 10)} 缺 ${row.missing.join(", ")}\n`);
        }
        if (report.droppedLinks.length > 8) emit(`    ……另有 ${report.droppedLinks.length - 8} 条\n`);
      }
      if (report.skipped.length) {
        emit(`  ✗ 跳过 ${report.skipped.length} 条（原因如下）：\n`);
        for (const row of report.skipped.slice(0, 8)) emit(`    ${pad(row.id, 10)} ${row.reason}\n`);
      }
      const after = loadAnchors(stateRoot).length;
      emit(`\n现在锚点网络共 ${after} 条。下一次 autonomy_recall 就能召回它们。\n`);
      return;
    }

    case "export": {
      const file = options.positional[1];
      if (!file) {
        emit("用法： node bin/autonomy.mjs export <file.md>\n");
        process.exitCode = 1;
        return;
      }
      const out = exportAnchorsMarkdown(stateRoot);
      const absolute = path.resolve(file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, redact(out.text), "utf8");
      emit(`已导出 ${out.count} 条锚点（${out.domains} 个域）到 ${absolute}\n`);
      return;
    }

    case "archive": {
      // 第 36 轮：归档原来只写不读 —— 注释里三处写着「归档不是删除：仍然可查、可追溯」，
      // 而 lib/ 与 bin/ 零处读归档文件。这个子命令就是那句承诺的兑现：
      // 归档行在这里能查、能导出（--out 由 emit 统一接管）。
      const which = String(options.positional[1] ?? "all");
      const known = ["gates", "evidenceLedger", "pending"];
      const keys = which === "all" ? known : [which];
      for (const key of keys) {
        if (!known.includes(key)) {
          emit(`未知账本 ${key}（可用：${known.join(" / ")} / all）\n`);
          process.exitCode = 1;
          return;
        }
      }
      const wantAll = String(options.positional[2] ?? "") === "all";
      const payload = {};
      for (const key of keys) {
        const stats = archiveStats(stateRoot, LAYOUT[key]);
        const { rows, files } = readArchive(stateRoot, LAYOUT[key]);
        const shown = wantAll ? rows : rows.slice(-20);
        payload[key] = {
          ...stats,
          totalRows: rows.length,
          truncated: !wantAll && rows.length > shown.length,
          files,
          rows: shown,
        };
      }
      if (options.json) {
        emit(`${JSON.stringify(payload, null, 2)}\n`);
        return;
      }
      for (const key of keys) {
        const p = payload[key];
        emit(`\n== ${key} 归档 ==\n`);
        emit(
          `条数 ${p.totalRows}${p.truncated ? "（只显示最后 20 条；要全部请加第二个 all 或用 --json）" : ""}` +
            `｜文件 ${p.files.map((f) => f.file).join(", ") || "无"}｜${(p.bytes / 1024).toFixed(1)} KB` +
            `｜时间范围 ${p.first ?? "—"} → ${p.last ?? "—"}\n`,
        );
        for (const row of p.rows) {
          const reason = row.reason ?? (row.levelReasons ?? row.reasons ?? []).join(",");
          emit(`  ${row.ts ?? "?"} ${row.kind ?? row.level ?? "?"} ${row.outcome ?? ""} ${row.tool ?? ""} ${reason ?? ""}\n`.trimEnd() + "\n");
        }
      }
      return;
    }

    case "dir": {
      if (options.json) {
        const total = dirSize(stateRoot);
        const sub = {};
        for (const key of ["anchors", "kb"]) {
          const path = at(stateRoot, key);
          sub[key] = { path, ...dirSize(path) };
        }
        emit(`${JSON.stringify({ stateRoot, bytes: total.bytes, files: total.files, sub, steps: readSize(at(stateRoot, LAYOUT.steps)) }, null, 2)}\n`);
        return;
      }
      emit(`${stateRoot}\n`);
      const total = dirSize(stateRoot);
      emit(`  总计 ${(total.bytes / 1024).toFixed(1)} KB，${total.files} 个文件\n`);
      for (const key of ["anchors", "kb"]) {
        const sub = dirSize(at(stateRoot, key));
        emit(`  ${pad(at(stateRoot, key), 66)} ${(sub.bytes / 1024).toFixed(1)} KB\n`);
      }
      emit(`  ${pad(at(stateRoot, LAYOUT.steps), 66)} ${readSize(at(stateRoot, LAYOUT.steps))}\n`);
      return;
    }

    default: {
      fail(`不认识的命令：${command}\n\n${USAGE}`, 2);
    }
  }
}

function readSize(file) {
  try {
    return `${(dirSize(file).bytes / 1024).toFixed(1)} KB`;
  } catch {
    return "（无）";
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`[dsh-autonomy] ${error?.stack ?? error}\n`);
  process.exitCode = 1;
} finally {
  flushOut();
}
