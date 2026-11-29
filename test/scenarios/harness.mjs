/**
 * 测试用假宿主。
 *
 * 它不是一个"模拟 DSH"，而是把**已验证的钩子契约**最小复现：
 *  - tools/pre-execute 是 waterfall：(execution, next) => decision
 *  - tools/result 是事件：(execution, result) => void
 *  - agent/pre-step 是 waterfall：(payload, next) => decision，且 decision 必须有 kind
 *  - systemPrompt.section / ctx.inject 是同步注册
 *
 * 契约来源写在 lib/index.js 顶部注释里。假宿主与真宿主不一致的地方，
 * 会被 test/scenarios 里的"契约断言"抓出来（例如 next 未被调用、
 * 或 decision 没有 kind 导致宿主 preStep 崩掉）。
 *
 * 同样重要的一条：**替身的形状要照真宿主造，不能照"能跑通"造**。
 * F10（工具定义缺 output）与 F12（webServer 用 router.get）都是因为替身太宽容
 * 而漏过去的。会话 id 也一样：真宿主把它放在 agent.session.id。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 测试临时状态目录放在**包内** `./.test-tmp/`，不放系统临时目录。
 *
 * AGENTS.md 第二十四条：一切由我创建的目录/文件必须位于项目根之内，
 * 禁止落 %TEMP% / 桌面根 / 用户主目录。测试临时目录也算产物 ——
 * 它会在磁盘上留一堆 anchors/*.jsonl，跑到项目外就是污染。
 */
const PACKAGE_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

export function makeCtx() {
  const handlers = new Map();
  const tools = [];
  const sections = [];
  const logs = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
      guard() {
        return () => {};
      },
      checkGuards() {
        return undefined;
      },
      restrict() {},
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition);
        return () => {};
      },
      getSectionOrder(name) {
        return name === "DEPLOYMENT_PERSONA_PREFIX" ? 10 : 100;
      },
    },
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler));
      };
    },
    inject(names, callback) {
      const available = names.every((name) => ctx[name] !== undefined);
      if (available) callback(ctx);
      return () => {};
    },
    get(name) {
      return ctx[name];
    },
    logger: {
      info: (message) => logs.push(["info", String(message)]),
      warn: (message) => logs.push(["warn", String(message)]),
      error: (message) => logs.push(["error", String(message)]),
    },
    // Cordis 的 ctx.effect(fn, label)：fn 立即执行，返回的清理函数在插件卸载时调用。
    // 宿主**有**这个方法（dsh-zh-thinking 的 HTTP 路由就挂在 ctx.effect 里），
    // 但替身一直没有 —— 于是 apply 里 HTTP 段第一句就抛 TypeError，被外层 try/catch
    // 吞掉，路由从来没有注册过。s4 报的「routes=」空就是这么来的：不是代码错，
    // 是替身少一个方法，那整段代码在测试里一次都没跑过（A-DSH35 的又一例）。
    effects: new Map(),
    effect(fn, label) {
      const dispose = fn();
      ctx.effects.set(String(label ?? ""), dispose);
      return dispose;
    },
    _handlers: handlers,
    _tools: tools,
    _sections: sections,
    _logs: logs,
  };
  return ctx;
}

/** 造一个和真宿主同形状的 agent（会话 id 在 session.id，不在 id）。 */
function fakeAgent(agentId) {
  return { id: agentId, session: { id: agentId } };
}

/** 模拟工具调用：走完整的 pre-execute → result 链路，和宿主顺序一致。 */
export async function callTool(
  ctx,
  state,
  name,
  args = {},
  result = { content: [{ type: "text", text: "ok" }] },
  options = {},
) {
  const execution = {
    name,
    arguments: args,
    callId: `call-${(ctx._callSeq = (ctx._callSeq ?? 0) + 1)}`,
    rootCallId: "root",
    // sessionId 由 options 指定，用于验证 F9「闸门状态按会话隔离」。
    // 必须放在 agent.session.id：sessionIdOf() 的首个候选就是它，只造 agent.id
    // 会让测试里会话 id 恒为 null，F9 永远只走到「拿不到 id」那条分支。
    agent: fakeAgent(options.agentId ?? "test-agent"),
    signal: { throwIfAborted() {}, aborted: false },
  };

  let decision = { kind: "allow" };
  const chain = [...(ctx._handlers.get("tools/pre-execute") ?? [])];
  // options.upstream 模拟"排在我们后面的其它插件/内置闸门"给出的决定。
  const run = async (index) => {
    if (index >= chain.length) return options.upstream ?? { kind: "allow" };
    return chain[index](execution, () => run(index + 1));
  };
  decision = await run(0);
  (ctx._decisions ??= []).push({ tool: name, kind: decision.kind, reason: decision.reason ?? "" });
  if (decision.kind !== "allow") return { blocked: true, decision };
  for (const handler of ctx._handlers.get("tools/result") ?? []) handler(execution, result);
  return { blocked: false, decision, execution, result };
}

/** 模拟一步开始：走 agent/pre-step waterfall。 */
export async function runStep(ctx, { step = 1, turn = "turn-1", agentId = "test-agent" } = {}) {
  const chain = [...(ctx._handlers.get("agent/pre-step") ?? [])];
  const payload = { step, turn: { id: turn }, agent: fakeAgent(agentId) };
  const run = async (index) => {
    if (index >= chain.length) return { kind: "enter", messages: [] };
    return chain[index](payload, () => run(index + 1));
  };
  return run(0);
}

export function tempState(label) {
  const dir = path.join(TMP_ROOT, `${label}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 清掉本轮所有临时状态目录（run-all 收尾调用）。 */
export function cleanupTempStates() {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ 断言 */

// 每个 suite 持有自己的数组，而不是共享一个全局 results。
// 事故：s7 把断言写在模块顶层（import 时执行），而 suite() 会清空全局 results，
// 于是 run-all 依次跑 s1..s6 之后，s7 的 report() 统计的是 s6 的 21 条 —— 打印「21/21 通过」。
// 那 31 条断言真的执行了、也真的全过了，但**报告是假的**。这正是插件要防的事故 3
// （工具链假象被当成事实），发生在测试基础设施自己身上。
let activeResults = [];

export function check(name, condition, detail) {
  // 2026-11-29 的事故：写 s8 时把签名记成了 `check(t, "名字", 条件)`，
  // 而真实签名是 `check(name, condition, detail)`。于是 name 变成 suite 对象、
  // condition 变成字符串 "名字"（恒为真）—— **11 条断言在名字叫 [object Object]
  // 的情况下全部"通过"，一次都没有真的检查过结果**。
  // 这正是本插件存在的理由（假象比失败更危险），发生在它自己的测试基础设施里。
  // 机制化处理：名字不是字符串就直接抛，让这种错位在第一次运行时就炸出来。
  if (typeof name !== "string") {
    throw new TypeError(
      `check() 的第一个参数必须是断言名（字符串），收到 ${typeof name}。` +
        "正确签名是 check(name, condition, detail) —— 没有 suite 参数。",
    );
  }
  const pass = Boolean(condition);
  activeResults.push({ name, pass, detail });
  const mark = pass ? "PASS" : "FAIL";
  console.log(`  [${mark}] ${name}${detail ? ` — ${detail}` : ""}`);
  return pass;
}

export function checkContains(name, text, needle) {
  return check(name, String(text ?? "").includes(needle), String(text ?? "").slice(0, 200));
}

export function suite(title) {
  console.log(`\n=== ${title} ===`);
  activeResults = [];
  const mine = activeResults;
  return {
    report() {
      const failed = mine.filter((row) => !row.pass).length;
      console.log(`  → ${mine.length - failed}/${mine.length} 通过`);
      return failed === 0;
    },
  };
}

/**
 * 场景脚本里的状态目录 —— **必须是字符串路径**。
 *
 * 2026-11-29 的事故：这里一度返回一个「记录器对象」，于是 `apply(ctx, { stateDir: state })`
 * 与 `at(state, ...)` 把对象塞进 path.resolve / path.join；Node 的 path 函数只接受字符串
 * （validateString，**不会**调 toString），stateDir 于是变成 `[object Object]`，每个场景
 * 都往同一个怪目录里写 —— s1/s2/s7 报的「假设一条都没有（0 条）」就是在读一个空目录：
 * 断言本身没错，被断言的东西根本不在那儿。s3/s5/s6 当时仍然全绿，因为它们不读
 * pending.jsonl，没人踩到这一半。
 *
 * 记录器（callId 序列、decisions）现在挂在 ctx 上（`ctx._callSeq` / `ctx._decisions`）：
 * 「状态目录」和「调用记录」本来就是两件事，塞进同一个值里只会让两边都坏。
 */
export function makeState() {
  return tempState("state");
}

/** 找到某个工具定义。 */
export function findTool(ctx, name) {
  return ctx._tools.find((tool) => tool.name === name);
}

/** 直接执行工具（绕过闸门，用于 setup）。 */
export async function exec(ctx, name, args) {
  const tool = findTool(ctx, name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  const output = await tool.execute(args, { agent: fakeAgent("test-agent"), signal: { throwIfAborted() {} }, callId: "direct" });
  return output;
}
