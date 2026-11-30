// 运行跨度：把「真宿主长跑未验证」这句话变成一组能看的事实。
//
// design.md 缺口⑦ 一直挂着「长跑（几小时、跨多个会话）没有证据」。这句话之所以
// 一直挂着，是因为它听起来需要一个实验，而实际上它缺的是**读数**：
//   - .state 里最早的事件到最新的事件跨了多久（进程真的活过那么久吗）
//   - 一共记了多少条事件（不是空转）
//   - registration.json 是什么时候写的、写的是几个工具、有没有漏（真机现在跑的是哪份 bundle）
//
// 三条都是纯读、都能现算。判据也必须从这三条里来，不能凭"我觉得装了挺久"。
import fs from "node:fs";

import { readJson, readJsonl } from "./store.js";
import { LAYOUT, at } from "./store.js";
import { fmtLocalTime } from "./time.js";

const DAY = 86400000;

/**
 * 期望注册的工具名单。写在这里而不是从 tools.js 导入（tools.js 已经导入 report.js，
 * 反向再导入会成环）。为防两处漂移，tools-robust.test.mjs 里有一条断言：
 * 真实注册的工具名必须与这份名单逐一相等 —— 名单改了测试就红，不会静默不同步。
 */
export const EXPECTED_TOOLS = Object.freeze([
  "autonomy_state",
  "autonomy_anchor",
  "autonomy_recall",
  "autonomy_resolve",
  "autonomy_kb",
  "autonomy_goal",
  "autonomy_context",
  "autonomy_scan",
  "autonomy_triage",
  "autonomy_audit",
  "autonomy_report",
]);

/**
 * 会话数怎么来的：events.jsonl 没有 sessionId（只有 type/id/tool/signals），
 * 2026-11-30 起**闸门记录**开始写 sessionId，所以只能从那里数，并且必须说出样本量 ——
 * 3 条记录里抽出 2 个会话，不等于"这个插件跨了 2 个会话在跑"。
 * 一条带标识的都没有时，宁可继续说"统计不出来"，也不拿 turn 数冒充跨会话。
 */
export function runtimeSpan(stateRoot, { now = new Date(), tools = [] } = {}) {
  // now 允许是 Date / 毫秒数 / ISO 串 —— 调用方（buildReport）传的是它自己的 now，
  // 之前直接当 Date 用，report 一调就 TypeError: now.getTime is not a function。
  const nowMs = now instanceof Date ? now.getTime() : Number.isFinite(Number(now)) && String(now).length > 8 ? Number(now) : Date.parse(String(now));
  const { rows: events } = readJsonl(at(stateRoot, LAYOUT.events));
  const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
  // 只认真的带标识的行；空串/null 是老记录，算进去会把"未知"数成一个会话。
  const sessionIds = new Set();
  let sessionRows = 0;
  for (const row of gates) {
    const id = row?.sessionId;
    if (typeof id === "string" && id.length > 0) {
      sessionIds.add(id);
      sessionRows += 1;
    }
  }

  const stamps = [];
  for (const row of [...events, ...gates]) {
    const t = Date.parse(row?.ts ?? "");
    if (Number.isFinite(t)) stamps.push(t);
  }
  stamps.sort((a, b) => a - b);
  const first = stamps.length ? stamps[0] : null;
  const last = stamps.length ? stamps[stamps.length - 1] : null;
  const spanMs = first !== null && last !== null ? last - first : 0;

  // 注册快照：真机当前跑的是哪份 bundle，只能靠这个文件回答。
  // readJson 返回的是 { value, error } 而不是裸值 —— 这里曾经直接当对象用，
  // 于是「有 registration.json」被读成「没有」，把一份过期快照说成不存在。
  const registration = readJson(at(stateRoot, LAYOUT.registration), null).value;
  const okList = Array.isArray(registration?.ok) ? registration.ok.map(String) : [];
  const expected = (tools.length ? tools : EXPECTED_TOOLS).map(String);
  const missing = expected.filter((name) => !okList.includes(name));
  const regAt = Date.parse(registration?.at ?? "");
  const regAgeDays = Number.isFinite(regAt) && Number.isFinite(nowMs) ? Math.round((nowMs - regAt) / DAY) : null;

  // verdict 只说三档，且每档都有明确判据：
  //   empty        —— 一条事件都没有（装了但没跑过，谈不上长跑）
  //   short        —— 跨度不足 1 小时（跑过，但不构成"长跑"证据）
  //   unverified   —— 跑得够久但注册快照过期/缺工具（真机现在跑的可能不是这份代码）
  //   ok           —— 跨度够长且注册快照覆盖全部期望工具
  let verdict = "ok";
  if (stamps.length === 0) verdict = "empty";
  else if (spanMs < 3600000) verdict = "short";
  else if (missing.length > 0 || (regAgeDays !== null && regAgeDays > 1)) verdict = "unverified";

  return {
    events: events.length,
    gates: gates.length,
    firstAt: first === null ? null : new Date(first).toISOString(),
    lastAt: last === null ? null : new Date(last).toISOString(),
    spanMs,
    registration: {
      at: registration?.at ?? null,
      total: Number(registration?.total ?? 0),
      okCount: okList.length,
      missing,
      ageDays: regAgeDays,
    },
    expectedTools: expected.length,
    sessions: { known: sessionIds.size, rows: sessionRows, sample: [...sessionIds].slice(0, 5) },
    verdict,
  };
}

export function fmtSpan(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "0 分钟";
  const minutes = Math.round(value / 60000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = value / 3600000;
  if (hours < 48) return `${Math.round(hours * 10) / 10} 小时`;
  return `${Math.floor(hours / 24)} 天 ${Math.round(hours % 24)} 小时`;
}

export function renderSpan(span) {
  const lines = [];
  const label = {
    ok: "跨度与注册快照都对得上",
    short: "跑过，但还够不上「长跑」",
    unverified: "跑得够久，但注册快照对不上 —— 真机当前跑的可能不是这份代码",
    empty: "还没有任何事件：装了没跑过，谈不上长跑",
  }[span.verdict];
  lines.push(`运行跨度：${label}`);
  lines.push(`· 事件 ${span.events} 条、闸门判定 ${span.gates} 条，时间跨度 ${fmtSpan(span.spanMs)}`);
  if (span.firstAt) lines.push(`· 最早 ${fmtLocalTime(span.firstAt, { seconds: true })} → 最新 ${fmtLocalTime(span.lastAt, { seconds: true })}（本地时间，存储仍是 UTC）`);
  const reg = span.registration;
  if (!reg.at) {
    lines.push("· 注册快照：没有 registration.json（真机还没在这一版上启动过）");
  } else {
    lines.push(`· 注册快照：${fmtLocalTime(reg.at, { seconds: true })}（${reg.ageDays} 天前）写了 ${reg.total} 个工具，ok ${reg.okCount} 个`);
    if (reg.missing.length) lines.push(`  —— 期望 ${span.expectedTools} 个，缺 ${reg.missing.length} 个：${reg.missing.join(", ")}`);
    else lines.push(`  —— 期望的 ${span.expectedTools} 个都在`);
  }
  const sess = span.sessions ?? { known: 0, rows: 0 };
  if (sess.known > 0) {
    lines.push(`· 会话：${sess.rows} 条带会话标识的闸门记录里，看到 ${sess.known} 个不同会话（样本之外的历史行没有该字段）`);
  } else {
    lines.push("· 会话：闸门记录里还没有会话标识（该字段 2026-11-30 起才写），所以「跨几个会话」这一项不填 —— 不拿别的数冒充");
  }
  return lines.join("\n");
}

export function hasState(stateRoot) {
  try {
    return fs.existsSync(at(stateRoot, LAYOUT.events)) || fs.existsSync(at(stateRoot, LAYOUT.gates));
  } catch {
    return false;
  }
}
