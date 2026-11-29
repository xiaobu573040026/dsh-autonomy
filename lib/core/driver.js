/**
 * 永不停止驱动器。
 *
 * 先说清能力边界，免得机制变成许愿：
 * 宿主**没有**"turn 结束后自动续跑"的钩子（已查已装插件源码，没有这样的 API）。
 * 所以"永不停止"在这里被落实成三条实际可执行的机制，而不是一句口号：
 *
 *  1. **目标栈落盘**（objectives.jsonl）。目标跨 turn、跨会话存在。
 *     新会话的系统提示段第一句就是"先查有没有 active 目标"——
 *     这是让"上次没做完"变成"这次必须接着做"的唯一可靠手段。
 *  2. **进度节拍硬拦**。每 N 次工具调用，闸门 cancel 一次，
 *     把"当前目标 + 已完成 + 下一步 + 未决假设"塞进拒绝理由。
 *     cancel 的理由会作为工具结果回到模型上下文——这是唯一已验证的
 *     "插件主动向模型注入文本"的通道。汇报是插入，不是替代。
 *  3. **收尾检测**。若一个 active 目标下连续 N 步只有只读调用、没有可验证产出，
 *     标记 stalled 并在下次节拍里点名。这能抓"用忙碌掩盖未验证假设"。
 *
 * 做不到的事写在 docs/design.md 的"失效模式"里，不在这里假装做到。
 */

import { LAYOUT, appendJsonl, at, readJson, readJsonl, rewriteJsonl, writeJson } from "./store.js";
import { shouldReportProgress } from "./judge.js";
import { loadPending } from "./gate.js";

const ACTIVE = new Set(["active", "blocked", "paused"]);

export function loadObjectives(stateRoot, { includeClosed = false } = {}) {
  const { rows } = readJsonl(at(stateRoot, LAYOUT.objectives));
  return includeClosed ? rows : rows.filter((row) => ACTIVE.has(row.status));
}

export function setObjective(stateRoot, input) {
  const title = String(input.title ?? "").trim();
  if (title.length < 4) throw new Error("title 太短（<4 字符）");
  const { rows } = readJsonl(at(stateRoot, LAYOUT.objectives));
  const existing = rows.find((row) => row.status === "active" && row.title === title);
  const now = new Date().toISOString();

  if (existing) {
    existing.nextStep = String(input.nextStep ?? existing.nextStep ?? "");
    existing.updatedAt = now;
    if (input.note) existing.progress = [...(existing.progress ?? []), { ts: now, note: String(input.note) }].slice(-30);
    rewriteJsonl(at(stateRoot, LAYOUT.objectives), rows);
    return existing;
  }

  const maxId = rows.reduce((max, row) => {
    const match = /^O-(\d+)$/.exec(row.id ?? "");
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  const record = {
    id: `O-${String(maxId + 1).padStart(3, "0")}`,
    title,
    status: "active",
    createdAt: now,
    updatedAt: now,
    nextStep: String(input.nextStep ?? ""),
    acceptance: String(input.acceptance ?? ""),
    progress: input.note ? [{ ts: now, note: String(input.note) }] : [],
    blockedReason: null,
    sessions: input.sessionId ? [input.sessionId] : [],
  };
  appendJsonl(at(stateRoot, LAYOUT.objectives), record);
  appendJsonl(at(stateRoot, LAYOUT.events), { ts: now, type: "objective/set", id: record.id, title });
  return record;
}

export function updateObjective(stateRoot, id, patch) {
  const { rows } = readJsonl(at(stateRoot, LAYOUT.objectives));
  const target = rows.find((row) => row.id === id);
  if (!target) throw new Error(`目标不存在：${id}`);
  const now = new Date().toISOString();
  const status = patch.status ? String(patch.status) : target.status;
  if (!["active", "done", "blocked", "paused", "dropped"].includes(status)) throw new Error(`status 非法：${status}`);
  target.status = status;
  target.updatedAt = now;
  if (patch.nextStep !== undefined) target.nextStep = String(patch.nextStep);
  if (status === "blocked") {
    const reason = String(patch.blockedReason ?? "").trim();
    if (reason.length < 12) throw new Error("blocked 必须给 blockedReason（≥12 字符）：阻塞条件要具体到能被别人复核");
    target.blockedReason = reason;
  }
  if (patch.note) target.progress = [...(target.progress ?? []), { ts: now, note: String(patch.note) }].slice(-30);
  rewriteJsonl(at(stateRoot, LAYOUT.objectives), rows);
  appendJsonl(at(stateRoot, LAYOUT.events), { ts: now, type: "objective/update", id, status });
  return target;
}

/* ------------------------------------------------------------------ 步数 */

export function loadSteps(stateRoot) {
  const { value } = readJson(at(stateRoot, LAYOUT.steps), null);
  if (value && typeof value === "object") return value;
  return { count: 0, sinceReport: 0, lastTool: null, lastTs: null, readonlyStreak: 0 };
}

export function saveSteps(stateRoot, steps) {
  writeJson(at(stateRoot, LAYOUT.steps), steps);
  return steps;
}

/**
 * 每次 pre-execute 调一次。返回是否该强制报进度。
 * readonlyStreak 用来抓"只读忙碌"——连续只读且无产出即为停滞信号。
 */
export function tick(stateRoot, execution, options = {}) {
  const steps = loadSteps(stateRoot);
  const readonly = isReadonlyCall(execution);
  steps.count += 1;
  steps.sinceReport += 1;
  steps.lastTool = String(execution?.name ?? "");
  steps.lastTs = new Date().toISOString();
  steps.readonlyStreak = readonly ? steps.readonlyStreak + 1 : 0;

  const active = loadObjectives(stateRoot).filter((row) => row.status === "active");
  // 以前这里写的是 Math.max(5, reportEvery)：配置 3 会被静默抬到 5，用户以为设了就生效。
  // 静默改配置值和"派生指标缓存"是同一类病 —— 面板与行为不一致，而且没有任何地方告诉你。
  // 现在按配置精确执行，下限只防 0/负数（0 表示关闭，由调用方判断）。
  const everyN = Math.max(1, Math.trunc(options.reportEvery ?? 25));
  const due = active.length > 0 && shouldReportProgress(steps.sinceReport, everyN);
  // 同一类病在这里也犯过一次：原来是 Math.max(10, stallAfter)，配置 5 会被静默抬到 10。
  // 「静默改配置值」的判据很简单 —— 面板上写 5、行为是 10，就是撒谎。
  // 下限只防 0/负数（0 表示"每次只读都算停滞"，由调用方自己决定要不要用）。
  const stalled = steps.readonlyStreak >= Math.max(1, Math.trunc(options.stallAfter ?? 20));

  saveSteps(stateRoot, steps);
  return { due, stalled, count: steps.count, sinceReport: steps.sinceReport, active: active.length, readonlyStreak: steps.readonlyStreak };
}

export function resetReportCounter(stateRoot) {
  const steps = loadSteps(stateRoot);
  steps.sinceReport = 0;
  saveSteps(stateRoot, steps);
}

/** 只读当前计数（pre-step 用，不增加任何计数）。 */
export function peek(stateRoot) {
  return loadSteps(stateRoot);
}

/** 进度已注入，清零计数器。 */
export function markReported(stateRoot) {
  return resetReportCounter(stateRoot);
}

const READONLY_TOOLS = new Set(["read", "glob", "grep", "web_search", "web_fetch", "cache_search", "list_agents", "job_list", "acp_status", "skill_catalog", "toolbox"]);

function isReadonlyCall(execution) {
  const name = String(execution?.name ?? "");
  if (READONLY_TOOLS.has(name)) return true;
  // pwsh/bash 的查询类命令也算只读。
  const command = String(execution?.arguments?.command ?? execution?.arguments?.code ?? "");
  if (!command) return false;
  return !/(>|>>|\bSet-Content\b|\bOut-File\b|\bNew-Item\b|\bRemove-Item\b|\bmkdir\b|\brm\b|\bmv\b|\bcp\b|\bgit\s+(commit|push)\b|\bnpm\s+(i|install)\b)/.test(command);
}

/**
 * 进度报告的文本。塞进 cancel 理由里注入给模型。
 * 只写事实，不写鼓励话术——模型需要的是状态，不是打气。
 */
export function progressPrompt(stateRoot) {
  const active = loadObjectives(stateRoot).filter((row) => row.status === "active");
  const pending = loadPending(stateRoot);
  const steps = loadSteps(stateRoot);
  const lines = [
    `【进度节拍】已连续 ${steps.sinceReport} 次工具调用没有汇报。目标未达成，汇报是插入不是替代。`,
    `当前步数：${steps.count}｜active 目标 ${active.length} 个｜未决假设 ${pending.length} 条`,
  ];
  for (const objective of active.slice(0, 3)) {
    lines.push(`- ${objective.id} ${objective.title}｜下一步：${objective.nextStep || "（未写，先写下来）"}`);
    const last = (objective.progress ?? []).slice(-2).map((p) => p.note).join(" / ");
    if (last) lines.push(`  最近进展：${last}`);
  }
  for (const row of pending.slice(0, 3)) {
    lines.push(`- 未决 ${row.id} [${row.tool}/${row.outcome}] ${row.hypothesis?.slice(0, 120) ?? ""}`);
  }
  lines.push("先输出一段不超过 6 行的进度（已完成 / 卡点 / 下一步），然后立刻继续执行下一步。不要停下来等确认。");
  return lines.join("\n");
}

/** 给 systemPrompt 的常驻段。 */
export function renderDriverState(stateRoot) {
  const active = loadObjectives(stateRoot).filter((row) => row.status === "active");
  if (active.length === 0) return "";
  const lines = ["未完成目标（跨会话持久）："];
  for (const objective of active.slice(0, 4)) {
    const done = (objective.progress ?? []).length;
    lines.push(`- ${objective.id} ${objective.title}｜进展 ${done} 条｜下一步 ${objective.nextStep || "未写"}`);
  }
  lines.push("会话开头先 autonomy_state 核对这些目标，不要当作已完成。");
  return lines.join("\n");
}
