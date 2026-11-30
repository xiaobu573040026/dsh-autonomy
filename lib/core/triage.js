/**
 * 假设自动分诊（triage）—— 给「只进不出」的假设队列补一个出口。
 *
 * ## 事故：僵尸假设
 *
 * 2026-11-29 20:05 盘库实测：
 *   pending.jsonl 145 行 → open 10 条，分散在 4 个会话，
 *   全是同一种东西：「本次 ops_bash 以 error 结束」「本次 read 以 error 结束」。
 *
 * 它们的共同点是：**之后同一工具成功了几十上百次**，假设却还挂着 open。
 * （.state/gates.jsonl 里 outcome=ok 有 434 条，其中 ops_bash 占大头。）
 *
 * 为什么会长成这样：`needsHypothesis()` 对任何非 OK 结果都强制生成假设 ——
 * 这条规则本身是对的（AGENTS.md 第二十原则：一次失败只说明"这一次失败了"，
 * 不能推出"这个能力不存在"）。但它**没有配对的关闭机制**：
 * 自动生成 + 只能手动关闭 = 只进不出的队列。
 *
 * 后果不是"数字不好看"，是闸门失效：闸门规则里有「未决 ≥3 条无条件硬拦」，
 * 于是三个会话各留一条噪声，就能把第四个会话的正常工作拦死。
 * 噪声一旦能拦人，人就会去关闸门 —— 闸门从此不再保护任何东西。
 *
 * ## 外部先例（AGENTS.md 第二原则）
 *
 * - **SRE 错误预算**：单次失败不算故障，判据是窗口内的错误率
 * - **Circuit breaker**（Fowler / Hystrix）：连续失败才 open，一次成功即半开探测
 * - **Flaky test 检测**：同一用例有成功有失败 → 标 flaky，而不是 failing
 *
 * 三者共同点：**判据是「同类事件在该窗口内的成功样本」，不是单次结果。**
 * 本模块照抄这一条。
 *
 * ## 只敢做什么
 *
 * 自动判 **refuted**（"不是能力缺失"）—— 有成功证据，这个结论永远安全。
 * 永远不自动判 **confirmed**（"能力真的坏了"）—— 那需要人看现场，
 * 机器只敢说"不是坏了"，不敢说"就是坏了"。
 *
 * 判 refuted 的意义在措辞上：它不是"这条假设错了"，而是"这次失败已经解释掉了，
 * 不必再拿它当阻碍"。原始记录一条不删，只改 status 与 resolution。
 */

// 工具名必须走 judge.js 的 canonicalToolName：宿主给的原始名有 `ops_bash` 与 `bash` 两种写法，
// gates 里记的是 `ops_bash`，pending 里两种都有（真机实测 ops_bash 97 条 / bash 2 条）。
// 不归一化就等于「两个名字各算一份成功样本」——那 2 条永远匹配不到 2047 条成功，会被判「要人看现场」。
// 这正是 A-094 的复发现场：当时修的是 judge.js，triage 是新写的模块，又漏了一次。
import { canonicalToolName } from "./judge.js";
import { fmtLocalTime } from "./time.js";

export const TRIAGE_REFUTED = "refuted";
export const TRIAGE_STALE = "stale";
export const TRIAGE_ESCALATE = "escalate";
/** 放弃复核的两档结论。 */
export const REVIEW_SUSPICIOUS = "suspicious";
export const REVIEW_CLEAN = "clean";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 两个「时间」量，名字必须分得开，否则同一批假设会被报成两个数（第十三轮审查）。
 *
 * - **静默窗口**（`DEFAULT_QUIET_MS`，12 小时）：`now - lastSeen`，即「多久没再复现」。
 *   triage 用它判 stale —— 不复现的失败不该继续占着未决队列。到这个数会**真的关**（abandoned）。
 * - **存活时长**（`DEFAULT_STALE_DAYS`，3 天）：`now - createdAt`，即「从创建到现在挂了多久」。
 *   selfaudit 用它提醒「这条一直没人处理」。只 warn，不改状态。
 *
 * 两者量纲不同、后果不同（一个真关、一个只报），所以窗口值不同是**有意的**，
 * 但以前两处各写一遍默认值、又都叫「没人管」，读者会以为其中一个算错了。
 * 现在默认值只在这里定义一次，selfaudit 从这里 import。
 */
export const DEFAULT_QUIET_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_STALE_DAYS = 3;

function tsOf(value) {
  const ms = Date.parse(value ?? "");
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 把流水行按工具分组，只留成功样本。
 *
 * 成功样本只能从"每次调用都记"的流水里来 —— pending.jsonl 只记失败的，
 * 拿它当"有没有成功过"的证据会永远得到"没有"。
 *
 * 现在有两个来源，两个都要收：
 * - `gates.jsonl`：闸门每次判定都写（allow/level/suppressed），1139 条带 outcome
 * - `hypotheses.jsonl`：economics 的判定账本，带 outcome（实测 ok 1097 / error 348）
 *
 * 只读一个会低估证据密度：2026-11-29 实测只读 gates 时 11 条里只能关 5 条，
 * 另 6 条明明"之后跑了几十次都没事"却被判成"要人看" —— 不是工具坏了，
 * 是那几次调用没进 gates。证据源少一个，结论就硬一个档位，这是硬造误报。
 */
function indexSuccesses(gates, records) {
  const byTool = new Map();
  const take = (row) => {
    if (!row || row.outcome !== "ok") return;
    const ts = tsOf(row.ts);
    if (ts === null) return;
    const tool = canonicalToolName(row.tool ?? "");
    if (!tool) return;
    if (!byTool.has(tool)) byTool.set(tool, []);
    byTool.get(tool).push(ts);
  };
  for (const row of gates) take(row);
  for (const row of records) take(row);
  for (const list of byTool.values()) list.sort((a, b) => a - b);
  return byTool;
}

/** 取该工具在 after 之后（含）的成功样本，二分定位起点，避免全表扫。 */
function successesAfter(sorted, after) {
  if (!sorted || sorted.length === 0) return [];
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < after) lo = mid + 1;
    else hi = mid;
  }
  return sorted.slice(lo);
}

/**
 * 给每条 open 假设判一个去处。
 *
 * @param {object} input
 * @param {Array} input.pending  pending.jsonl 的行
 * @param {Array} [input.gates]   gates.jsonl 的行（成功样本来源之一）
 * @param {Array} [input.records] hypotheses.jsonl 的行（成功样本来源之二）
 * @param {number} [input.now]   当前时间（毫秒），测试注入
 * @param {number} [input.windowMs] 多久没再出现算「过期」，默认 12 小时
 * @returns {{autoResolvable: Array, stale: Array, escalate: Array, summary: object}}
 */
export function triagePending({
  pending = [],
  gates = [],
  records = [],
  now = Date.now(),
  windowMs = DEFAULT_QUIET_MS,
} = {}) {
  const successes = indexSuccesses(
    Array.isArray(gates) ? gates : [],
    Array.isArray(records) ? records : [],
  );
  const autoResolvable = [];
  const stale = [];
  const escalate = [];

  for (const row of Array.isArray(pending) ? pending : []) {
    if (!row || row.status !== "open") continue;
    const id = String(row.id ?? "");
    const tool = canonicalToolName(row.tool ?? "");
    const created = tsOf(row.createdAt);
    if (!id || !tool || created === null) continue;

    // 只认「假设创建之后」的成功样本。用创建之前的成功去关它，
    // 等于说"这工具以前好过所以这次不可能坏" —— 恰好是我们要防的那类推理。
    const later = successesAfter(successes.get(tool), created);
    if (later.length > 0) {
      const latest = later[later.length - 1];
      const hoursAgo = Math.max(0, Math.round((now - latest) / (60 * 60 * 1000) * 10) / 10);
      autoResolvable.push({
        id,
        tool,
        verdict: TRIAGE_REFUTED,
        successes: later.length,
        lastSuccess: new Date(latest).toISOString(),
        evidence: `${tool} 在这条假设创建（${row.createdAt}）之后成功调用 ${later.length} 次，最近一次 ${new Date(latest).toISOString()}（${hoursAgo} 小时前）——工具显然可用，本次失败是瞬时噪声。判 refuted 不是"假设错了"，是"这次失败已解释掉，别再拿它当阻碍"。`,
      });
      continue;
    }

    // 没有成功样本：要么工具确实坏了（有后续失败），要么这条早已没人碰（过期）。
    const ageMs = Math.max(0, now - created);
    const ageHours = Math.round(ageMs / (60 * 60 * 1000) * 10) / 10;
    const lastSeen = tsOf(row.lastSeen) ?? created;
    const quietMs = Math.max(0, now - lastSeen);

    if (quietMs >= windowMs) {
      stale.push({
        id,
        tool,
        ageHours,
        quietHours: Math.round(quietMs / (60 * 60 * 1000) * 10) / 10,
        evidence: `创建于 ${row.createdAt}（存活 ${ageHours} 小时），最近一次复现是 ${row.lastSeen ?? row.createdAt}，此后静默 ${Math.round(quietMs / (60 * 60 * 1000) * 10) / 10} 小时 —— 不复现的失败不该占着未决队列。**注意静默 ≠ 挂得久**：静默是"多久没再出现"，存活是"从创建到现在"，selfaudit 的「假设挂得太久」用的是后者（默认 ${DEFAULT_STALE_DAYS} 天），两个数不该被当成同一个。判 stale 是显式放弃裁决，代价写明：真要是隐藏问题，等它再出现时会以新假设进来。`,
      });
      continue;
    }

    // 还活着且没成功过：这是唯一需要人看的一类，交给人，不自动关。
    escalate.push({
      id,
      tool,
      ageHours,
      occurrences: row.occurrences ?? 1,
      evidence: `${tool} 在这条假设创建之后一次都没成功过（${ageHours} 小时内），且最近仍在复现（最后 ${row.lastSeen ?? row.createdAt}）——可能是真的坏了，需要人看现场。机器只敢说"不是坏了"，不敢说"就是坏了"。如果这次失败是刚发生的，先别急着人工查：稍后重跑一次 triage，它的成功样本可能还没产生（2026-11-30 实测：H-261 第一次被判"要人看"，10 分钟后就有 18 次成功证据）。`,
    });
  }

  return {
    autoResolvable,
    stale,
    escalate,
    summary: {
      open: autoResolvable.length + stale.length + escalate.length,
      refutable: autoResolvable.length,
      stale: stale.length,
      escalate: escalate.length,
    },
  };
}

/** 人读摘要（CLI 与面板共用一份措辞，A-DSH98 一个系统对同一问题只一个答案）。 */
/**
 * 复核「被放弃（abandoned）」的假设：当初放弃的那一刻之后，同一个工具又成功过几次？
 *
 * 为什么需要这一条：abandoned 的语义是"这条路我走不通，先放下"，它**不是结论**。
 * 但时间一长，它会被当成结论用 —— "那个工具不行"、"这种操作做不到"，
 * 于是第二次、第三次都绕开它。AGENTS.md 第二十/二十一条讲的就是这个事故：
 * 把"没找到方法"表述成"不可能"，然后从此不再尝试。
 *
 * 判据只用客观事实：放弃时刻之后该工具的成功样本数 ≥ minSuccesses（默认 3）。
 * 达到就算可疑 —— 不是判当初一定错，而是要求"你现在得回去看一眼"。
 *
 * @param {object} input
 * @param {Array} input.pending
 * @param {Array} [input.gates]
 * @param {Array} [input.records]
 * @param {number} [input.now]
 * @param {number} [input.minSuccesses] 多少次成功才算"其实能用"，默认 3
 */
export function abandonedReview({
  pending = [],
  gates = [],
  records = [],
  now = Date.now(),
  minSuccesses = 3,
} = {}) {
  const successes = indexSuccesses(
    Array.isArray(gates) ? gates : [],
    Array.isArray(records) ? records : [],
  );
  const rows = [];
  for (const row of Array.isArray(pending) ? pending : []) {
    if (!row || row.status !== "abandoned") continue;
    const id = String(row.id ?? "");
    const tool = canonicalToolName(row.tool ?? "");
    const at = tsOf(row?.resolution?.at ?? row.updatedAt);
    if (!id || !tool || at === null) continue;
    // 只认放弃之后的成功：放弃之前的成功说明不了"后来又能用了"。
    const later = successesAfter(successes.get(tool), at);
    rows.push({
      id,
      tool,
      head: String(row.head ?? "").slice(0, 120),
      abandonedAt: new Date(at).toISOString(),
      successes: later.length,
      lastSuccess: later.length ? new Date(later[later.length - 1]).toISOString() : null,
      verdict: later.length >= minSuccesses ? REVIEW_SUSPICIOUS : REVIEW_CLEAN,
    });
  }
  rows.sort((a, b) => b.successes - a.successes);
  const suspicious = rows.filter((row) => row.verdict === REVIEW_SUSPICIOUS);
  return {
    rows,
    suspicious,
    // basis 把判据的粒度写进结果里：tool-only 意味着"同工具成功"不等于"同一类操作成功"。
    // 少了这一句，下游（面板、audit、人）会把它当成"当初那条路确实通了"的硬结论。
    summary: {
      abandoned: rows.length,
      suspicious: suspicious.length,
      minSuccesses,
      basis: "tool-only",
      now: new Date(now).toISOString(),
    },
  };
}

/** 人看的排版：先说结论，再列最可疑的几条，最后说怎么处理。 */
export function renderReview(result) {
  const { rows = [], suspicious = [], summary = {} } = result ?? {};
  const lines = [
    // summary.now 是 ISO UTC，直接拼进人看的句子会把下午 15:49 显示成 07:49（第 23 轮漏了这一处）。
    `放弃复核 ${summary.now ? fmtLocalTime(summary.now) : "—"}（本地时间） —— ${summary.abandoned ?? 0} 条 abandoned，${summary.suspicious ?? 0} 条「后来其实能用」`,
  ];
  if (!suspicious.length) {
    lines.push("· 没有被推翻的放弃：留下的每一条，后来该工具都没再成功过（或不到 " + (summary.minSuccesses ?? 3) + " 次）");
    return lines.join("\n");
  }
  lines.push(`! 下面 ${suspicious.length} 条当初说"走不通"，之后同一工具又成功了 —— 回去看一眼，别再绕开它：`);
  lines.push('  （判据只到"同一个工具"：后来成功的是不是同一类操作，得对着「当初的记录」自己判断。');
  lines.push("   用 bash 删符号链接失败、后来 ls 成功一百次，不算那条路通了。）");
  for (const row of suspicious.slice(0, 12)) {
    lines.push(`  ${row.id}  ${row.tool}  放弃于 ${fmtLocalTime(row.abandonedAt)}  之后成功 ${row.successes} 次（最近 ${fmtLocalTime(row.lastSuccess)}）`);
    if (row.head) lines.push(`    当初的记录：${row.head}`);
  }
  if (suspicious.length > 12) lines.push(`  …… 另有 ${suspicious.length - 12} 条，跑 --json 看全量`);
  lines.push("需要改判的用 node bin/autonomy.mjs resolve <id> refuted --evidence \"...\" —— 别让它继续当结论用。");
  return lines.join("\n");
}

export function renderTriage(result) {
  const s = result?.summary ?? { open: 0, refutable: 0, stale: 0, escalate: 0 };
  const lines = [];
  if (s.open === 0) return "没有未决假设需要分诊。";
  lines.push(`未决 ${s.open} 条：可自动关闭 ${s.refutable} 条 / 过期 ${s.stale} 条 / 要人看 ${s.escalate} 条`);
  for (const item of result.autoResolvable ?? []) {
    lines.push(`  [可关] ${item.id} ${item.tool} — ${item.successes} 次成功证据`);
  }
  for (const item of result.stale ?? []) {
    lines.push(`  [过期] ${item.id} ${item.tool} — ${item.quietHours} 小时未复现`);
  }
  for (const item of result.escalate ?? []) {
    lines.push(`  [要人看] ${item.id} ${item.tool} — ${item.occurrences} 次复现且无成功样本（刚发生的话，稍后重跑一次可能就自动关了）`);
  }
  return lines.join("\n");
}
