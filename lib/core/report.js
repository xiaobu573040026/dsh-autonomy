/**
 * 交接报告：把"现在这套机制处于什么状态"打成一份人能读的 Markdown。
 *
 * 为什么需要它，而不只是面板和 CLI 单命令：
 * 面板给的是**实时快照**（看一眼），CLI 给的是**单点查询**（问一句）。
 * 而当你要把状态交给别人（另一个会话、另一个人、或三天后的自己），
 * 需要的是一份**能带走、能贴进 issue、能对着它复述**的东西。
 * 现有模块各自都只回答一个问题，没人回答"整体现在怎么样，凭什么这么说"。
 *
 * 纪律与面板一致：纯读、不落盘、不知道的写「—」不写 0。
 * 数字全部现算，不接受调用方传进来的缓存 —— 报告要是"上次的数字"，它就变成了谎。
 */
import { LAYOUT, at, readJsonl } from "./store.js";
import { loadAnchors } from "./anchors.js";
import { runtimeSpan } from "./uptime.js";
import { loadCatalog } from "./catalog.js";
import { loadObjectives } from "./driver.js";
import { loadKpi } from "./economics.js";
import { loadPending } from "./gate.js";
import { renderAudit, selfAudit } from "./selfaudit.js";
import { renderTriage, triagePending } from "./triage.js";
import { fmtLocalTime } from "./time.js";

const DAY = 86400000;

/** 毫秒跨度写成人话（与 CLI 的 fmtSpan 同口径，避免两处输出不一致）。 */
export function fmtSpan(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 3600000) return `${Math.max(1, Math.round(ms / 60000))} 分钟`;
  if (ms < 48 * 3600000) return `${Math.round(ms / 3600000)} 小时`;
  const days = Math.floor(ms / DAY);
  const hours = Math.round((ms % DAY) / 3600000);
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

function countBy(rows, pick) {
  const out = new Map();
  for (const row of rows) {
    const key = String(pick(row) ?? "—");
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return [...out.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * 现算一份报告。
 * @param {string} stateRoot 状态目录
 * @param {{ now?: number }} [options]
 */
export function buildReport(stateRoot, { now = Date.now() } = {}) {
  // 旧版 buildState 会写 PINNED.md；第 42 轮后它已改为 persist:false。
  // 报告仍只用自己需要的纯读函数：不重复聚合一整份面板快照，也不依赖面板缓存。
  const all = loadPending(stateRoot, { includeClosed: true });
  const records = readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows;
  const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
  const audit = selfAudit(stateRoot, { now });
  const pendingOpen = loadPending(stateRoot);
  const triage = triagePending({ pending: pendingOpen, gates, records, now });

  // buildState 只暴露 anchorCount（快照要小），报告要按域/类型/置信度拆开，所以自己读一次。
  const anchors = loadAnchors(stateRoot);
  const live = anchors.filter((row) => !row.validUntil);
  const superseded = anchors.length - live.length;
  const open = pendingOpen;
  const oldest = open.reduce(
    (acc, row) => {
      const since = Date.parse(row.validFrom ?? row.createdAt ?? "");
      if (!Number.isFinite(since)) return acc;
      const span = now - since;
      return span > acc.span ? { id: row.id, span } : acc;
    },
    { id: null, span: 0 },
  );

  return {
    at: new Date(now).toISOString(),
    stateRoot,
    verdict: audit.verdict,
    audit,
    triage,
    pending: {
      open: open.length,
      closed: all.length - open.length,
      oldest,
      rows: open.slice(0, 5).map((row) => ({
        id: row.id,
        tool: row.tool,
        outcome: row.outcome,
        signals: row.signals ?? [],
        span: fmtSpan(now - Date.parse(row.validFrom ?? row.createdAt ?? "")),
      })),
    },
    objectives: loadObjectives(stateRoot, { includeClosed: true }).map((row) => ({
      id: row.id,
      status: row.status,
      title: row.title,
      nextStep: row.nextStep ?? "",
    })),
    anchors: {
      total: anchors.length,
      live: live.length,
      superseded,
      byDomain: countBy(live, (row) => row.domain),
      byKind: countBy(live, (row) => row.kind),
      byConfidence: countBy(live, (row) => row.confidence),
    },
    tools: (() => {
      try {
        return loadCatalog(stateRoot);
      } catch {
        return null;
      }
    })(),
    kpi: loadKpi(stateRoot),
    ledger: { rows: records.length, gates: gates.length },
    span: runtimeSpan(stateRoot, { now }),
  };
}

const table = (rows, head) => {
  if (rows.length === 0) return "_（无）_\n";
  const lines = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`];
  for (const row of rows) lines.push(`| ${row.join(" | ")} |`);
  return `${lines.join("\n")}\n`;
};

/** 把报告渲染成 Markdown。 */
export function renderReport(report) {
  const out = [];
  out.push(`# 自我治理交接报告\n`);
  out.push(`- 生成时间：${report.at}\n`);
  out.push(`- 状态目录：\`${report.stateRoot}\`\n`);
  out.push(`- 自检结论：**${report.verdict}**\n`);

  // 标题里不写数量（A-118 的教训）：写死「十项」的那天起就注定过期，
  // 2026-11-30 加第 11 项时果然是它先撞上来。数量交给正文与自检结论去说。
  out.push(`## 1. 自检\n`);
  out.push(renderAudit(report.audit));

  out.push(`\n## 2. 假设分诊\n`);
  out.push(renderTriage(report.triage));

  out.push(`\n## 3. 未决假设\n`);
  out.push(
    `未决 **${report.pending.open}** 条，已关闭 ${report.pending.closed} 条` +
      (report.pending.oldest.id
        ? `；最久一条 ${report.pending.oldest.id} 已挂 ${fmtSpan(report.pending.oldest.span)}。\n`
        : "。\n"),
  );
  out.push(
    table(
      report.pending.rows.map((row) => [
        row.id,
        row.tool,
        row.outcome,
        row.signals.join(",") || "—",
        row.span,
      ]),
      ["编号", "工具", "结果", "信号", "已挂"],
    ),
  );

  out.push(`\n## 4. 目标栈\n`);
  out.push(
    table(
      report.objectives.map((row) => [row.id, row.status, row.title, row.nextStep || "—"]),
      ["编号", "状态", "目标", "下一步"],
    ),
  );

  out.push(`\n## 5. 锚点网络\n`);
  out.push(
    `共 **${report.anchors.total}** 条：有效 ${report.anchors.live} 条、已撤销 ${report.anchors.superseded} 条` +
      `（撤销不删行，时间语义见 design.md §7）。\n`,
  );
  out.push(
    table(
      report.anchors.byDomain.map(([k, n]) => [k, String(n)]),
      ["域", "有效锚点"],
    ),
  );
  out.push(
    table(
      report.anchors.byKind.map(([k, n]) => [k, String(n)]),
      ["类型", "数量"],
    ),
  );
  out.push(
    table(
      report.anchors.byConfidence.map(([k, n]) => [k, String(n)]),
      ["置信度", "数量"],
    ),
  );

  out.push(`\n## 6. 数据体量\n`);
  out.push(
    table(
      [
        ["判定账本 evidence-ledger.jsonl", String(report.ledger.rows)],
        ["闸门审计 gates.jsonl", String(report.ledger.gates)],
      ],
      ["文件", "行数"],
    ),
  );

  out.push(`\n## 7. 运行跨度\n`);
  const span = report.span;
  out.push(`- 结论：**${span.verdict}**（${fmtSpan(span.spanMs)}，事件 ${span.events} 条 / 闸门 ${span.gates} 条）\n`);
  if (span.firstAt) out.push(`- 区间：${fmtLocalTime(span.firstAt, { seconds: true })} → ${fmtLocalTime(span.lastAt, { seconds: true })}（本地时间，存储仍是 UTC）\n`);
  const reg = span.registration;
  if (!reg.at) {
    out.push(`- 注册快照：**没有**（这一版还没在真机上启动过）\n`);
  } else {
    out.push(`- 注册快照：${fmtLocalTime(reg.at, { seconds: true })} 写了 ${reg.total} 个工具`);
    out.push(reg.missing.length ? `，缺 ${reg.missing.length} 个（${reg.missing.join(", ")}）→ 真机跑的很可能是旧 bundle\n` : `，期望的 ${span.expectedTools} 个都在\n`);
  }
  out.push(`- 局限：事件里没有 sessionId，「跨几个会话」统计不出来 —— 这项不填。\n`);

  out.push(`\n---\n`);
  out.push(
    `本报告由 \`autonomy_report\` 现算生成，**纯读**：不改状态目录任何文件。` +
      `数字不接受外部传入，避免"上次的数字"被当成现状。\n`,
  );
  return out.join("");
}
