#!/usr/bin/env node
/**
 * tools-robust.test.mjs —— 11 个工具在「参数是垃圾」时的行为。
 *
 * 为什么要有这个文件：这 11 个工具是模型唯一的接口。模型给错参数是常态
 * （`links` 传成字符串、`limit` 传成字符串数字、`action` 传成不存在的值、
 * 直接把 `args` 传成 null），而工具里任何未捕获的异常都会变成一个
 * 「工具调用失败」的黑盒 —— 宿主只告诉模型"失败了"，不告诉它"错在哪"。
 *
 * 判据：任何输入都必须得到**一段能读的文本**（说明错在哪、该怎么改），
 * 不许抛异常（除了明确设计的 AnchorRejected 被内部捕获）。
 * 这不是宽容，是可诊断性：错误信息是接口的一部分（A-DSH41）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { apply, loadConfig } from "../lib/index.js";
import { makeCtx, tempState, findTool, exec } from "./scenarios/harness.mjs";
import { EXPECTED_TOOLS } from "../lib/core/uptime.js";

/**
 * 工具的第二个参数（execute(args, exec)）只用到 agent / signal / callId。
 * 注意：harness 的 `exec` 是 `exec(ctx, name, args)` —— 它是「执行某个工具」，
 * 不是「造执行上下文」。把它当上下文用会得到 undefined 的 ctx 并抛在异步里。
 */
const deps = () => ({ agent: { id: "test-agent", session: { id: "test-agent" } }, signal: { throwIfAborted() {} }, callId: "direct" });

const NAMES = [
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
];

/** 垃圾参数表：每一种都必须在 11 个工具上得到可读文本而不是异常。 */
const GARBAGE = [
  { label: "args 是 null", args: null },
  { label: "args 是 undefined", args: undefined },
  { label: "args 是空对象", args: {} },
  { label: "args 是字符串", args: "please" },
  { label: "args 是数组", args: [1, 2, 3] },
  { label: "action 非法枚举", args: { action: "摧毁宇宙" } },
  { label: "全部字段类型错位", args: { action: 42, query: [], links: "A-001", triggers: 7, limit: "5", hops: "1", id: {}, verdict: 0, evidence: [], title: [], fact: {}, samples: "x", budget: "3000", section: [], tool: 1, command: [], outcome: 2 } },
  { label: "超长字符串", args: { action: "write", title: "x".repeat(200000), fact: "y".repeat(200000), triggers: ["z"], links: ["A-001"], falsify: "w".repeat(200000) } },
  { label: "深层嵌套", args: { action: "write", title: { a: { b: { c: { d: 1 } } } }, fact: [1, [2, [3, [4]]]], triggers: [[["x"]]], links: [{ id: "A-001" }] } },
];

function boot() {
  const state = tempState("tools-robust");
  const ctx = makeCtx();
  apply(ctx, loadConfig({ stateDir: state }));
  return { state, ctx };
}

test("注册的工具名与 uptime 的期望名单逐一相等（两处漂移必须红）", () => {
  // 期望名单在 lib/core/uptime.js（不能从 tools.js 导入，会成环），
  // 所以用一条断言把两处钉在一起：加工具忘了改名单，这里先红。
  const { ctx } = boot();
  const names = ctx._tools.map((t) => t.name);
  assert.deepEqual([...names].sort(), [...EXPECTED_TOOLS].sort());
});

test("11 个工具都注册了（先确认前提，否则下面全是空过）", () => {
  const { ctx } = boot();
  assert.equal(ctx._tools.length, 11, `注册数应为 11，实际 ${ctx._tools.length}`);
  for (const name of NAMES) {
    const tool = findTool(ctx, name);
    assert.ok(tool, `工具 ${name} 必须注册上`);
    assert.equal(typeof tool.execute, "function", `${name}.execute 必须是函数`);
    assert.equal(typeof tool.output?.render, "function", `${name}.output.render 必须是函数（宿主校验要求）`);
  }
});

test("任何垃圾参数都只得到文本，不抛异常", async () => {
  const { ctx } = boot();
  const problems = [];
  for (const name of NAMES) {
    const tool = findTool(ctx, name);
    for (const item of GARBAGE) {
      let value;
      try {
        value = await tool.execute(item.args, deps());
      } catch (error) {
        problems.push(`${name} + ${item.label} → 抛了 ${error?.constructor?.name}: ${error?.message}`);
        continue;
      }
      if (typeof value !== "string") {
        problems.push(`${name} + ${item.label} → 返回 ${typeof value} 而不是 string`);
        continue;
      }
      if (value.trim().length === 0) {
        problems.push(`${name} + ${item.label} → 返回空字符串（模型看不到任何线索）`);
      }
    }
  }
  assert.deepEqual(problems, [], `以下组合没有给出可读文本：\n${problems.join("\n")}`);
});

test("非法 action 的文案要点出合法取值（否则模型只能瞎试）", async () => {
  const { ctx } = boot();
  for (const [name, expected] of [
    ["autonomy_anchor", "write"],
    ["autonomy_kb", "digest"],
    ["autonomy_goal", "update"],
    ["autonomy_context", "policy"],
    ["autonomy_scan", "diff"],
  ]) {
    const out = await findTool(ctx, name).execute({ action: "摧毁宇宙" }, deps());
    assert.match(out, /未知|不支持|不认识|合法/i, `${name} 应说明 action 不认识，实际：${out.slice(0, 120)}`);
    assert.ok(out.includes(expected), `${name} 的报错应列出合法取值（至少含 ${expected}），实际：${out.slice(0, 200)}`);
  }
});

test("links 传成字符串时不静默当成数组（否则会写出无效锚点）", async () => {
  const { ctx, state } = boot();
  const out = await findTool(ctx, "autonomy_anchor").execute(
    { action: "write", title: "链条传错", fact: "这是一条测试事实", triggers: ["t"], falsify: "不会发生", links: "A-001" },
    deps(),
  );
  assert.match(out, /links|锚点|关联/i, `应提到 links 有问题，实际：${out.slice(0, 200)}`);
  // 关键：不许因为类型错就悄悄写进去一条无关联锚点
  const dir = path.join(state, "anchors");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.equal(files.length, 0, `不应写入任何锚点文件，实际写了：${files.join(", ")}`);
});

test("label/查询类参数的边界值不崩", async () => {
  const { ctx } = boot();
  const cases = [
    ["autonomy_recall", { query: "x".repeat(50000) }],
    ["autonomy_recall", { query: "锚点", limit: 9999, hops: 9999 }],
    ["autonomy_recall", { query: "锚点", limit: -5, hops: -1 }],
    ["autonomy_context", { action: "judge", text: "", outcome: "not-a-real-outcome" }],
    ["autonomy_context", { action: "kpi" }],
    ["autonomy_scan", { action: "status", tool: 12345 }],
    ["autonomy_kb", { action: "digest", budget: 0 }],
    ["autonomy_kb", { action: "digest", budget: -100 }],
    ["autonomy_kb", { action: "read", domain: "", section: "mechanism" }],
    ["autonomy_state", { view: "very-long-" + "x".repeat(1000) }],
  ];
  for (const [name, args] of cases) {
    const out = await findTool(ctx, name).execute(args, deps());
    assert.equal(typeof out, "string", `${name} ${JSON.stringify(args).slice(0, 60)} 应返回文本`);
    assert.ok(out.length > 0, `${name} 不该返回空`);
    assert.ok(!/undefined|NaN|\[object Object\]/.test(out.replace(/<[^>]*>/g, "")), `${name} 的输出里不该出现 undefined/NaN/[object Object]：${out.slice(0, 200)}`);
  }
});

test("autonomy_state 在状态目录完全空的时候仍然可用（新装插件第一屏）", async () => {
  const { ctx } = boot();
  const out = await exec(ctx, "autonomy_state", { view: "full" });
  assert.match(out, /目标|假设|锚点/i);
  assert.ok(!/ENOENT/.test(out), `不该把缺文件暴露成 ENOENT：${out.slice(0, 300)}`);
});

test("autonomy_goal 的 blocked 必须给原因，且原因太短要说清要求", async () => {
  const { ctx } = boot();
  const first = await exec(ctx, "autonomy_goal", { action: "set", title: "测试目标 A" });
  const id = (first.match(/O-\d+/) ?? [])[0];
  assert.ok(id, `应返回目标 id，实际：${first}`);
  const noReason = await exec(ctx, "autonomy_goal", { action: "update", id, status: "blocked" });
  assert.match(noReason, /blockedReason|原因/i);
  const short = await exec(ctx, "autonomy_goal", { action: "update", id, status: "blocked", blockedReason: "卡了" });
  assert.match(short, /12|太短|不够/);
});
