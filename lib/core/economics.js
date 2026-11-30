/**
 * 上下文经济学。
 *
 * 先把 KPI 定义对：**不是 token 用量，是结论保真度。**
 * 省 token 而丢约束 = 降智，那是最坏的优化。
 *
 * 可测量定义：
 *   fidelity = 被判定"不可压"的条目中，已被锚点或知识库**覆盖**（可重建）的比例
 *   coverage 判定：该条目的 callId 或 pins 出现在之后写入的锚点里
 *
 * 为什么能测：插件不真正删上下文（那是 billion-context 的活），它做的是
 * 把"哪些不许删"变成一份可被压缩器读到的清单（kb/PINNED.md + systemPrompt 段），
 * 然后检查模型有没有把不可压的东西真的落成锚点。没落 = 保真度漏洞，会被点名。
 *
 * 事故对照：__rb_erase_augmented 的两笔 store 约束被当冗长日志压掉 →
 * 之后重复撞两次只读页崩溃。那两条如果当时被 pin 且落成锚点，就不会重撞。
 */

import { LAYOUT, appendJsonl, at, readJson, readJsonl, rewriteJsonl, writeJson } from "./store.js";
import { OUTCOME, compressible, pinReasons } from "./judge.js";

const pinsFile = (stateRoot) => at(stateRoot, LAYOUT.evidenceLedger);
const kpiFile = (stateRoot) => at(stateRoot, LAYOUT.kpi);

/**
 * 判定一条结果该不该压，并把"不可压"登记下来待覆盖。
 * @returns {{compressible:boolean, reason:string, pins:string[], recorded:boolean}}
 */
export function decideCompression(stateRoot, input) {
  const verdict = compressible({ text: input.text, outcome: input.outcome, reversible: input.reversible !== false, textLike: input.textLike === true });
  if (verdict.compressible) return { ...verdict, recorded: false };

  const pins = [...new Set([...(verdict.pins ?? []), ...(pinReasons(input.text ?? "") ?? [])])];
  const { rows } = readJsonl(pinsFile(stateRoot));
  const callId = String(input.callId ?? "");
  // 同一调用只登记一次，避免重试刷屏。
  if (callId && rows.some((row) => row.callId === callId)) {
    return { ...verdict, pins, recorded: false };
  }
  appendJsonl(pinsFile(stateRoot), {
    ts: new Date().toISOString(),
    callId,
    tool: String(input.tool ?? ""),
    outcome: input.outcome,
    reason: verdict.reason,
    pins,
    head: String(input.text ?? "").replace(/\s+/g, " ").slice(0, 500),
    coveredBy: null,
  });
  return { ...verdict, pins, recorded: true };
}

/**
 * 覆盖标记：写入锚点/知识库后调用，把匹配的 pin 条目标成已覆盖。
 * 匹配规则用 callId 优先，退化为 pins 交集。
 */
export function markCovered(stateRoot, { callId, pins, anchorId }) {
  const { rows } = readJsonl(pinsFile(stateRoot));
  let touched = 0;
  const updated = rows.map((row) => {
    if (row.coveredBy) return row;
    const byCall = callId && row.callId && row.callId === callId;
    const byPins = (pins ?? []).length > 0 && (row.pins ?? []).some((pin) => (pins ?? []).includes(pin));
    if (byCall || byPins) {
      touched += 1;
      return { ...row, coveredBy: anchorId ?? "kb", coveredAt: new Date().toISOString() };
    }
    return row;
  });
  if (touched) rewriteJsonl(pinsFile(stateRoot), updated);
  return touched;
}

/**
 * 计算 KPI。
 *
 * `persist=false` 时**不写盘** —— 读一份指标不该改变被读的东西。
 * 面板每 5 秒轮询一次，`autonomy status` 每次刷新看一次；无条件写盘就是
 * 「打开面板这个动作本身在修改状态目录」，而且是每 5 秒一次（2026-11-29 审查发现）。
 * 落盘交给真正产生变化的那条路径（`captureResult`），读路径只算不写。
 */
export function computeKpi(stateRoot, { persist = true } = {}) {
  const { rows } = readJsonl(pinsFile(stateRoot));
  const total = rows.length;
  const covered = rows.filter((row) => row.coveredBy).length;
  const byTool = {};
  for (const row of rows) {
    byTool[row.tool] ??= { total: 0, covered: 0 };
    byTool[row.tool].total += 1;
    if (row.coveredBy) byTool[row.tool].covered += 1;
  }
  const kpi = {
    computedAt: new Date().toISOString(),
    unpinnableTotal: total,
    covered,
    fidelity: total ? Number((covered / total).toFixed(3)) : 1,
    uncovered: rows.filter((row) => !row.coveredBy).slice(-10).map((row) => ({
      callId: row.callId,
      tool: row.tool,
      reason: row.reason,
      pins: row.pins,
      head: (row.head ?? "").slice(0, 160),
    })),
    byTool,
  };
  if (persist) writeJson(kpiFile(stateRoot), kpi);
  return kpi;
}

/**
 * 读 KPI。**永远重算，不复用 kpi.json 里的旧值；但不写盘。**
 *
 * 踩过的坑：初版 `readJson(kpiFile) ?? computeKpi()` 让 kpi.json 变成永久缓存 ——
 * 写锚点后 covered 明明变了，面板仍显示 fidelity=0。一个会撒谎的 KPI
 * 比没有 KPI 更糟：它会让"压缩是安全的"这个判断建立在过期数据上。
 *
 * 第二个坑（2026-11-29）：修成"永远重算"之后，每次读都会写一次 kpi.json，
 * 于是"读"变成了"写"—— 面板轮询在改状态目录。现在重算但不落盘。
 */
export function loadKpi(stateRoot) {
  return computeKpi(stateRoot, { persist: false });
}

/**
 * 压缩政策文本 —— 给 systemPrompt 和压缩器看。
 * 判据写死成一句话，避免每次都要重新论证：
 *   "删了之后还能不能重建这条推理"
 */
export const COMPRESSION_POLICY = [
  "上下文经济学（KPI 是结论保真度，不是 token 数）：",
  "1. 可压：命令与输出都在上下文里、重跑即得、确定性的结果。",
  "2. 不可压（必须保留原文或落成锚点）：失败原因与原始错误、数值/偏移/地址/时序、",
  "   约束与不变量（must/禁止/不得）、errno 与 exit code、以及任何「不可重跑」的观测。",
  "3. 判据只有一句：删掉之后，还能不能重建这条推理？不能 → 不许删，先写锚点。",
  "4. 压缩前后都必须能回答「上次为什么失败」——答不上来就是压错了。",
].join("\n");

/** 面板用的紧凑统计。 */
export function renderKpi(stateRoot) {
  const kpi = loadKpi(stateRoot);
  const lines = [
    `结论保真度：${(kpi.fidelity * 100).toFixed(1)}%（不可压条目 ${kpi.unpinnableTotal} 条，已覆盖 ${kpi.covered} 条）`,
  ];
  if (kpi.uncovered.length) {
    lines.push("未覆盖（这些推理一旦被压缩就再也重建不了）：");
    for (const row of kpi.uncovered.slice(0, 5)) {
      lines.push(`- [${row.tool}] ${row.reason}｜pin:${(row.pins ?? []).join(",").slice(0, 80)}｜${row.head}`);
    }
  }
  return lines.join("\n");
}

export { OUTCOME };
