/**
 * 工具面：一整套工具，全部围绕"不许把假象当事实"设计。
 *
 * 数目别手写在这儿 —— 「8 个工具」这句话已经过期过两轮。真相在
 * buildToolDefinitions() 返回的数组长度里，doc-numbers.test.mjs 会拿它对照。
 *
 * 命名前缀 autonomy_ 是刻意的：gate.js 的豁免名单按前缀放行，
 * 否则模型被拦之后连自救工具都调不到，闸门就变成死锁。
 */

import {
  classifyResult,
  gateLevel,
  pinReasons,
} from "./core/judge.js";
import {
  AnchorRejected,
  associationsFor,
  consistency,
  loadAnchors,
  mergeAnchor,
  recall,
  linkedFrom,
  renderAnchorsMarkdown,
  supersedeAnchor,
  writeAnchor,
} from "./core/anchors.js";
import { loadPending, markEvidence, recordFailure, reopenHypothesis, resolveHypothesis, sessionIdOf, unresolvedL2 } from "./core/gate.js";
import { addNote, digest, listDomains, readShard, renderPinned, writeShard } from "./core/kb.js";
import { loadObjectives, setObjective, updateObjective } from "./core/driver.js";
import { COMPRESSION_POLICY, decideCompression, loadKpi, markCovered, markErrorClassCovered, renderKpi } from "./core/economics.js";
import { diffCapabilities, loadCatalog, probeToolRegistry, recentFailures, renderCatalog, renderDiscovered } from "./core/catalog.js";
import { dirSize, readJson, readJsonl, appendJsonl, at, LAYOUT } from "./core/store.js";
import { renderTriage, triagePending } from "./core/triage.js";
import { renderAudit, selfAudit } from "./core/selfaudit.js";
import { buildReport, renderReport } from "./core/report.js";
import { fmtLocalTime, fmtSpan } from "./core/time.js";

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const arr = (description, items = { type: "string" }) => ({ type: "array", description, items });

/**
 * 未知 action 必须**先**被拒绝，不许落到默认分支。
 *
 * 真机风险：模型把 action 拼错、或者用了旧版的名字时，如果它落到「默认分支」，
 * 模型会收到一堆与它真正想问的事无关的校验错误 —— 实测 `autonomy_anchor` 传
 * `action:"摧毁宇宙"` 得到的是「title 太短 / fact 太短 / 缺少 triggers / 缺少 falsify」，
 * 于是它去改 title，而真正的问题是 action 拼错了。
 * **错误信息指错方向，比没有错误信息更糟**（A-DSH41）。
 */
/**
 * 把 markCovered 的结果翻译成人话。写锚点时如果一条都没认领、却有几十条只跟
 * 「必须」这类通用词撞上，用户必须看见 —— 否则「我写过锚点了」只是一种错觉。
 */
function coverageNote({ touched = 0, weakOnly = 0 } = {}) {
  if (!touched && !weakOnly) return "";
  const parts = [];
  if (touched) parts.push(`新认领 ${touched} 条不可压条目`);
  if (weakOnly) parts.push(`另有 ${weakOnly} 条只跟通用词命中，没算覆盖（拿不出可核对的凭据）`);
  return `\n覆盖：${parts.join("；")}`;
}

/**
 * 把 markErrorClassCovered 的结果翻译成人话（第 50 轮）。
 *
 * 这条通道和「pin 文本撞上」是两回事：声明一个错误类别 = 「这类错误的修法我写过
 * 锚点了，这一类全体不必逐条重建」。所以拼错的类别名必须当场报出来 —— 静默生效
 * 等于让一条锚点凭空认领一类自己没解释的错误。
 */
function errorClassNote({ covered = [], ignored = [] } = {}) {
  const parts = [];
  if (covered.length) parts.push(`声明覆盖错误类别 ${covered.join(" / ")}`);
  if (ignored.length) parts.push(`未收录的类别名（不改任何东西）：${ignored.join(" / ")}`);
  return parts.length ? `\n${parts.join("；")}` : "";
}

/**
 * action 白名单唯一真源。
 *
 * 这里曾经漂移过一次：schema 的 `enum` 声明了 `refs` / `supersede`，执行期的
 * `rejectUnknownAction` 只放行 `write/merge/list/render` —— 于是两个分支成了
 * 死代码，模型按 schema 调用得到「未知 action：supersede。合法取值：write / merge
 * / list / render。」，反过来怀疑工具没有这个能力（A-DSH41 的变体：错误信息指错方向）。
 *
 * 治法是让 schema 与校验从同一个常量派生，并加元级守卫
 * （test/action-parity.test.mjs）断言「enum 与白名单完全相等」，防止再漂。
 */
export const ACTION_WHITELISTS = Object.freeze({
  autonomy_anchor: Object.freeze(["write", "merge", "list", "render", "refs", "supersede"]),
  autonomy_kb: Object.freeze(["add", "read", "digest", "pinned", "domains", "init"]),
  autonomy_goal: Object.freeze(["set", "update", "list"]),
  autonomy_context: Object.freeze(["judge", "kpi", "policy"]),
  autonomy_scan: Object.freeze(["status", "probe", "diff"]),
});

function rejectUnknownAction(action, allowed) {
  if (allowed.includes(action)) return null;
  return `未知 action：${action || "(空)"}。合法取值：${allowed.join(" / ")}。`;
}

/**
 * @param {object} deps {stateRoot, config, ctx, getRuntime}
 */
export function buildToolDefinitions(deps) {
  const { stateRoot, config } = deps;

  const definitions = [
    {
      name: "autonomy_state",
      description:
        "一眼看全部自我治理状态：未完成的跨会话目标、未关闭的待证伪假设、锚点网络规模、结论保真度、工具可用性、最近闸门拦截。任何会话开头、任何卡点、任何汇报之前先调这个。它回答的问题是「我上次为什么失败，这次凭什么不同」。",
      parameters: {
        type: "object",
        properties: {
          detail: {
            type: "string",
            description: "compact（默认，约 60 行）/ full（含最近 10 条假设与工具全表）",
            enum: ["compact", "full"],
          },
          scope: {
            type: "string",
            description:
              "pending 的范围：session（默认，只看本会话 —— 与闸门实际拦的范围一致）/ all（含其他会话的未决假设正文）。用户问「为什么其他对话里全是报错」时要 all。",
            enum: ["session", "all"],
          },
        },
        required: [],
      },
      execute: async (args, exec) => {
        const full = args?.detail === "full";
        const anchors = loadAnchors(stateRoot);
        // 默认只看本会话：工具输出是「会拦我的数字」，模型据此决定要不要自查。
        // 面板写的是全库（面板是给人看全景的）—— 所以两处数字本来就不同，
        // 这是允许的；不允许的是**口径不明**：两边都得说清自己是哪个口径
        // （A-DSH98：排版可以不同，数字与口径不能含糊）。
        // F9 事故里用户问的是「其他对话里为什么全是报错」—— 那时需要 scope=all 看正文，
        // 而不是只给一个计数。两种视图都必须是真的，且必须标明自己是谁。
        const mySession = sessionIdOf(exec);
        const scopeAll = args?.scope === "all";
        const pending = scopeAll ? loadPending(stateRoot) : loadPending(stateRoot, { sessionId: mySession });
        const foreign = scopeAll ? [] : loadPending(stateRoot).filter((row) => row.sessionId !== mySession);
        const objectives = loadObjectives(stateRoot);
        const kpi = loadKpi(stateRoot);
        const steps = readJson(at(stateRoot, LAYOUT.steps), {}).value ?? {};
        const { rows: gates } = readJsonl(at(stateRoot, LAYOUT.gates));
        // 工具注册状态（第 31 轮）：registration.json 是「宿主到底收没收我的工具」
        // 的唯一现场。§0.1 的 F5/F10 事故里宿主拒收全部 8 个工具，插件毫无察觉 ——
        // 而这个出口（模型自查用的工具）以前根本不提这件事。
        const registration = readJson(at(stateRoot, LAYOUT.registration), null);
        const size = dirSize(stateRoot);

        const out = [`# 自我治理状态（${stateRoot}）`, ""];

        // 数据时刻（第 25 轮审查）：工具输出以前完全不说时间。
        // 「这些数字是什么时候的」是读状态的第一件事 —— 工具报出来的数字
        // 可能已经半小时没变过（没人调用工具），不说清楚就等于让人以为它是此刻的。
        const latestTs = (() => {
          let best = null;
          let bestMs = -Infinity;
          for (const row of gates) {
            const ts = row?.ts;
            if (typeof ts !== "string") continue;
            const ms = Date.parse(ts);
            if (!Number.isFinite(ms) || ms <= bestMs) continue;
            bestMs = ms;
            best = ts;
          }
          return best;
        })();
        out.push(
          latestTs
            ? `数据时刻  ${fmtLocalTime(latestTs, { seconds: true })}（${fmtSpan(latestTs)} · 读取时刻见本条命令的执行时间）`
            : "数据时刻  —（还没有任何闸门判定记录）",
        );
        out.push("");

        out.push(`## 未完成目标 ${objectives.length}`);
        if (objectives.length === 0) out.push("- （无 active 目标 —— 如果手上有活，先用 autonomy_goal set 写下来）");
        for (const objective of objectives) {
          out.push(`- ${objective.id} [${objective.status}] ${objective.title}`);
          out.push(`  下一步：${objective.nextStep || "（未写）"}｜进展 ${(objective.progress ?? []).length} 条｜更新 ${objective.updatedAt}`);
          if (objective.blockedReason) out.push(`  阻塞：${objective.blockedReason}`);
        }

        out.push("", `## 未关闭的待证伪假设 ${pending.length}${scopeAll ? "（全部会话）" : "（本会话）"}`);
        if (pending.length === 0) out.push("- （无 —— 闸门放行）");
        for (const row of pending.slice(0, full ? 10 : 5)) {
          out.push(`- ${row.id} [${row.tool}/${row.outcome}] 出现 ${row.occurrences} 次｜信号 ${row.signals.join(",") || "无"}`);
          out.push(`  假设：${row.hypothesis}`);
          out.push(`  最近原文：${(row.head ?? "").slice(0, 200)}`);
          for (const must of row.mustTest ?? []) out.push(`  · ${must}`);
        }
        if (!scopeAll && foreign.length > 0) {
          // 只给数字是 F9 事故里最刺眼的缺陷：用户问「其他对话为什么全是报错」，
          // 而面板只说「另有 N 条」。必须给出看得见正文的入口，并说明它不拦本会话。
          out.push(`- 另有 ${foreign.length} 条来自其他会话 —— 它们**不拦本会话**（闸门按会话隔离）。`);
          for (const row of foreign.slice(0, 3)) out.push(`  · ${row.id} [${row.tool}/${row.outcome}] ${(row.head ?? "").slice(0, 80)}`);
          out.push(`  要看全部正文：autonomy_state scope=all`);
        }

        out.push("", `## 锚点网络 ${anchors.length} 条（${new Set(anchors.map((a) => a.domain)).size} 个域）`);
        const byKind = {};
        for (const anchor of anchors) byKind[anchor.kind] = (byKind[anchor.kind] ?? 0) + 1;
        if (anchors.length) out.push(`- 类型分布：${Object.entries(byKind).map(([k, v]) => `${k}=${v}`).join(" ")}`);
        const orphans = anchors.filter((anchor) => (anchor.links ?? []).length === 0);
        if (orphans.length) out.push(`- ⚠ 孤立锚点 ${orphans.length} 条：${orphans.slice(0, 5).map((a) => a.id).join(", ")}`);

        // fidelity 为 null = 空库（还没有不可压条目）。null * 100 会算成 0，
        // 于是「还没有数据」被显示成「保真度 0.0%」—— 那是另一个意思。
        const pctText = (value) => (typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "—");
        out.push(
          "",
          kpi.unpinnableTotal === 0
            ? "## 结论保真度 —（还没有不可压条目，谈不上保真度）"
            : `## 结论保真度 ${pctText(kpi.fidelity)}`,
        );
        // 「有凭据」得经得起追问：账本里写着命中了哪些词的才算。
        // 历史标记、按当前尺子重判的那部分：尺子会变、账本也没记凭据，单独说。
        const legacyRejudged = kpi.coverage?.legacyRejudged ?? 0;
        const hardWithLedgerEvidence = Math.max(0, kpi.coveredHard - legacyRejudged);
        out.push(
          `- 不可压条目 ${kpi.unpinnableTotal}｜硬覆盖 ${kpi.coveredHard}（其中 ${hardWithLedgerEvidence} 条账本里写着命中了哪些词）｜标称覆盖 ${kpi.covered}（宽口径 ${pctText(kpi.fidelityLoose)}）`,
        );
        if (legacyRejudged > 0) {
          const words = (kpi.coverage?.legacyRejudgedWords ?? [])
            .map((row) => `${row.word}×${row.count}`)
            .join("、");
          out.push(
            `- 其中 ${legacyRejudged} 条是历史标记、按当前尺子重判（账本没记凭据；尺子变了判定就会变）｜当前尺子命中的词：${words || "（无）"}`,
          );
        }
        if (kpi.coverage?.claimedButWeak) {
          out.push(`- ⚠ 其中 ${kpi.coverage.claimedButWeak} 条标了覆盖但拿不出凭据（只跟「必须」这类通用词命中），不计入保真度`);
        }
        if (kpi.uncovered.length) {
          out.push("- 未覆盖（压缩后无法重建）：");
          for (const row of kpi.uncovered.slice(0, full ? 8 : 3)) out.push(`  · [${row.tool}] ${row.reason}｜${row.head}`);
        }

        out.push("", "## 工具可用性（观测得出，非静态清单）");
        out.push(renderCatalog(stateRoot, full ? 40 : 12));
        // 工具注册（第 31 轮）：模型自查时最该先看的一行，此前整个工具出口都没有它。
        out.push("", "## 工具注册");
        if (registration.corrupt === true) {
          out.push("- ⚠ registration.json 读失败（内容可能坏了）—— 读不到不等于没有：先修这个文件，再谈工具注册");
        } else if (!registration.value) {
          out.push("- 还没读到 registration.json（插件可能还没写过）—— 不知道，不等于没有");
        } else {
          const regOk = Array.isArray(registration.value.ok) ? registration.value.ok.length : null;
          const regFailed = Array.isArray(registration.value.failed) ? registration.value.failed.length : null;
          out.push(`- 已注册 ${regOk === null ? "—" : regOk} 个，失败 ${regFailed === null ? "—" : regFailed} 个`);
          if (regFailed !== null && regFailed > 0) {
            out.push("- ⚠ 有工具注册失败：宿主会拒收它们，闸门随即降级（2026-12-01 实测：宿主拒收全部 8 个工具时，插件自己毫无察觉）");
          }
        }

        out.push("", `## 运行计数 ${JSON.stringify(steps)}`);
        out.push(`## 存储 ${(size.bytes / 1024).toFixed(1)} KB / ${size.files} 文件`);
        const l2Open = (() => {
          try {
            return unresolvedL2(stateRoot, { limit: full ? 20 : 5 });
          } catch {
            return [];
          }
        })();
        if (l2Open.length) {
          out.push("", `## L2 级操作待补证据 ${l2Open.length} 条`);
          for (const row of l2Open) {
            // 第 35 轮：判级理由的新账本字段名是 levelReasons（v0.3.46 起），
            // 历史行仍写 reasons —— 两个名字都认，否则新行的「原因」会静默变空。
            out.push(`- ${row.tool} [${row.outcome}] 原因 ${(row.levelReasons ?? row.reasons ?? []).join(",")}｜callId ${row.callId ?? "-"}`);
          }
          out.push("- 补法：autonomy_anchor 带 sourceCallId，或 autonomy_resolve 的 evidence");
        }
        // 2026-11-29：`consistency` 早就 import 了却零调用 —— 覆盖审计把它列出来才看见。
        // 它回答的是「锚点网络里有没有互相矛盾的东西」，这是模块 5 的全局视角：
        // 写入时的 `associationsFor` 只能看到「新条目 vs 旧条目」，
        // 看不到「两条都已经躺在库里、彼此打架」。
        const conflicts = (() => {
          try {
            return consistency(stateRoot);
          } catch {
            return [];
          }
        })();
        if (conflicts.length) {
          out.push("", `## 可能冲突的锚点 ${conflicts.length} 对（同域内触发词重叠、分值 ≥0.5）`);
          for (const pair of conflicts.slice(0, full ? 8 : 3)) {
            out.push(
              `- ${pair.a} ↔ ${pair.b}（分 ${Number(pair.score).toFixed(2)}，共享触发词：${(pair.shared ?? []).join("/")}）${pair.titles?.[0] ?? ""} × ${pair.titles?.[1] ?? ""}`,
            );
          }
          out.push("- 处理：先复检哪一条是对的，再用 autonomy_anchor action=merge 收敛同概念。冲突不要并列留着 —— 两条都信等于两条都不信。");
        }
        if (gates.length) {
          const blocked = gates.filter((row) => row.kind === "cancel").length;
          out.push(`## 闸门审计 ${gates.length} 次判定，${blocked} 次拦截（最近：${gates.at(-1)?.reason ?? "-"}）`);
        }
        return out.join("\n");
      },
    },

    /* ------------------------------------------------------------ 锚点写入 */
    {
      name: "autonomy_anchor",
      description:
        "写入一条原子锚点（fact/trap/decision/hypothesis/evidence/capability）。硬性要求：必须有 triggers（将来靠什么想起它）、必须有 links（至少 1 条已有锚点 id）、必须有 falsify（如果这条是错的会看到什么）。缺任何一项会被拒绝并告诉你缺什么 —— 这不是表单，是防孤立的机制。confidence=verified 的还必须给 evidence（可核查的 E-id / 文件:行号 / 命令）。写之前先 autonomy_recall 拿 links。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTION_WHITELISTS.autonomy_anchor], description: "write=新建；merge=合并进已有锚点（同概念只留一个）；list=列出；render=导出 Markdown；supersede=推翻一条已失效的结论（钉住 validUntil，不删记录，必须给 falsify 栏位填理由）" },
          id: str("merge 时必填：要合并进的锚点 id（A-012）"),
          reason: str("supersede 时必填：这条为什么不再成立（≥12 字符）。说清「它被什么推翻」，不是「我觉得不对」"),
          title: str("一句话概念标题，能独立看懂（≥4 字符）"),
          fact: str("可直接使用的事实/数值/结论（≥8 字符）。不要写「探索过 X」，要写「X 的值是 Y，因为 Z」"),
          triggers: arr("触发词：将来我会用什么词想起它（≥1，建议 2~5 个）"),
          links: arr("关联锚点 id 列表（≥1，必须已存在）"),
          domain: str("所属域，如 dsh / kernel / reverse / web / general"),
          kind: { type: "string", enum: ["fact", "trap", "decision", "hypothesis", "evidence", "capability"] },
          files: arr("可复现路径或命令"),
          falsify: str("反证条件：如果这条是错的，会看到什么现象（≥6 字符）"),
          confidence: { type: "string", enum: ["verified", "probable", "unverified"] },
          evidence: str("可核查的证据：E-003 / 文件:行号 / 可复现命令。confidence=verified 时必填（≥8 字符）"),
          samples: arr("否定性断言（不成立/不可能/不可行/做不到/被拒绝…）必填 ≥3 条，每条写「样本是什么 + 得到什么原始结果」。一次失败只说明这一次失败（AGENTS.md 第二十原则）。如果只是没找到方法，把 fact 改写成「暂未找到方法（试过 X、Y）」就不用填这个"),
          sourceCallId: str("这条事实来自哪次工具调用的 callId（有则填，KPI 会用它算保真度）"),
          coversErrorClasses: arr("这条锚点解释的是哪几类工具失败（第 50 轮）。填 fail 的类别名：ssrf-blocked / exit-nonzero / syntax-error / edit-not-found / tool-timeout 等。声明 = 「这类错误的修法我写清楚了，不必逐条重建」，会按类别认领记账里的不可压条目；拼错的类别名会被原样退回，不生效。只有在锚点真的解释了这一类错误的成因与修法时才填，不要为了刷覆盖率勾一堆")
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action = String(args?.action ?? "write");
        const badAction = rejectUnknownAction(action, ACTION_WHITELISTS.autonomy_anchor);
        if (badAction) return badAction;
        if (action === "list") {
          const anchors = loadAnchors(stateRoot);
          if (anchors.length === 0) return "（还没有锚点。第一条可以先写最有价值的那个事实。）";
          const byDomain = new Map();
          for (const anchor of anchors) {
            const list = byDomain.get(anchor.domain) ?? [];
            list.push(anchor);
            byDomain.set(anchor.domain, list);
          }
          const lines = [];
          for (const [domain, list] of [...byDomain.entries()].sort()) {
            lines.push(`## ${domain} (${list.length})`);
            for (const anchor of list) lines.push(`- ${anchor.id} ${anchor.title}｜${(anchor.triggers ?? []).join("/")}｜→${(anchor.links ?? []).join(",") || "孤立"}`);
          }
          return lines.join("\n");
        }
        if (action === "render") {
          const result = renderAnchorsMarkdown(stateRoot);
          return `已导出 ${result.count} 条锚点到 ${result.path}`;
        }
        if (action === "refs") {
          const inbound = linkedFrom(stateRoot, String(args?.id ?? ""));
          if (!inbound.count) return `${inbound.id} 没有被任何锚点引用（它是叶子）`;
          return [
            `${inbound.id} 被 ${inbound.count} 条锚点引用：`,
            ...inbound.anchors.map((row) => `· ${row.id} [${row.kind}] ${row.title}${row.validUntil ? "（已失效）" : ""}`),
          ].join("\n");
        }
        if (action === "supersede") {
          // 推翻一条锚点：只钉时间与理由，记录留在库里（删了就没法回答「那天它说的是什么」）。
          // 理由借用 falsify 栏位？不行 —— falsify 是「如果它错了会看到什么」，
          // 与「为什么撤掉它」是两件事。所以这里要求 evidence 必填且够长。
          const superseded = supersedeAnchor(stateRoot, String(args?.id ?? ""), {
            // reason 优先取 schema 声明的 reason；evidence 是历史调用方式（第 46 轮之前只有 evidence 可用）。
            reason: String(args?.reason ?? args?.evidence ?? ""),
            evidence: String(args?.sourceCallId ?? ""),
          });
          const note = superseded.dependentsCount
            ? `\n注意：还有 ${superseded.dependentsCount} 条锚点引用它（${superseded.dependents.join(", ")}），它们的 links 现在指向一条失效结论 —— 需要用 autonomy_anchor 的 merge 或新锚点把它们接出去。`
            : "";
          return `已推翻 ${superseded.id}（validUntil=${superseded.validUntil}）：${superseded.supersededReason}${note}`;
        }
        if (action === "merge") {
          const merged = mergeAnchor(stateRoot, String(args.id ?? ""), {
            fact: args.fact,
            triggers: args.triggers ?? [],
            links: args.links ?? [],
            files: args.files ?? [],
            confidence: args.confidence,
          });
          const covered = markCovered(stateRoot, { pins: pinReasons(String(args.fact ?? "")), anchorId: merged.id });
          const classes = markErrorClassCovered(stateRoot, args?.coversErrorClasses ?? [], merged.id);
          return `已合并：${merged.id} ${merged.title}\n关联：${merged.links.join(", ")}${coverageNote(covered)}${errorClassNote(classes)}`;
        }

        // write
        const draft = {
          title: args?.title,
          fact: args?.fact,
          triggers: args?.triggers ?? [],
          links: args?.links ?? [],
          domain: args?.domain ?? "general",
          kind: args?.kind ?? "fact",
          files: args?.files ?? [],
          falsify: args?.falsify,
          confidence: args?.confidence ?? "probable",
          evidence: args?.evidence,
          samples: args?.samples ?? [],
          source: args?.sourceCallId ? { callId: args.sourceCallId } : null,
        };
        try {
          const record = writeAnchor(stateRoot, draft, { allowFirstWithoutLinks: config.allowFirstAnchorWithoutLinks });
          const covered = markCovered(stateRoot, { callId: args?.sourceCallId, pins: pinReasons(record.fact), anchorId: record.id });
          const classes = markErrorClassCovered(stateRoot, args?.coversErrorClasses ?? [], record.id);
          // 带上 sourceCallId 写锚点 = 这次调用有了证据链，L2 待补证据的条目销账。
          const l2Credit = markEvidence(stateRoot, args?.sourceCallId, record.id);
          const neighbors = (record.links ?? []).map((id) => {
            const target = loadAnchors(stateRoot).find((anchor) => anchor.id === id);
            return target ? `${id} ${target.title}` : id;
          });
          return [
            `已写入 ${record.id}：${record.title}`,
            `事实：${record.fact}`,
            `触发词：${record.triggers.join(" / ")}`,
            `关联：${neighbors.join("；")}`,
            `域：${record.domain}｜类型：${record.kind}｜置信度：${record.confidence}`,
            `反证条件：${record.falsify}`,
            // 模块 5：写入成功时把「疑似冲突」摊出来（writeAnchor 已在写盘前算好）。
            // 冲突不是错误 —— 是「复检的触发器」：两条矛盾的锚点同时存在，比没有锚点更糟。
            record.conflicts?.length
              ? `⚠ 写入成功，但与这些旧锚点疑似冲突：${record.conflicts.join("、")} —— 先复检哪一条是对的；确认这条是对的就用 merge 把旧的那条收敛进来，确认旧的才是对的就删掉这条。`
              : "",
            l2Credit ? `已为 L2 调用 ${args.sourceCallId} 补上证据 ID` : "",
            coverageNote(covered).trim(),
            errorClassNote(classes).trim(),
          ]
            .filter(Boolean)
            .join("\n");
        } catch (error) {
          if (error instanceof AnchorRejected) {
            // 主动联想器（模块 5）：拒绝时不是简单说"不行"，而是把「和哪几条旧锚点冲突或互补」
            // 直接摊出来。冲突必须提示复检 —— 两条矛盾的锚点同时存在，比没有锚点更糟。
            const assoc = (() => {
              try {
                return associationsFor(stateRoot, draft);
              } catch {
                return { conflicts: [], complements: [], candidates: [] };
              }
            })();
            const candidates = (assoc.complements.length ? assoc.complements : assoc.candidates).slice(0, 5);
            const hint = candidates.length
              ? `\n候选关联（直接拿去填 links）：\n${candidates.map((row) => `- ${row.id} ${row.title}（${row.signals.join("+")}, ${row.score}）`).join("\n")}`
              : "\n候选关联：无 —— 当前没有在触发词/域/事故事实上达到 ≥2 个信号的旧锚点。请自己挑一条最相关的旧 id 填进 links（哪怕相关度低），孤立锚点等于没有锚点。";
            const conflictHint = assoc.conflicts.length
              ? `\n⚠ 与这些旧锚点可能冲突（同触发词或同标题，但事实不同）：\n${assoc.conflicts
                  .slice(0, 5)
                  .map((row) => `- ${row.id} ${row.title}`)
                  .join("\n")}\n冲突不要并列写进去 —— 先复检哪一条是对的，用 merge 收敛同概念。`
              : "";
            return `锚点被拒绝：${error.reason}\n${error.hint ?? ""}${hint}${conflictHint}`;
          }
          throw error;
        }
      },
    },

    /* ------------------------------------------------------------ 锚点检索 */
    {
      name: "autonomy_recall",
      description:
        "从锚点网络检索：触发词命中 → 图上扩散 1~2 跳 → 关联度排序。不是关键词匹配，会告诉你是「因为哪个触发词/同域/概念词重叠」才命中，以及是几跳扩散到的。卡点时先调它，禁止从零思考。",
      parameters: {
        type: "object",
        properties: {
          query: str("现在要想起什么。可以是问题、触发词、或者一段卡住的描述"),
          domain: str("限定域（可选）"),
          limit: { type: "number", description: "返回条数（默认 6，最大 20）" },
          hops: { type: "number", description: "图扩散跳数 0~2（默认 1）" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const result = recall(stateRoot, {
          query: String(args?.query ?? ""),
          domain: args?.domain,
          limit: args?.limit,
          hops: args?.hops,
        });
        if (result.rows.length === 0) {
          return `锚点库里没有命中（已扫 ${result.scanned} 条，索引词 ${result.indexed} 个）。换个触发词，或先把这条新事实写成锚点。`;
        }
        const lines = [`命中 ${result.rows.length} 条（库 ${result.scanned} 条 / 索引词 ${result.indexed} 个）：`];
        for (const row of result.rows) {
          lines.push("");
          lines.push(`${row.id} ${row.title}　score=${row._score.toFixed(2)} 因为[${row._why.join(", ")}]`);
          lines.push(`  触发词：${(row.triggers ?? []).join(" / ")}`);
          lines.push(`  事实：${String(row.fact ?? "").replace(/\n/g, " ")}`);
          lines.push(`  关联：${(row.links ?? []).join(", ") || "（孤立）"}｜域 ${row.domain}｜${row.confidence}`);
          lines.push(`  反证：${row.falsify}`);
          if ((row.files ?? []).length) lines.push(`  文件：${row.files.join(" | ")}`);
        }
        // 记下"这次谁被想起过"：自检第 8 项靠这张表找出「写下来之后再没被想起」的锚点。
        // 写失败不影响召回 —— 召回是主线，统计是副产物。
        try {
          appendJsonl(at(stateRoot, LAYOUT.recallHits), {
            ts: new Date().toISOString(),
            ids: result.rows.map((row) => row.id),
            query: String(args?.query ?? "").slice(0, 120),
          });
        } catch {
          /* 统计失败不该让召回失败 */
        }
        return lines.join("\n");
      },
    },

    /* ------------------------------------------------------------ 关闸 */
    {
      name: "autonomy_resolve",
      description:
        "关闭一条待证伪假设。verdict 只有三种：refuted（假设被证伪 = 我原来的判断错了）/ confirmed（假设成立 = 能力真的不可用，转成 trap 锚点）/ abandoned（显式放弃，写明代价）。必须给 evidence（哪一条观测支持这个结论，≥12 字符）。这是唯一能解除闸门拦截的工具（除只读工具外）。",
      parameters: {
        type: "object",
        properties: {
          id: str("假设 id（H-001）"),
          verdict: { type: "string", enum: ["refuted", "confirmed", "abandoned"] },
          evidence: str("支持这个结论的具体观测（≥12 字符）。「大概是这样」不算证据，要写命令+输出要点"),
          note: str("补充说明"),
          reopen: { type: "boolean", description: "true 时改判一条已关闭的 abandoned（只允许 abandoned 改出，必须同时给 evidence + reason）" },
          reason: str("reopen 时必填：为什么这次判断和上次不同（≥12 字符）"),
          samples: arr("verdict=confirmed 时必填：≥6 个独立样本，每个写清「样本是什么 + 得到什么原始结果」（3/n 置信上界 ≤50% 才算证据）"),
          makeAnchor: { type: "boolean", description: "true 时同时把结论写成锚点（需要给 anchorTitle/anchorFalsify/anchorLinks）" },
          anchorTitle: str("锚点标题"),
          anchorFalsify: str("锚点反证条件"),
          anchorLinks: arr("锚点关联 id"),
          anchorTriggers: arr("锚点触发词"),
        },
        required: ["id", "verdict", "evidence"],
      },
      execute: async (args) => {
        // resolveHypothesis 在参数不合法时**抛异常**（verdict 不在枚举 / evidence 太短 /
        // 假设不存在 / 已关闭），这是刻意的：它要保证「关闭」这件事要么完整发生要么不发生。
        // 但工具层必须把异常变成可读文本 —— 模型拿到的不该是「工具调用失败」这个黑盒，
        // 而该是「verdict 只能是 refuted/confirmed/abandoned」。
        // 审查时实测：`autonomy_resolve` 传 null / 空对象 / 非法 verdict 都会直接抛出，
        // 在真宿主里表现为一条没有线索的工具错误。
        let target;
        try {
          // reopen：改判一条已关闭的 abandoned（review 找出的错账）。
          // 只允许 abandoned 改出，必须同时给 evidence + reason，由 gate.js 写 history 留痕。
          target = args?.reopen
            ? reopenHypothesis(stateRoot, String(args?.id ?? ""), String(args?.verdict ?? ""), {
                evidence: args?.evidence,
                reason: String(args?.reason ?? ""),
                samples: args?.samples,
              })
            : resolveHypothesis(stateRoot, String(args?.id ?? ""), String(args?.verdict ?? ""), {
                evidence: args?.evidence,
                note: args?.note,
                samples: args?.samples,
              });
        } catch (error) {
          return `关闭失败：${error?.message ?? error}`;
        }
        const lines = [`已关闭 ${target.id}：${target.status}`, `证据：${target.resolution.evidence}`];
        if (args?.note) lines.push(`说明：${target.resolution.note}`);

        if (args?.makeAnchor) {
          try {
            const anchors = loadAnchors(stateRoot);
            const record = writeAnchor(stateRoot, {
              title: String(args.anchorTitle ?? `${target.tool} ${target.status}: ${target.signals.join(",")}`).slice(0, 80),
              fact: `${target.hypothesis}\n结论（${target.status}）：${target.resolution.evidence}`,
              triggers: args.anchorTriggers?.length ? args.anchorTriggers : [target.tool, target.signals[0] ?? "failure", target.status],
              links: args.anchorLinks?.length ? args.anchorLinks : anchors.slice(-1).map((a) => a.id),
              domain: "trap",
              kind: target.status === "confirmed" ? "trap" : "decision",
              falsify: String(args.anchorFalsify ?? "若同一现象在换样本后不再出现，则本结论作废"),
              confidence: target.status === "refuted" ? "verified" : "probable",
              // 关闭假设时已经强制过 evidence ≥12 字符，这里直接复用 ——
              // 否则「refuted ⇒ verified」会立刻撞上 verified 必须有证据的规则（自相矛盾）。
              evidence: target.status === "refuted" ? `autonomy_resolve ${target.id}：${target.resolution.evidence}` : null,
            });
            lines.push(`已锚点化：${record.id} ${record.title}（关联 ${record.links.join(",")}）`);
            // 关假设 + 落锚点 = 这次失败已经有证据链，L2 待补证据的条目可以销账。
            if (markEvidence(stateRoot, target.callId, record.id)) {
              lines.push(`已为 L2 调用 ${target.callId} 补上证据 ID：${record.id}`);
            }
          } catch (error) {
            lines.push(`锚点写入失败（假设已关闭，不影响）：${error?.message ?? error}`);
          }
        }
        // 关闭一条假设之后要回答的是「**这个会话**还剩几条」，不是「全库还剩几条」。
        // 用全量会喊「仍有 3 条未决假设，闸门继续拦截」，而那 3 条属于别的会话、
        // 根本不会拦本会话 —— 2026-11-29 真机复现：本会话 0 条时 resolve 仍在喊闸门在拦，
        // 会骗模型去做不必要的自救（这正是「输入与行为不一致」的又一处）。
        const still = loadPending(stateRoot, { sessionId: target.sessionId ?? null });
        const others = loadPending(stateRoot).length - still.length;
        if (still.length) {
          lines.push(`本会话仍有 ${still.length} 条未决假设，闸门继续拦截：${still.map((r) => r.id).join(", ")}`);
        } else if (others > 0) {
          lines.push(`本会话已放行（无未决假设）。另有 ${others} 条来自其他会话 —— 它们在面板可见，但不影响本会话的闸门。`);
        } else {
          lines.push("闸门已放行（无未决假设）。");
        }
        return lines.join("\n");
      },
    },

    /* ------------------------------------------------------------ 知识库 */
    {
      name: "autonomy_kb",
      description:
        "按域分片的结构化知识库（索引/关键机制/约束/未解问题四段）。add 必须带 anchorId —— 知识库里每条都要能追到锚点。digest 在字符预算内给结构化视图（带数值/约束的条目优先保留）；pinned 导出「不许压缩」清单。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTION_WHITELISTS.autonomy_kb] },
          domain: str("域（默认 general）"),
          section: { type: "string", enum: ["index", "mechanism", "constraint", "open"] },
          text: str("要点正文（add 时必填）"),
          anchorId: str("支撑这条要点的锚点 id（add 时必填，形如 A-012）"),
          budget: { type: "number", description: "digest 的字符预算（默认 3000）" },
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action = String(args?.action ?? "digest");
        const badAction = rejectUnknownAction(action, ACTION_WHITELISTS.autonomy_kb);
        if (badAction) return badAction;
        const domain = String(args?.domain ?? "general");
        if (action === "domains") {
          const domains = listDomains(stateRoot);
          return domains.length ? `已有域（${domains.length}）：${domains.join(", ")}` : "（还没有任何知识库分片）";
        }
        if (action === "init") {
          const written = writeShard(stateRoot, domain, { domain, index: [], mechanism: [], constraint: [], open: [] });
          return `已初始化分片 ${written.path}`;
        }
        if (action === "add") {
          try {
            const result = addNote(stateRoot, { domain, section: args?.section ?? "mechanism", text: args?.text, anchorId: args?.anchorId });
            return `已写入 ${result.path}\n[${result.section}] ${result.entry}`;
          } catch (error) {
            return `写入被拒：${error?.message ?? error}`;
          }
        }
        if (action === "pinned") {
          const pinned = renderPinned(stateRoot);
          return `不许压缩的约束 ${pinned.count} 条：\n${pinned.text}`;
        }
        if (action === "read") {
          const shard = readShard(stateRoot, domain);
          const lines = [`# ${domain}`];
          for (const [key, items] of Object.entries(shard)) {
            if (key === "domain") continue;
            lines.push(`## ${key}（${items.length}）`);
            for (const item of items) lines.push(`- ${item}`);
          }
          return lines.join("\n");
        }
        const result = digest(stateRoot, domain, Number(args?.budget ?? 3000));
        return result.text;
      },
    },

    /* ------------------------------------------------------------ 目标 */
    {
      name: "autonomy_goal",
      description:
        "跨会话持久的目标栈。目标未完成时，每步开始前插件会主动注入进度提醒 —— 汇报是插入不是替代。blocked 必须给具体阻塞条件（≥12 字符，别人能复核）。这是「永不停止」的实际载体：新会话开头它会出现在系统提示里。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTION_WHITELISTS.autonomy_goal] },
          id: str("update 时的目标 id（O-001）"),
          title: str("目标标题（set 时必填，≥4 字符）"),
          nextStep: str("下一步具体动作（写清楚到能直接执行）"),
          acceptance: str("验收标准：怎么算达成"),
          status: { type: "string", enum: ["active", "done", "blocked", "paused", "dropped"] },
          blockedReason: str("status=blocked 时必填，具体到能被别人复核"),
          note: str("进展备注（会累积进 progress）"),
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action = String(args?.action ?? "list");
        const badAction = rejectUnknownAction(action, ACTION_WHITELISTS.autonomy_goal);
        if (badAction) return badAction;
        if (action === "set") {
          // 与 update 分支保持同一种失败形态：把拒绝原因变成可读文本交回模型，
          // 不要让 setObjective 的 throw 冒成工具异常 —— 模型看到 stack 不会知道该改哪个参数。
          try {
            const record = setObjective(stateRoot, {
              title: args?.title,
              nextStep: args?.nextStep,
              acceptance: args?.acceptance,
              note: args?.note,
            });
            return `目标已登记：${record.id} ${record.title}\n下一步：${record.nextStep || "（未写）"}\n验收：${record.acceptance || "（未写）"}`;
          } catch (error) {
            return `登记被拒：${error?.message ?? error}`;
          }
        }
        if (action === "update") {
          try {
            const record = updateObjective(stateRoot, String(args?.id ?? ""), {
              status: args?.status,
              nextStep: args?.nextStep,
              blockedReason: args?.blockedReason,
              note: args?.note,
            });
            return `已更新 ${record.id}：status=${record.status}｜下一步=${record.nextStep || "-"}${record.blockedReason ? `｜阻塞=${record.blockedReason}` : ""}`;
          } catch (error) {
            return `更新被拒：${error?.message ?? error}`;
          }
        }
        const objectives = loadObjectives(stateRoot, { includeClosed: true });
        if (objectives.length === 0) return "（目标栈为空）";
        const lines = [];
        for (const objective of objectives) {
          lines.push(`${objective.id} [${objective.status}] ${objective.title}`);
          lines.push(`  下一步：${objective.nextStep || "-"}｜验收：${objective.acceptance || "-"}`);
          if (objective.blockedReason) lines.push(`  阻塞：${objective.blockedReason}`);
          for (const step of (objective.progress ?? []).slice(-3)) lines.push(`  · ${step.ts} ${step.note}`);
        }
        return lines.join("\n");
      },
    },

    /* ------------------------------------------------------------ 上下文经济学 */
    {
      name: "autonomy_context",
      description:
        "判定一段上下文该不该被压缩。KPI 是「结论保真度」不是 token 用量。判据只有一句：删掉之后还能不能重建这条推理。含失败原因/数值/偏移/errno/约束的一律不可压，必须先落成锚点。返回不可压原因与已登记的 pin 条目。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTION_WHITELISTS.autonomy_context] },
          text: str("要判定的内容（judge 时必填）"),
          outcome: { type: "string", description: "该内容的结果类别（ok/error/empty/all-zero/suspicious-clean/truncated）" },
          reversible: { type: "boolean", description: "能否靠重跑同一命令重建（默认 true）" },
          conflictsWithBelief: {
            type: "boolean",
            description: "这段结论是否与已有锚点矛盾（是则强制 L2，必须当场判定谁错）",
          },
          tool: str("来源工具名"),
          command: str("来源命令（判不可逆用：dd / fastboot flash / rm -rf 之类）"),
          callId: str("来源调用 id"),
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action = String(args?.action ?? "kpi");
        const badAction = rejectUnknownAction(action, ACTION_WHITELISTS.autonomy_context);
        if (badAction) return badAction;
        if (action === "policy") {
          const pinned = renderPinned(stateRoot);
          // 2026-11-29：这里原来硬编码了一份政策文本，而 economics.js 里还有一份
          // COMPRESSION_POLICY 常量 —— 两处真源，改一处另一处必然过期（A-DSH25 同类）。
          // 审计脚本正是靠「COMPRESSION_POLICY 零调用」发现了它：单一真源被绕过时，
          // 死的不是一个常量，是「改一处就能改全部」这个承诺。
          return [
            COMPRESSION_POLICY,
            "",
            `## 当前不许压的约束 ${pinned.count} 条`,
            pinned.text,
          ].join("\n");
        }
        if (action === "kpi") return renderKpi(stateRoot);
        const text = String(args?.text ?? "");
        const fakeExecution = {
          name: String(args?.tool ?? "autonomy_context"),
          arguments: args?.command ? { command: String(args.command) } : {},
        };
        // 不传 outcome 就自己判：模型经常只贴一段文字问"这个能压吗"，
        // 让它还必须先想清楚 outcome 是多余的负担。
        const outcome = args?.outcome
          ? String(args.outcome)
          : classifyResult(fakeExecution, { content: [{ type: "text", text }] }).outcome;
        // 判级也在这里接上：这段内容若要进交付物/与旧信念冲突，就是 L2，必须留证据。
        const graded = gateLevel({
          execution: fakeExecution,
          outcome,
          conflictsWithBelief: Boolean(args?.conflictsWithBelief),
        });
        const verdict = decideCompression(stateRoot, {
          text,
          outcome,
          reversible: args?.reversible !== false,
          tool: args?.tool,
          callId: args?.callId,
        });
        const levelHint =
          graded.level === "L0"
            ? "判级：L0（可重跑、无副作用）—— 直接做，不必留证据。"
            : graded.level === "L1"
              ? `判级：L1（${graded.reasons.join("+")}）—— 批量/失败的运行抽样验首例与末例，异常即停。`
              : `判级：L2（${graded.reasons.join("+")}）—— 不是不许做，是做完必须留证据 ID：写锚点时给 evidence，并用 sourceCallId 销掉这条欠账。`;
        return [
          `结果类别：${outcome}${args?.outcome ? "（自报）" : "（自动判定）"}`,
          levelHint,
          "",
          verdict.compressible ? "可压缩" : "不可压缩",
          `原因：${verdict.reason}`,
          verdict.pins.length ? `命中不可压特征：${verdict.pins.join(" | ")}` : "未命中数值/约束特征",
          verdict.recorded ? "已登记为待覆盖条目（写入锚点后自动标记覆盖）" : "",
          verdict.compressible ? "" : "→ 先 autonomy_anchor 把它落成锚点，再压缩上下文。",
        ]
          .filter(Boolean)
          .join("\n");
      },
    },

    /* ------------------------------------------------------------ 工具自发现 */
    {
      name: "autonomy_scan",
      description:
        "工具/能力自发现。从真实调用观测出每个工具的调用数、成功率、失败模式，并给出可用性判定（usable / flaky / suspect-unusable）。同时探测宿主工具注册表能否枚举（不能就明说不能，不编造）。用来回答「这个环境里到底有什么能用」以及「哪个工具在这里总是坏」。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTION_WHITELISTS.autonomy_scan] },
          tool: str("可选：指定工具名，列出它最近几次失败的原文（排障用。失败原文比失败率有用得多）"),
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action = String(args?.action ?? "status");
        const badAction = rejectUnknownAction(action, ACTION_WHITELISTS.autonomy_scan);
        if (badAction) return badAction;
        if (action === "probe") {
          const probe = probeToolRegistry(deps.getTools?.());
          return [
            probe.ok ? "工具注册表可枚举" : "工具注册表不可枚举（诚实记录，不编造清单）",
            probe.reason ? `原因：${probe.reason}` : "",
            `可见方法：${(probe.methods ?? []).join(", ") || "无"}`,
            probe.enumerable.length ? `可枚举接口：${probe.enumerable.join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("\n");
        }
        if (action === "diff") {
          const diff = diffCapabilities(stateRoot);
          return [
            `能力快照：共 ${diff.total} 个工具被观测过`,
            `新增（本轮第一次出现）：${diff.fresh.join(", ") || "无"}`,
            `可疑不可用：${diff.flipped.join(", ") || "无"}`,
            "",
            "## 从工具输出里读到的能力清单",
            renderDiscovered(stateRoot),
          ].join("\n");
        }
        const catalog = loadCatalog(stateRoot);
        const lines = [
          "## 工具可用性（观测得出）",
          renderCatalog(stateRoot, 60),
          "",
          "## 从工具输出里读到的能力清单",
          renderDiscovered(stateRoot),
        ];
        const suspects = Object.values(catalog.entries).filter((entry) => entry.verdict?.startsWith("suspect-unusable"));
        if (suspects.length) {
          lines.push("", "## 可疑不可用 —— 注意：这是「这里用不了」，不是「不存在」");
          for (const entry of suspects) lines.push(`- ${entry.name}（${entry.calls} 次全失败：${(entry.failureModes ?? []).join(" | ")}）`);
          lines.push("按第二十原则：否定一个能力前，至少换 3 个样本再判。");
        }
        // 2026-11-29：`recentFailures` 零调用，审计把它列出来才发现 ——
        // 失败率能告诉你「哪个工具总是坏」，但排障要的是「上次它到底说了什么」。
        const tool = String(args?.tool ?? "").trim();
        if (tool) {
          const recent = recentFailures(stateRoot, tool, 5);
          lines.push("", `## ${tool} 最近 ${recent.length} 次失败原文`);
          if (!recent.length) {
            lines.push("- 没有失败记录（或者这个工具名从未失败过 —— 检查拼写）");
          } else {
            for (const row of recent) {
              lines.push(`- ${row.id} [${row.outcome}] 信号 ${(row.signals ?? []).join(",")}`);
              lines.push(`  ${String(row.head ?? "").replace(/\n/g, " ").slice(0, 200)}`);
            }
          }
        }
        return lines.join("\n");
      },
    },
    {
      name: "autonomy_triage",
      description:
        "给未决假设分诊，回答「这一堆未决里哪些是噪声、哪些真要查」。判据不是单次结果，而是同类事件在窗口内的成功样本（外部先例：SRE 错误预算 / circuit breaker / flaky test 检测）。三种去处：同工具在这条假设创建之后成功过的判 refuted（证据是成功次数）；静默超过窗口的判 stale（显式放弃并写清代价）；一次都没成功且仍在复现的留给人工看现场——那一类永不自动关闭。默认只给建议，apply=true 才真的关。",
      parameters: {
        type: "object",
        properties: {
          apply: { type: "boolean", description: "默认 false 只给建议；true 才真的把「有成功证据」和「已过期」的假设关掉" },
          windowHours: { type: "number", description: "多久没再复现算过期，默认 12 小时" },
        },
      },
      execute: async (args) => {
        const pending = loadPending(stateRoot);
        const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
        const records = readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows;
        const input = { pending, gates, records };
        const windowHours = Number(args?.windowHours);
        if (Number.isFinite(windowHours) && windowHours > 0) input.windowMs = windowHours * 60 * 60 * 1000;
        const result = triagePending(input);
        const lines = [renderTriage(result)];

        if (args?.apply !== true) {
          if (result.summary.refutable + result.summary.stale > 0) {
            lines.push("", "这只是建议。要真的关掉，再调一次并传 apply:true。");
          }
          return lines.join("\n");
        }

        let closed = 0;
        const skipped = [];
        for (const item of [...result.autoResolvable, ...result.stale]) {
          // stale 没给 verdict（它不是"假设错了"，是"没人再碰它了"），按 abandoned 记，
          // 代价已经写在 evidence 里。refuted 与 abandoned 的区别要保留：
          // refuted = 这次失败解释掉了；abandoned = 我不查了。
          const verdict = item.verdict ?? "abandoned";
          try {
            resolveHypothesis(stateRoot, item.id, verdict, { evidence: item.evidence });
            closed += 1;
            lines.push(`已关闭 ${item.id} → ${verdict}`);
          } catch (error) {
            // 单条失败不中断整批：别的会话可能刚关掉同一条（id 不存在 / 已关闭）。
            skipped.push(`${item.id}：${error?.message ?? error}`);
          }
        }
        lines.push(
          "",
          `关闭 ${closed} 条${skipped.length ? `，${skipped.length} 条跳过（${skipped.join("；")}）` : ""}。剩下的 ${result.escalate.length} 条需要人看现场。`,
        );
        return lines.join("\n");
      },
    },
    {
      name: "autonomy_audit",
      description:
        "自检：主动巡检 .state，回答「这套自治理机制哪里在骗自己」。逐项检查（项数会随实现增长，输出里每项都有标题，不在这里写死）：L2 级操作有没有留下证据（只算不可逆/自报/与锚点冲突这三类，可疑干净不算欠账）、有没有假设挂了太久（这是存活时长，不是多久没再出现）、锚点有没有孤立的或缺反证条件的、有锚点的域知识库是不是空的、闸门 suppressed 占比是不是偏高、有没有积压的可分诊假设、有没有冷锚点（30 天没被召回）、被放弃的能力之后是否又能用、有没有反复被召回却没人引用的锚点、状态文件里有没有解析失败的坏行（底层 readJsonl 会报 skipped，但底层老实不代表有人看）、状态文件里有没有解析成功但形状不对的行（{} 也会静默消失）。纯读，一个字节都不改，所以可以无脑定时跑。每次给出 count 与具体条目 id，并附下一步该跑哪个命令。",
      parameters: {
        type: "object",
        properties: {
          staleDays: { type: "number", description: "假设挂多少天算「没人管」，默认 3 天" },
          windowHours: { type: "number", description: "分诊时多久没复现算过期，默认 12 小时" },
        },
      },
      execute: async (args) => {
        const staleDays = Number(args?.staleDays);
        const windowHours = Number(args?.windowHours);
        const options = {};
        if (Number.isFinite(staleDays) && staleDays > 0) options.staleDays = staleDays;
        if (Number.isFinite(windowHours) && windowHours > 0) options.windowHours = windowHours;
        return renderAudit(selfAudit(stateRoot, options));
      },
    },
    {
      name: "autonomy_report",
      description:
        "交接报告：把「这套机制现在处于什么状态、凭什么这么说」打成一份能带走的 Markdown —— 自检十一项、假设分诊、未决假设（含最久一条挂了多久）、目标栈、锚点网络按域/类型/置信度拆开、数据体量。面板给实时快照，CLI 给单点查询，报告是给「另一个会话 / 另一个人 / 三天后的自己」看的。纯读，不落盘；数字全部现算，不接受缓存，避免把上次的数字当现状。",
      parameters: {
        type: "object",
        properties: {
          section: {
            type: "string",
            description: "只取某一节（selfaudit/triage/pending/objectives/anchors/ledger），默认全部",
          },
        },
      },
      execute: async (args) => {
        const markdown = renderReport(buildReport(stateRoot));
        const want = String(args?.section ?? "").trim();
        if (!want) return markdown;
        // 单节筛选：按 `## N. 标题` 切块，找不到就明说找不到（不返回整份冒充命中）。
        const blocks = markdown.split(/\n(?=## )/);
        const hit = blocks.filter((block) => block.toLowerCase().includes(want.toLowerCase()));
        return hit.length > 0
          ? hit.join("\n")
          : `没有名为 ${want} 的小节。可用：selfaudit / triage / pending / objectives / anchors / ledger`;
      },
    },
  ];

  // 宿主工具定义要求 output.schema + output.render（对照 dsh-tool-session-query 的 TEXT_OUTPUT）。
  // 真宿主事故里 8 个工具全部注册失败、闸门被迫降级，根因就是这一栏缺失 —— 本地假 ctx 从不校验，
  // 所以 s1–s7 全绿也发现不了（A-DSH35 的又一例：零校验等于没写）。
  return definitions.map((definition) => ({
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: value === undefined || value === null ? "" : String(value) }],
    },
    ...definition,
  }));
}
