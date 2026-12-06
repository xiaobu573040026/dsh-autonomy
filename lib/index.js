/**
 * dsh-autonomy —— 自主学习 / 自主纠错 / 自主强化。
 *
 * 它不训练模型，也不改模型权重。它做的是一件更朴素的事：
 * **把「我上次为什么失败」变成下一步执行的硬约束**。
 *
 * 三条已验证的宿主扩展点撑起全部机制：
 *  1. `tools/pre-execute`（waterfall）—— 动手前拦。
 *  2. `tools/result`（事件）—— 事后把异常结果强制转成待证伪假设。
 *  3. `agent/pre-step`（waterfall）—— 每步前把「未完成目标 / 未决假设 / 进度节拍」
 *     作为 instructions 消息注入上下文。这是唯一能主动向模型说话的通道。
 *
 * 证据：
 *  - `agent/pre-step` 的派发形式见 dsh-windows-mcp/lib/index.js:854-866 的注释
 *    （`waterfall("agent/pre-step", payload, () => ({kind:"enter", messages}))`，
 *    且**必须**把链路交回 next()，否则读 decision.kind 会炸掉整个 turn）。
 *  - 注入消息结构见 dsh-mnemon/lib/snapshot-compaction-B_ntzG-t.js:179-193
 *    （`{id, role:"user", content:[{type:"text",text}], source:{kind, form}}`）。
 *  - `systemPrompt.section({name, order, text})` 见 dsh-zh-thinking/lib/index.js:419-421。
 *
 * 硬性原则：这个插件里的任何错误都不得破坏宿主。所有钩子内部兜底，
 * pre-step / pre-execute 失败时原样返回上一步的 decision。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LAYOUT, at, migrateLegacyFiles, readJson, readJsonl, resolveStateDir, rotateJsonl, sweepLayoutTemps, writeJson } from "./core/store.js";
import { OUTCOME, classifyResult, commandDigest, gateLevel, isProbeMiss, isTextLike, needsHypothesis } from "./core/judge.js";
import {
  auditGate,
  compactPending,
  gateDecision,
  loadPending,
  recordFailure,
  resolveHypothesis,
  unresolvedL2,
} from "./core/gate.js";
import { tick, peek, markReported, progressPrompt, loadObjectives } from "./core/driver.js";
import { decideCompression, loadKpi } from "./core/economics.js";
import { diffCapabilities, flushCatalog, learnFromResult, loadCatalog, observeToolCall, observeToolResult, probeToolRegistry } from "./core/catalog.js";
import { renderPinned } from "./core/kb.js";
import { loadAnchors } from "./core/anchors.js";
import { panelHTML } from "./panel.js";
// 状态快照只有一份真源：HTTP 面板与 `autonomy status --json` 都从这里读，
// 否则两处各自「读什么」迟早分叉（2026-11-29 审查实际抓到了分叉）。
import { buildState as buildStateOf } from "./core/state.js";
import { observeToolDuration } from "./core/catalog.js";
import { buildToolDefinitions } from "./tools.js";
import { auditReminder, selfAudit } from "./core/selfaudit.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** 读 package.json 的 version，只给面板标题用。读不到就返回空串，不抛。 */
function readVersion() {
  try {
    const raw = fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return typeof parsed?.version === "string" ? parsed.version : "";
  } catch {
    return "";
  }
}

/**
 * 取会话 id，用于把闸门状态按会话隔离（F9）。
 *
 * 真宿主事故里所有会话共享一份 `hypotheses.jsonl`，A 会话的失败让用户其他对话
 * 一起被拦（用户原话："其他对话里出现大量工具调用的报错"）。假设是**会话内的推理状态**，
 * 不是 profile 级配置。拿不到 id 时返回 null，此时 gate.js 退化为"不按会话过滤"。
 */
/**
 * 从 execution 里挖出会话 id。这条路本质是「猜字段」，所以候选列宽一点、但不
 * 放 `agent.id` —— 那是 agent 实例 id，同一进程里可能被所有会话共享，把它当会话
 * id 会让闸门永远只看到「同一会话」，等于关掉隔离。
 * 拿不到时返回 null，由 loadPending 的安全默认兜底（只认能证明属于本会话的记录）。
 * 探测失败的真实形状由 guard() 里的 $session-probe 落盘取证，不靠再猜一次。
 */
/**
 * HTTP 面板的路由前缀。
 *
 * 与同机 dsh-zh-thinking 的 `/zh-thinking/api` 同构：插件自己的命名空间，
 * 不和宿主的 `/api/*` 抢路径。客户端 bundle、HTML 控制台、CLI `panel` 命令
 * 三处都从这里拼，改一处就全改。
 */
const HTTP_PREFIX = "/dsh-autonomy/api";

function sendJsonResponse(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead?.(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end?.(payload);
}

function sendHtmlResponse(res, status, html) {
  res.writeHead?.(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(html),
  });
  res.end?.(html);
}

/**
 * 只放行本机页面：跨站请求（含 Origin 不匹配）一律 403。
 * 没有 Origin 头时放行（同源 GET / curl / 宿主内部调用）。
 */
function sameOriginRequest(req) {
  const origin = req?.headers?.origin;
  if (typeof origin !== "string" || origin === "") return true;
  try {
    const expected = new URL(origin).host;
    const actual = req?.headers?.host;
    return !actual || expected === actual;
  } catch {
    return false;
  }
}

function sessionIdOf(execution) {
  const agent = execution?.agent;
  const session = agent?.session;
  return (
    session?.id ??
    session?.header?.id ??
    session?.header?.sessionId ??
    session?.sessionId ??
    agent?.sessionId ??
    execution?.sessionId ??
    null
  );
}

/**
 * Cordis 插件标识。
 *
 * 缺了它插件**仍然能 apply**（宿主会退回用包名），所以本地跑测试一直没暴露；
 * 是 `test/smoke-installed.mjs` 用真 profile 的模块解析加载时才抓到
 * （mod.name === undefined）。这类"只在真宿主解析路径下才现形"的缺失，
 * 正是"必须先装到真环境再宣布可用"的理由。
 */
export const name = "dsh-autonomy";

export const DEFAULTS = {
  /** 状态根目录；留空 = 包目录/.state（link: 安装时就在项目内，不会写到项目外） */
  stateDir: "",
  /** 闸门总开关 */
  gateEnabled: true,
  /** 同类失败累计到多少次后升级为硬拦 */
  hardAfter: 3,
  /** 同时存在多少条未决假设后无条件硬拦 */
  maxOpen: 3,
  /** 每多少次工具调用强制一次进度汇报（0 = 关闭） */
  reportEvery: 25,
  /** 连续多少次只读调用无产出判定为停滞 */
  stallAfter: 20,
  /** 允许第一条锚点没有 links（空库时的引导） */
  allowFirstAnchorWithoutLinks: true,
  /** 注入 reminders 的总开关 */
  injectEnabled: true,
  /** 一次 pre-step 最多注入几条提醒 */
  maxInjectPerStep: 2,
  /** 写入网关审计日志 */
  audit: true,
};

/**
 * 每个配置键期望的类型。
 *
 * 为什么要这张表（2026-11-30 第 20 轮）：原来的 `{ ...DEFAULTS, ...raw }` 会原样收下
 * 外部传进来的任何值。用户可以写 `"gateEnabled": "false"` —— 字符串 `"false"` 在 JS 里
 * 是**真值**，于是 `if (!config.gateEnabled)` 永远为假，闸门关不掉，而所有出口都显示
 * 「配置已生效」。同一个坑还有 `injectEnabled`。拼错的键（`gateEnable`）更安静：
 * 它进不了任何读取点，用户以为设了，实际用的还是默认值 —— 一句话都不会说。
 */
const CONFIG_TYPES = Object.freeze({
  stateDir: "string",
  gateEnabled: "boolean",
  hardAfter: "number",
  maxOpen: "number",
  reportEvery: "number",
  stallAfter: "number",
  allowFirstAnchorWithoutLinks: "boolean",
  injectEnabled: "boolean",
  maxInjectPerStep: "number",
  audit: "boolean",
});

function valueType(value) {
  if (typeof value === "number") return Number.isFinite(value) ? "number" : "NaN";
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

/**
 * 只接受与默认值同类型的值；类型不对就用默认值，并把问题记下来。
 *
 * 不抛错：配置错了不该让插件起不来（那会让人以为插件坏了，而不是配置写错了），
 * 但必须留痕 —— 静默用默认值和「配置生效了」在界面上长得一模一样。
 */
function sanitizeConfig(raw) {
  const issues = [];
  const config = { ...DEFAULTS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) issues.push({ key: "(整个配置)", problem: `期望对象，实际是 ${valueType(raw)}` });
    return { config, issues };
  }

  for (const key of Object.keys(raw)) {
    if (!(key in CONFIG_TYPES)) issues.push({ key, problem: "未知配置键（拼错了？它不会被任何地方读取）" });
  }

  for (const [key, want] of Object.entries(CONFIG_TYPES)) {
    if (!(key in raw)) continue;
    const value = raw[key];
    const got = valueType(value);
    if (want === "string" && value === "") continue; // 空串是 stateDir 的合法「未指定」
    if (got !== want) {
      issues.push({
        key,
        problem: `期望 ${want}，实际是 ${got}（${JSON.stringify(value)}）→ 已忽略，用默认值 ${JSON.stringify(DEFAULTS[key])}`,
      });
      continue;
    }
    config[key] = value;
  }
  return { config, issues };
}

export function loadConfig(raw) {
  const { config, issues } = sanitizeConfig(raw);
  const stateRoot = resolveStateDir({ stateDir: config.stateDir, packageRoot: PACKAGE_ROOT });
  // config.json 允许面板/用户改，但不允许它覆盖 stateDir 之外的类型错误。
  try { migrateLegacyFiles(stateRoot); } catch { /* 迁移失败不拦启动：旧文件原地留着，人看得见 */ }
  try {
    const { value } = readJson(at(stateRoot, LAYOUT.config), null);
    if (value && typeof value === "object") {
      // config.json 同样是可以手改的外部输入，走同一套校验；已知键以文件为准。
      const fromFile = sanitizeConfig({ ...config, ...value });
      Object.assign(config, fromFile.config);
      for (const issue of fromFile.issues) {
        if (!issues.some((row) => row.key === issue.key)) issues.push({ ...issue, from: "config.json" });
      }
    }
  } catch {
    /* 配置读不出来就用默认值，绝不能因此启动失败 */
  }
  if (issues.length > 0) {
    // 不可枚举：面板、CLI 的 JSON 输出、状态快照都不该看见这个内部字段。
    Object.defineProperty(config, "__issues", { value: issues, enumerable: false, writable: true, configurable: true });
  }
  return config;
}

function ensureLayout(stateRoot) {
  for (const dir of [stateRoot, at(stateRoot, LAYOUT.anchors), at(stateRoot, LAYOUT.kb)]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 目录已存在或无权限：后续写操作会自己报错，这里不阻断启动 */
    }
  }
  // 启动时清一次上次中断留下的 .tmp（第 50 轮外部审查 F6：sweepStaleTemps 之前只在测试里被调用）。
  // 只清 LAYOUT 登记过的账本，不动别人的临时文件；清扫失败不影响启动。
  try {
    sweepLayoutTemps(stateRoot);
  } catch {
    /* ignore */
  }
}

/** 构造一条可注入的消息。结构来自 dsh-mnemon 的 createPluginMessage。 */
function pluginMessage(text, form) {
  return {
    id: crypto.randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "dsh-autonomy", form },
  };
}

const RULES = [
  "## 自我治理层（dsh-autonomy，强制）",
  "",
  "这套规则的作用是拦住三类真实事故：把「没找到方法」说成「这条路不成立」；一次失败就否定一个能力；把工具链假象当成事实。",
  "",
  "1. **异常结果必须变成待证伪假设。** 非零退出、空输出、全 0、看起来成功却带着失败措辞、被截断 —— 这些都会被自动记为 H-xxx 并**阻断后续推进**，直到你用 `autonomy_resolve` 给出证据关闭它。单次失败只允许推出「这一次失败了」，不允许推出「这个能力不存在」。",
  "2. **否定一个能力之前至少试 3 个样本。** 写结论时区分三种陈述：`已证明不可能`（有穷举证据）/ `暂未找到方法`（有尝试记录）/ `未尝试`。三者不得混用。",
  "3. **每个事实都要有锚点。** 用 `autonomy_anchor` 写入时必须给 triggers（将来靠什么想起它）、links（≥1 条已有锚点）、falsify（如果错了会看到什么）。孤立锚点等于没有锚点。",
  "4. **卡点先 `autonomy_recall`。** 它是触发词 + 图扩散检索，会告诉你是哪两个信号让它命中。禁止从零思考。",
  "5. **不可压缩的上下文**：失败原因与原始错误、数值/偏移/地址/时序、约束与不变量、errno 与 exit code、不可重跑的观测。判据一句：删掉之后还能不能重建这条推理？不能就先写锚点再压缩。",
  "6. **目标跨会话持久。** 用 `autonomy_goal` 登记目标与下一步；每步开始前系统会注入「未完成目标 + 未决假设」，汇报是插入不是替代。",
  "7. **工具速查**：`autonomy_state` 总览 / `autonomy_anchor` 写锚点 / `autonomy_recall` 触发词+扩散检索 / `autonomy_resolve` 关假设 / `autonomy_kb` 域分片知识库 / `autonomy_goal` 目标栈 / `autonomy_context` 判定该不该压 + 报判级 / `autonomy_scan` 工具可用性与能力清单。",
  "",
  "会话开头、任何卡点、任何汇报之前，先调 `autonomy_state`。",
].join("\n");

export function apply(ctx, injectedConfig) {
  const config = loadConfig(injectedConfig);
  // 配置写错必须响一声（第 20 轮）：类型不对的键会被忽略并用默认值，
  // 拼错的键根本不会被读取 —— 两种情况下界面都和「配置生效了」一模一样。
  for (const issue of config.__issues ?? []) {
    ctx.logger?.warn?.(
      `[dsh-autonomy] 配置 ${issue.key}${issue.from ? `（来自 ${issue.from}）` : ""}：${issue.problem}`,
    );
  }
  const stateRoot = resolveStateDir({ stateDir: config.stateDir, packageRoot: PACKAGE_ROOT });
  try { migrateLegacyFiles(stateRoot); } catch { /* 迁移失败不拦启动：旧文件原地留着，人看得见 */ }
  ensureLayout(stateRoot);

  /** turn 级去重：同一条提醒在同一 turn 内只注入一次。 */
  const injectedKeys = new Set();
  let lastTurn = null;
  // 维护节流：轮转与归档是"做一次省很多"的操作，不必每次工具调用都算一遍。
  let lastMaintenanceAt = 0;

  /**
   * 工具注册健康度（F6）。
   *
   * 闸门之所以敢收紧，前提是「autonomy_resolve 一定可用」——那是唯一的降 open 通道。
   * 真宿主事故证明了这个前提会静默失效：8 个工具一个也没注册成功，而闸门照常收紧，
   * 于是插件把自己和整个 profile 锁死。所以注册结果必须变成显式状态：
   * 有任何一条失败 → 闸门自动降级为只观测不拦截，并把清单送进系统提示与面板。
   */
  const registrationHealth = { ok: [], failed: [] };

  /**
   * 我自己 cancel 掉的 callId（F1）。
   *
   * 被 cancel 的调用仍会走到 `tools/result`，并带 `isError: true`。照常记失败就成了
   * 「拦一次写 → 多一条假设 → 闸门更紧」的自锁环：真宿主事故里 open 从 3 涨到 18
   * 正是这个环。这里用**我们自己的记录**认领这些结果，不依赖宿主的错误码字符串
   * （`cancelled` / `canceled` / 各家拼写不同，猜错就漏认领）。
   */
  const selfCancelled = new Set();

  /**
   * 会话 id 探测只落盘一次。
   *
   * `sessionIdOf()` 走的是「猜字段」：真正的会话 id 长在 execution 的哪一个属性上，
   * 我只能从已安装插件的用法里反推。猜错的后果不是少拦而是**跨会话互相锁死**
   * （F13）。所以第一次拿不到时把 execution 上真实可用的键写进
   * `.state/session-probe.json` —— 下一轮按真形状改，而不是在源码里再猜一遍。
   */
  let sessionProbeWritten = false;

  /* ------------------------------------------------------------ 系统提示 */
  try {
    ctx.inject(["systemPrompt"], (sctx) => {
      try {
        // 这里只放**静态**规则。
        //
        // 曾经把 renderDriverState(stateRoot) 拼进 section —— 那是错的，因为
        // 「systemPrompt.section 的 text 是注册时求值一次，还是每轮重新读」这条**未核实**
        // （调研文件 03 明确标了待核实）。如果它是静态的，那这段目标快照会永远停在
        // 插件加载那一刻，既过期又与 pre-step 的 objectives 注入重复 ——
        // 那正是 A-DSH25「派生指标缓存」的同类病。
        //
        // 正确做法：不依赖未核实的行为。动态目标一律交给 agent/pre-step 注入
        // （见 injectReminders 第 1 类），section 保持无状态。
        sctx.systemPrompt.section({
          name: "dsh-autonomy:rules",
          order: 10260,
          text: RULES,
        });
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-autonomy] systemPrompt.section 失败：${String(error)}`);
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-autonomy] 注入 systemPrompt 服务失败：${String(error)}`);
  }

  /* ------------------------------------------------------------ 工具面 */
  const toolsService = () => {
    try {
      return ctx.get("tools");
    } catch {
      return undefined;
    }
  };

  try {
    ctx.inject(["tools"], (tctx) => {
      const definitions = buildToolDefinitions({ stateRoot, config, ctx, getTools: toolsService });
      for (const definition of definitions) {
        try {
          tctx.tools.register(definition);
          registrationHealth.ok.push(definition.name);
        } catch (error) {
          // F6：注册失败曾被静默降级成一条 logger.warn，闸门照常启用 ——
          // 于是「唯一的逃生舱」不存在，而闸门还在收紧。真宿主事故里 autonomy_resolve
          // 一直返回 unknown tool，就是这么发生的（gates.jsonl 里 pre-execute 甚至先给了 allow）。
          // 现在：失败必须让闸门自己失效，并把清单交给面板和系统提示。
          registrationHealth.failed.push({ name: definition.name, error: String(error?.message ?? error) });
          ctx.logger?.warn?.(`[dsh-autonomy] 注册工具 ${definition.name} 失败：${String(error)}`);
        }
      }
      if (registrationHealth.failed.length > 0) {
        ctx.logger?.error?.(
          `[dsh-autonomy] 工具注册失败 ${registrationHealth.failed.length}/${definitions.length}：` +
            `${registrationHealth.failed.map((row) => row.name).join("、")} —— 闸门已自动降级为「只观测不拦截」。`,
        );
      }
      // 注册结果必须落盘：宿主没有 logs 目录，logger.warn 的输出在真机上读不到。
      // 事故里我们只知道「调用返回 unknown tool」，却拿不到 register 抛的那句 error ——
      // 于是只能靠推断猜根因（这正是插件自己该拦的事，A-DSH19）。
      try {
        writeJson(at(stateRoot, LAYOUT.registration), {
          at: new Date().toISOString(),
          total: definitions.length,
          ok: registrationHealth.ok,
          failed: registrationHealth.failed,
        });
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-autonomy] 写 registration.json 失败：${String(error)}`);
      }

      /* -------------------------------------------------- 事前闸门（waterfall） */
      try {
        tctx.on(
          "tools/pre-execute",
          async (execution, next) => {
            // 记在 next() 之前：next() 返回的是「decision」，真正的执行在 dispatch 层，
            // 所以从这里到 tools/result 的墙钟时间才是一次调用的耗时。
            try {
              rememberStart(execution);
            } catch {
              /* 记时失败不该影响工具调用 */
            }
            let decision;
            try {
              decision = await next();
            } catch (error) {
              throw error;
            }
            try {
              return guard(execution, decision);
            } catch (error) {
              ctx.logger?.warn?.(`[dsh-autonomy] 闸门判定异常（已放行）：${String(error)}`);
              return decision;
            }
          },
          { prepend: true },
        );
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-autonomy] 挂 tools/pre-execute 失败：${String(error)}`);
      }

      /**
       * 结果捕获用的自认领集合来自 apply 作用域的 selfCancelled（见文件上方 F1 说明）。
       */
      function guard(execution, decision) {
        const name = String(execution?.name ?? "");
        // 观测与闸门**解耦**：observeToolCall 只写统计，不拦任何东西。
        // 之前把它放在 gateEnabled 判断之后，导致一关闸门，「这个工具在这个环境里总是失败」
        // 这个信号也一起消失（s2 实测：tools.json 一个条目都没有）。
        try {
          observeToolCall(stateRoot, execution);
        } catch {
          /* 观测失败不影响主流程 */
        }
        if (!config.gateEnabled) return decision;
        // 尊重上游（含内置）已做出的非放行决定。
        if (decision && decision.kind && decision.kind !== "allow") return decision;

        let tickInfo = null;
        try {
          tickInfo = tick(stateRoot, execution, { reportEvery: config.reportEvery, stallAfter: config.stallAfter });
        } catch {
          /* ignore */
        }

        // F6：工具注册失败时不能装作闸门还在正常工作。
        // 逃生舱（autonomy_* 系列）不存在，闸门一旦收紧就没有出口 —— 真宿主事故的根因。
        const degraded = registrationHealth.failed.length > 0;
        const executionSessionId = sessionIdOf(execution);

        // 会话 id 是「猜字段」拿到的，猜错就会把跨会话的假设算成本会话的（F13 自锁）。
        // 所以第一次拿不到时把 execution 上真实可用的键落盘 —— 重启后按真形状改代码，
        // 而不是继续在源码里猜第二遍（A-DSH19：看不见的地方必须自己留痕迹）。
        if (!executionSessionId && !sessionProbeWritten) {
          sessionProbeWritten = true;
          try {
            const shape = (value) =>
              value && typeof value === "object" ? Object.keys(value).slice(0, 40) : null;
            writeJson(at(stateRoot, "session-probe.json"), {
              at: new Date().toISOString(),
              tool: execution?.name ?? null,
              executionKeys: shape(execution),
              agentKeys: shape(execution?.agent),
              sessionKeys: shape(execution?.agent?.session),
              headerKeys: shape(execution?.agent?.session?.header),
              turnKeys: shape(execution?.turn),
              rootCallId: execution?.rootCallId ?? null,
            });
          } catch {
            /* 取证失败不该影响主流程 */
          }
        }

        let verdict = { kind: "allow" };
        if (degraded) {
          verdict = { kind: "allow" };
        } else {
          try {
            verdict = gateDecision(stateRoot, execution, {
              enabled: config.gateEnabled,
              hardAfter: config.hardAfter,
              maxOpen: config.maxOpen,
              sessionId: sessionIdOf(execution) ?? null,
            });
          } catch {
            verdict = { kind: "allow" };
          }
        }

        if (verdict.kind === "cancel" && execution?.callId) {
          selfCancelled.add(execution.callId);
          // 只在调用真正被拦下的时候记，避免泄漏成长跑会话里的一个无界集合。
          if (selfCancelled.size > 512) {
            const oldest = selfCancelled.values().next().value;
            selfCancelled.delete(oldest);
          }
        }

        if (config.audit) {
          try {
            auditGate(stateRoot, {
              kind: verdict.kind,
              tool: name,
              callId: execution?.callId,
              reason: verdict.reason ? String(verdict.reason).slice(0, 400) : "",
              // 第 34 轮：字段名从 open 改成 openHypotheses —— 「open」在账本里还指
              // 假设状态（pending 的 status:"open"）、知识库未解分区（kb 的 open:[]）、
              // UI 展开位（client 的 open:true），同一个词四种含义。计数一律叫 openHypotheses。
              openHypotheses: loadPending(stateRoot, { sessionId: sessionIdOf(execution) }).length,
              step: tickInfo?.count ?? null,
              degraded: degraded || undefined,
            });
          } catch {
            /* ignore */
          }
        }
        return verdict.kind === "allow" ? decision : verdict;
      }

      /* -------------------------------------------------- 结果捕获（事件） */
      try {
        tctx.on("tools/result", (execution, result) => {
          try {
            captureResult(execution, result);
          } catch (error) {
            ctx.logger?.warn?.(`[dsh-autonomy] 结果捕获异常（已忽略）：${String(error)}`);
          }
        });
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-autonomy] 挂 tools/result 失败：${String(error)}`);
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-autonomy] 注入 tools 服务失败：${String(error)}`);
  }

  /**
   * 调用开始时刻。用 callId 配对 —— 它在 pre-execute 与 result 两侧是同一个值。
   *
   * 有界：超过 200 条就丢最旧的。一个插件不该因为「某个工具被取消、永远等不到 result」
   * 就把内存一直涨上去；丢了的代价只是这一次没有耗时，不是记错耗时。
   */
  const callStarts = new Map();
  const CALL_STARTS_MAX = 200;

  function rememberStart(execution) {
    const key = String(execution?.callId ?? "");
    if (!key) return;
    callStarts.set(key, Date.now());
    if (callStarts.size > CALL_STARTS_MAX) {
      const oldest = callStarts.keys().next().value;
      if (oldest !== undefined) callStarts.delete(oldest);
    }
  }

  function takeStart(execution) {
    const key = String(execution?.callId ?? "");
    if (!key) return null;
    const started = callStarts.get(key);
    if (started === undefined) return null;
    callStarts.delete(key);
    return Math.max(0, Date.now() - started);
  }

  function captureResult(execution, result) {
    const name = String(execution?.name ?? "");

    // F1：这条结果是我自己拦出来的，不是世界的回答。认领后什么都不记。
    // 不这么做就是自锁环：拦一次 → 记一条假设 → 闸门更紧 → 拦得更狠。
    if (execution?.callId && selfCancelled.has(execution.callId)) {
      selfCancelled.delete(execution.callId);
      return;
    }

    // 自我治理层自己的工具不参与捕获，否则关闸反而制造新假设。
    if (name.startsWith("autonomy_")) return;

    // 耗时：不参与任何判定，只让「哪个工具慢」这个问题有答案。
    // 放在捕获链最前面 —— 后面任何一条 return 都不该让耗时丢失。
    try {
      const durationMs = takeStart(execution);
      if (durationMs !== null) observeToolDuration(stateRoot, execution, durationMs);
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-autonomy] 记耗时失败（已忽略）：${String(error)}`);
    }

    // F14：宿主层中断不是世界的回答。
    // `ABORTED_BEFORE_DISPATCH` 表示这条调用**根本没派发出去** —— 宿主管线在
    // Stage 0/1/2 里被取消，或者别的插件把这次调用拒了。它证明的只是「这次没跑成」，
    // 不证明「这个能力不存在」。更糟的是它会自我喂养：被拦 → 记一条假设 →
    // 闸门更紧 → 下一次更容易被拦。2026-11-28 真机事故里 pwsh 与 edit 就是这样
    // 一起废掉的，用户看到的是满屏 `tool call aborted before dispatch`。
    // 判据取宿主错误码（机器可判），不靠猜文本。
    const errorCode = String(result?.error?.info?.code ?? result?.error?.code ?? "");
    const errorText = String(result?.error?.info?.message ?? result?.error?.message ?? "");
    if (/ABORTED_BEFORE_DISPATCH/i.test(errorCode) || /aborted before dispatch/i.test(errorText)) {
      if (config.audit) {
        try {
          auditGate(stateRoot, {
            sessionId: sessionIdOf(execution) ?? null,
            kind: "external-abort",
            tool: name,
            callId: execution?.callId ?? null,
          });
        } catch {
          /* ignore */
        }
      }
      return;
    }

    const classified = classifyResult(execution, result);

    // F7：「文件不存在」不是失败，是探测的答案。
    // 真宿主事故里 `read .state/config.json`（本来就不存在）被记成 failed-run，
    // 而它恰恰是"配置没写进去"这条结论的证据。把 ENOENT 记成失败，
    // 会让所有"先探一下有没有"的正常动作都变成闸门燃料。
    if (isProbeMiss(execution, classified.text, classified.outcome)) {
      if (config.audit) {
        try {
          auditGate(stateRoot, {
            sessionId: sessionIdOf(execution) ?? null,
            kind: "probe-miss",
            tool: name,
            callId: execution?.callId ?? null,
            outcome: classified.outcome,
          });
        } catch {
          /* ignore */
        }
      }
      return;
    }
    try {
      observeToolResult(stateRoot, execution, classified.outcome, classified.signals);
    } catch {
      /* ignore */
    }

    // 工具自发现（模块 6）的第二条信号：从能力清单类输出里学"这个环境有什么"。
    // ctx.tools 没有可枚举接口，但 toolbox / skill_catalog 的输出里写着答案。
    const learned = (() => {
      try {
        return learnFromResult(stateRoot, execution, classified.text, execution?.callId);
      } catch {
        return null;
      }
    })();
    if (learned?.length) {
      ctx.logger?.info?.(`[dsh-autonomy] 新发现 ${learned.length} 项能力：${learned.slice(0, 8).join("、")}`);
    }

    // 上下文经济学：判定该不该压，不可压的登记为待覆盖条目。
    // reversible 只在成功时才给 true：失败输出证明的是"当时失败了"这个历史事实，
    // 重跑得到的是另一条新事实，不能用来替代原始证据（压缩后必须还能回答"上次为什么失败"）。
    //
    // 文本类工具（read / grep / 查询类 shell）成功读到的内容永远是可重建的：文件还在原处，
    // 随时能重读。把它们登记成「不可压」会让 KPI 的分母被文档里的数字灌满 ——
    // 实测 580 条不可压里一大半是 read 读 design.md 读出来的行号与表格，保真度永远是 0%，
    // 这个指标就失去了意义（事故 6 想保护的是推理的中间结果，不是被读到的文本本身）。
    const textLike = isTextLike(execution);
    try {
      decideCompression(stateRoot, {
        text: classified.text,
        outcome: classified.outcome,
        reversible: classified.outcome === OUTCOME.OK,
        textLike,
        tool: name,
        callId: execution?.callId,
      });
    } catch {
      /* ignore */
    }

    // 验证分级闸门（模块 2 的最后一环）：判级并留痕。
    // L2 不拦 —— "不可逆 / 与旧信念冲突 / 异常地好"这些事该做，只是做完必须能说清凭什么。
    // 证据由 autonomy_anchor（带 sourceCallId）或 autonomy_resolve 补上；
    // 没补的会由 pre-step 每轮提醒（见 injectReminders 的第 5 类）。
    try {
      const graded = gateLevel({ execution, outcome: classified.outcome });
      if (graded.level !== "L0") {
        auditGate(stateRoot, {
            sessionId: sessionIdOf(execution) ?? null,
          kind: "level",
          level: graded.level,
          // 第 34 轮：判级理由列表叫 levelReasons，与拦截记录的 reason（字符串）区分开。
          // gateLevel() 的返回值仍是 { level, reasons }（那是 API，不改），
          // 这里改的是**账本字段名**；读侧 gate.js 的 requiresEvidence 两个名字都认。
          levelReasons: graded.reasons,
          tool: name,
          callId: execution?.callId ?? null,
          outcome: classified.outcome,
          evidenceRef: null,
          // 命令原文要落盘（2026-11-29 自检发现 3 条 L2 记录只有工具名和 callId，
          // 事后没法复核、也没法补证据）。截断 400 字符，够看清是哪一类操作。
          command: commandDigest(execution),
        });
      }
      // 词面扫描的豁免必须留痕（2026-11-29）：跨边界命令（wsl.exe/adb.exe）
      // 输出里的 Permission denied 是被测设备的 errno，不是本工具坏了。
      // 留痕的意义是 —— 将来看见「那次明明有可疑字样却没建假设」时，
      // 能查到是这条豁免放过的，而不是怀疑闸门漏判。
      const crossBoundary = classified.signals.find((sig) => String(sig).startsWith("cross-boundary"));
      if (crossBoundary) {
        auditGate(stateRoot, {
            sessionId: sessionIdOf(execution) ?? null,
          kind: "exempt",
          level: "L0",
          // 第 34 轮：判级理由一律叫 levelReasons，与拦截记录的 reason（字符串）区分。
          levelReasons: [crossBoundary],
          tool: name,
          callId: execution?.callId ?? null,
          outcome: classified.outcome,
          evidenceRef: null,
        });
      }
    } catch {
      /* ignore */
    }

    if (!needsHypothesis(classified.outcome)) return;    // 宿主正常的"非零退出"也算失败，但空/全 0/假成功更危险，这里一视同仁强制记假设。
    try {
      recordFailure(stateRoot, {
        execution,
        outcome: classified.outcome,
        signals: classified.signals,
        text: classified.text,
        sessionId: sessionIdOf(execution),
        maxOpen: config.maxOpen,
      });
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------ 步前注入（waterfall） */
  try {
    ctx.on("agent/pre-step", async (payload, next) => {
      let decision;
      try {
        decision = await next();
      } catch (error) {
        throw error;
      }
      try {
        return injectReminders(payload, decision);
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-autonomy] 注入提醒异常（已跳过）：${String(error)}`);
        return decision;
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-autonomy] 挂 agent/pre-step 失败：${String(error)}`);
  }

  /**
   * 有界增长维护：日志轮转 + 已关闭假设归档。
   *
   * 2026-11-29 实测 `.state` 487 KB：gates.jsonl 165 KB / hypotheses.jsonl 137 KB /
   * pending.jsonl 135 KB —— 全是只增不删的追加日志，而每次读都要读整个文件。
   * 宿主的会话长期存在，一个"永不停止"的插件如果日志无界，跑几个月就会把磁盘和内存一起吃光。
   *
   * 节流 5 分钟：这是维护，不在热路径上。失败只 warn —— 维护失败不该影响工具调用。
   * 归档不是删除：主文件只留最近 N 行，前段搬进 `<file>.archive.jsonl` 仍然可查。
   */
  function runMaintenance() {
    const now = Date.now();
    if (now - lastMaintenanceAt < 5 * 60 * 1000) return;
    lastMaintenanceAt = now;
    try {
      const rotated = {};
      // 2026-11-30 第 19 轮：这里原本写的是 ["hypotheses", 4000]，而这个键早已改名成
      // evidenceLedger —— LAYOUT["hypotheses"] 是 undefined，`if (!fileName) continue`
      // 把它静默跳过，于是 evidence-ledger.jsonl 自改名起就没被轮转过（已 3913 行，只涨不减）。
      // 键名写错比逻辑写错更隐蔽：gates / events 照常轮转，看上去维护一直在跑。
      for (const [key, keep] of [["gates", 4000], ["events", 1500], ["evidenceLedger", 4000]]) {
        const fileName = LAYOUT[key];
        if (!fileName) {
          // 缺键必须响一声：静默跳过等于「这一项照顾到了」，而它其实一行都没搬。
          ctx.logger?.warn?.(`[dsh-autonomy] 轮转清单里的键 ${key} 在 LAYOUT 里不存在，这一项被跳过（不会轮转）`);
          continue;
        }
        const result = rotateJsonl(at(stateRoot, fileName), { keep });
        if (result.rotated > 0) rotated[key] = result.rotated;
      }
      const compacted = compactPending(stateRoot);
      // 工具目录的统计现在在内存里（写盘节流，第 37 轮：每 20 次或每 5 秒才落盘一次，
      // 实测省掉每次工具调用 16.461 ms 的同步写盘）⇒ 维护时顺手落盘一次，
      // 别让「进程猝死丢最近 20 次统计」的窗口一直悬着。
      flushCatalog(stateRoot, { force: true });
      if (Object.keys(rotated).length > 0 || compacted.archived > 0) {
        ctx.logger?.info?.(
          `[dsh-autonomy] 状态维护：轮转 ${JSON.stringify(rotated)}，pending 归档 ${compacted.archived} 条（保留 open ${compacted.open} 条 / 最近关闭 ${compacted.keptClosed} 条）`,
        );
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-autonomy] 状态维护失败（不影响本次调用）：${String(error)}`);
    }
  }

  function injectReminders(payload, decision) {
    if (!config.injectEnabled) return decision;
    if (!decision || decision.kind !== "enter") return decision;
    runMaintenance();

    const step = Number(payload?.step ?? 1);
    const turnKey = String(payload?.turn?.id ?? payload?.turn ?? `step-${step}`);
    if (turnKey !== lastTurn) {
      lastTurn = turnKey;
      // 每 50 个 turn 清一次，防止长期运行时 Set 无界增长。
      if (injectedKeys.size > 500) injectedKeys.clear();
    }

    const reminders = [];

    // F6 的告警通道：工具注册失败 → 闸门已被降级为只观测。这件事必须让模型知道，
    // 否则它会以为自己处于"有闸门保护 + 有逃生舱"的状态，而两者都不成立。
    if (registrationHealth.failed.length > 0 && step <= 2 && !injectedKeys.has(`${turnKey}|degraded`)) {
      injectedKeys.add(`${turnKey}|degraded`);
      reminders.push({
        form: "degraded",
        text: [
          `【闸门已降级：${registrationHealth.failed.length} 个 autonomy_ 工具注册失败】`,
          `失败清单：${registrationHealth.failed.map((row) => `${row.name}（${row.error}）`).join("；")}`,
          "闸门已自动关闭拦截，只保留观测 —— 因为没有 autonomy_resolve 就没有降 open 的通道，",
          "收紧只会把你锁死。不要在缺这些工具的情况下假设自己是安全的或被拦住的。",
        ].join("\n"),
      });
    }

    const objectives = (() => {
      try {
        return loadObjectives(stateRoot).filter((row) => row.status === "active");
      } catch {
        return [];
      }
    })();
    // F9：注入也要按会话隔离。之前所有会话共享一份 pending 列表，
    // 于是 A 会话的未决假设会在 B 会话的上下文里出现、并把 B 的闸门一起收紧
    // （用户实测："其他对话里出现大量工具调用的报错"）。
    const sessionId = sessionIdOf({ agent: payload?.agent });
    const pending = (() => {
      try {
        return loadPending(stateRoot, { sessionId });
      } catch {
        return [];
      }
    })();
    const foreignPending = (() => {
      if (!sessionId) return 0;
      try {
        return loadPending(stateRoot).length - pending.length;
      } catch {
        return 0;
      }
    })();

    // 1) 目标未完成 —— 每步都提醒，但同一 turn 内只说一次。
    if (objectives.length > 0 && step <= 2) {
      const key = `${turnKey}|objectives`;
      if (!injectedKeys.has(key)) {
        injectedKeys.add(key);
        const lines = ["【未完成目标（跨会话持久，不得当作已完成）】"];
        for (const objective of objectives.slice(0, 3)) {
          lines.push(`- ${objective.id} ${objective.title}｜下一步：${objective.nextStep || "（未写，先写下来）"}`);
        }
        lines.push("汇报是插入不是替代：先输出进度，然后继续执行下一步，不要停下来等确认。");
        reminders.push({ form: "objectives", text: lines.join("\n") });
      }
    }

    // 2) 未决待证伪假设 —— 只说**本会话**的（F9）。
    if (pending.length > 0) {
      const key = `${turnKey}|hypotheses`;
      if (!injectedKeys.has(key)) {
        injectedKeys.add(key);
        const lines = [`【本会话未决待证伪假设 ${pending.length} 条】`];
        for (const row of pending.slice(0, 3)) {
          lines.push(`- ${row.id} [${row.tool}/${row.outcome}] ×${row.occurrences}｜信号 ${row.signals.join(",") || "无"}`);
          lines.push(`  待证伪：${String(row.hypothesis ?? "").slice(0, 160)}`);
        }
        lines.push(
          "规则：单次失败不能推出「能力不存在」。换 ≥3 个样本 / 找独立对照 / 排除工具链假象；" +
            "拿到证据后用 autonomy_resolve 关闭（refuted / confirmed / abandoned，必须给 evidence）。",
        );
        lines.push(
          "拦截范围：只拦「不可逆操作」与「hard 之后重复同一工具」。读写、观测、换路径都放行 —— " +
            "闸门不再阻止推进，只在你说不清现状时阻止你动不可逆的东西。",
        );
        if (foreignPending > 0) {
          lines.push(`（另有 ${foreignPending} 条来自其他会话的假设，已在面板可见，但不影响本会话的闸门。）`);
        }
        reminders.push({ form: "hypotheses", text: lines.join("\n") });
      }
    }

    // 3) 不可压缩约束 —— 每轮开头从磁盘重新读一次。
    // 事故对照：__rb_erase_augmented 两笔 store 的顺序约束被压缩吃掉，之后重复撞只读页两次。
    // 这条注入不依赖对话历史：模型丢掉的上下文，只要磁盘上还有约束，下一轮第一步就会重新出现。
    // 放在进度节拍之前，是因为它比"该汇报了"重要得多。
    if (step <= 2) {
      const key = `${turnKey}|pinned`;
      if (!injectedKeys.has(key)) {
        injectedKeys.add(key);
        try {
          // 只取本会话的「未覆盖条目」，别把别的会话的失败噪声塞进这里。
          // sessionIdOf 走到猜字段失败时返回空串 = 不过滤（保持原行为，不会更糟）。
          let pinnedSession = "";
          try {
            pinnedSession = sessionIdOf(payload) ?? "";
          } catch {
            pinnedSession = "";
          }
          const pinned = renderPinned(stateRoot, { sessionId: pinnedSession });
          if (pinned.count > 0) {
            const body = pinned.text.split("\n").slice(0, 6).join("\n");
            reminders.push({
              form: "pinned",
              text:
                `【不可压缩约束 ${pinned.total} 条（现列 ${pinned.count} 条）—— 上下文被压缩时这些不许丢】\n` +
                `${body}\n` +
                "这些是「删掉就重建不了」的内容：约束与顺序关系、数值/偏移/时序、原始错误。改动它们之前先想清楚。",
            });
          }
        } catch {
          /* 读不到就不注入，绝不因此让整个 turn 失败 */
        }
      }
    }

    // 4) L2 级操作还没留证据 —— 模块 2 的最后一环。
    // 「不可逆 / 与旧信念冲突 / 异常地好」这几种事做完，如果没有证据 ID，
    // 就跟没做过一样：三个月后没法回答「当时凭什么这么做」。
    // 不拦、不罚，只是每轮摆到眼前，直到补上。
    if (step <= 2) {
      const key = `${turnKey}|l2`;
      if (!injectedKeys.has(key)) {
        injectedKeys.add(key);
        try {
          const open = unresolvedL2(stateRoot, { limit: 4 });
          if (open.length > 0) {
            const lines = [`【L2 级操作 ${open.length} 条还没留证据 ID】`];
            for (const row of open) {
              // 读侧两个名字都认：新行是 levelReasons，旧归档行是 reasons。
              const reasons = row.levelReasons ?? row.reasons ?? [];
              lines.push(`- ${row.tool} [${row.outcome}] 判级原因：${reasons.join(",")}`);
            }
            lines.push(
              "补法二选一：autonomy_anchor 带 sourceCallId 落成锚点（附 evidence），" +
                "或在 autonomy_resolve 的 evidence 里写清这次的观测。" +
                "L2 不是「不许做」，是「做完必须能说清凭什么」。",
            );
            reminders.push({ form: "l2-evidence", text: lines.join("\n") });
          }
        } catch {
          /* ignore */
        }
      }
    }

    // 5) 进度节拍。
    try {
      const counts = peek(stateRoot);
      // 按配置精确执行，不再 Math.max(5, ...) 静默抬高（见 lib/core/driver.js tick 的同类修正）。
      const everyN = Math.max(1, Math.trunc(config.reportEvery || 0));
      if (config.reportEvery > 0 && counts.sinceReport >= everyN && objectives.length > 0) {
        const key = `${turnKey}|progress-${counts.count}`;
        if (!injectedKeys.has(key)) {
          injectedKeys.add(key);
          reminders.push({ form: "progress", text: progressPrompt(stateRoot) });
          markReported(stateRoot);
        }
      }
    } catch {
      /* ignore */
    }

    // 6) 自检发现必须处理的项目。
    // 放在最后是有意的：它抢不过"目标 / 未决假设 / L2 欠账"，只有真的出事（bad 级）才说话。
    // 为什么值得有这个通道：自检躺在 CLI 里，人不主动跑就等于不存在 —— 而它发现的那类问题
    // （137 条 L2 看着像灾难、实际只有 3 条真欠账）恰恰是"存量指标全好看、机制在骗自己"。
    if (step <= 2) {
      const key = `${turnKey}|audit`;
      if (!injectedKeys.has(key)) {
        injectedKeys.add(key);
        try {
          const text = auditReminder(selfAudit(stateRoot));
          if (text) reminders.push({ form: "self-audit", text });
        } catch {
          /* 自检崩了不该影响 turn */
        }
      }
    }

    if (reminders.length === 0) return decision;
    const limited = reminders.slice(0, Math.max(1, Math.trunc(config.maxInjectPerStep)));
    const messages = [...(decision.messages ?? [])];
    for (const reminder of limited) messages.push(pluginMessage(reminder.text, reminder.form));
    return { ...decision, kind: "enter", messages };
  }

  /* ------------------------------------------------------------ 能力增量 */
  try {
    ctx.on("tools/change", () => {
      try {
        const probe = probeToolRegistry(toolsService());
        const diff = diffCapabilities(stateRoot);
        if (diff.fresh.length > 0) {
          ctx.logger?.info?.(
            `[dsh-autonomy] 能力增量：新增 ${diff.fresh.length} 个工具（${diff.fresh.slice(0, 6).join(", ")}）` +
              (probe.ok ? "" : `｜注册表不可枚举：${probe.reason}`),
          );
        }
      } catch {
        /* 能力探测失败绝不影响工具注册 */
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-autonomy] 挂 tools/change 失败：${String(error)}`);
  }

  /* ------------------------------------------------------------ HTTP 面板数据 */
  try {
    ctx.inject(["webServer"], (wctx) => {
      try {
        const webServer = wctx.webServer;
        // 契约取自同机 dsh-zh-thinking/lib/api.js:158-173 —— 唯一一份「挂 HTTP 路由
        // 且真能工作」的实现：webServer.register({ kind: "exact", path, handler })，
        // 返回 disposer，整组包在 ctx.effect(fn, label) 里。
        // 初版写成 webServer.router.get(...)：webServer 上没有 router 属性，于是下一行
        // 静默 return —— 路由没挂、服务端零日志，浏览器面板 fetch 拿到 404「读取状态
        // 失败」。这是 F12。
        if (typeof webServer?.register !== "function") {
          ctx.logger?.warn?.(
            `[dsh-autonomy] webServer 上没有 register()，HTTP 面板不可用（拿到的键：${
              webServer && typeof webServer === "object" ? Object.keys(webServer).join(",") : "webServer 为空"
            }）`,
          );
          return;
        }

        // 快照逻辑整段搬到 lib/core/state.js：面板、CLI、工具三处必须给同一组数字。
        // 这里只保留「面板特有的排版」（HTML 页、badge 文案）。
        const buildState = () => buildStateOf(stateRoot, config);
        const stateFingerprint = (root) => {
          // 第 41 轮回归修复：PINNED.md / ANCHORS.generated.md 是 buildState() 自己写给压缩器的产物，
          // 不是输入。把它们算进指纹会让「聚合前/后」永远不相等，成功快照再也缓存不上。
          const GENERATED_INPUTS = new Set(["PINNED.md", "ANCHORS.generated.md"]);
          const parts = [];
          const record = (p, recursiveDir = false) => {
            try {
              const s = fs.statSync(p);
              if (s.isDirectory()) {
                // 目录本身只记「存在 + 输入文件名」，不记 mtime/ctime/ino：
                // 生成物落盘会改目录时间戳，但不会改变 buildState 的输入。
                const names = recursiveDir
                  ? fs.readdirSync(p).sort().filter((name) => !GENERATED_INPUTS.has(name))
                  : [];
                parts.push(p + ":d:" + names.join(","));
                if (recursiveDir) {
                  for (const name of names) record(path.join(p, name), true);
                }
                return;
              }
              parts.push(p + ":f:" + s.size + ":" + s.mtimeMs + ":" + s.ctimeMs + ":" + s.ino);
            } catch (error) {
              parts.push(p + ":missing:" + String(error?.code ?? error?.message ?? error));
            }
          };
          for (const name of Object.values(LAYOUT)) {
            const p = at(root, name);
            // anchors / kb 才是递归输入树；其余 LAYOUT 项是账本或配置文件。
            const recursiveDir = name === LAYOUT.anchors || name === LAYOUT.kb;
            record(p, recursiveDir);
            if (name.endsWith(".jsonl")) {
              const stem = name.slice(0, -".jsonl".length);
              record(path.join(root, name + ".archive.jsonl"));
              record(path.join(root, stem + ".archive.jsonl"));
            }
          }
          return parts.join("|");
        };

        // 冷聚合要扫会话/日志/锚点文件，实测可能十几秒；而面板每 5 秒轮询一次。
        // 所以把聚合挪到「后台定时刷新」，请求只读最近一份快照：
        //   ①第一次请求还没有快照时，当场算一次（这次慢，客户端显示「正在读取…」）；
        //   ②此后每 2 秒后台刷新一次，轮询不再阻塞在聚合上；
        //   ③连续 60 秒没有请求就停算 —— 没人看的面板不该一直烧 CPU。
        const STATE_REFRESH_MS = 2000;
        const STATE_IDLE_MS = 60000;
        let stateCache = null;
        let lastStateRequestAt = 0;
        let stateTicker = null;
        let stateInterval = STATE_REFRESH_MS;
        // C1「注册即清理」：ticker 是懒启动的，但清理器必须在 apply 时就登记。
        // 否则插件重载后，旧闭包会带着旧 stateRoot 每 2 秒继续聚合一次（ghost state），
        // 症状是重载后刷新频率翻倍、旧状态目录被继续写盘，而面板上看不出任何异常。
        let stateTickerDisposed = false;
        wctx.effect(() => () => {
          stateTickerDisposed = true;
          if (stateTicker) {
            clearTimeout(stateTicker);
            stateTicker = null;
          }
        });

        const computeState = () => {
          try {
            return buildState();
          } catch (error) {
            // 面板自己读不到数据时，也要把「读不到」这件事如实返回，不许给半份数据当全份。
            return {
              at: new Date().toISOString(),
              stateRoot,
              error: String(error?.message ?? error),
            };
          }
        };

        const refreshState = () => {
          // 第 41 轮：错误快照绝不缓存；聚合期间账本/分片/归档变过也不能缓存，
          // 否则 TTL 会把一次真失败盖成旧成功数字，或恢复后继续顶着旧 error。
          const before = stateFingerprint(stateRoot);
          const body = computeState();
          const after = stateFingerprint(stateRoot);
          if (!body.error && before === after) stateCache = { at: Date.now(), body, fingerprint: after };
          else stateCache = null;
          return body;
        };

        // 延后 3 秒再开始后台刷新：插件加载时别和宿主启动抢主线程。
        const startStateTicker = () => {
          // disposed 也要拦：清理时 stateTicker 被置 null，若之后又有请求进来，
          // 只判 stateTicker 就会把 ghost ticker 重新启动 —— 清理等于没做。
          if (stateTicker || stateTickerDisposed) return;
          const boot = setTimeout(() => {
            if (stateTickerDisposed) return;
            const tick = () => {
              if (stateTickerDisposed) return;
              if (Date.now() - lastStateRequestAt <= STATE_IDLE_MS) {
                const t0 = Date.now();
                refreshState();
                // 聚合越慢，间隔越宽：一次 5.7s 的聚合如果按 2s 间隔重排，
                // 就等于连跑不停，把事件循环占满 —— 面板的轮询会被自己的后台刷新饿死。
                stateInterval = Math.max(STATE_REFRESH_MS, (Date.now() - t0) * 2);
              }
              stateTicker = setTimeout(tick, stateInterval);
              stateTicker.unref?.();
            };
            tick();
          }, 3000);
          boot.unref?.();
          stateTicker = boot; // 占位：避免重复启动
        };

        const readState = () => {
          lastStateRequestAt = Date.now();
          startStateTicker();
          // 有快照就用快照（默认最多旧 2 秒）；没有就当场算一次，别让首屏一直空着。
          // DSH_AUTONOMY_STATE_TTL_MS=0 可以关掉复用——测试要验证「删了文件面板立刻改口」。
          // TTL 要比后台刷新间隔长一点（3s > 2s）：否则请求正好落在「刚过期、还没刷」的空档里，
          // 又退回「每次自己重算」。实测这个空档会让 2/3 的轮询变慢 30 倍。
          const ttl = Number(process.env.DSH_AUTONOMY_STATE_TTL_MS ?? STATE_REFRESH_MS + 1000);
          const fingerprint = stateFingerprint(stateRoot);
          if (stateCache && !stateCache.body.error && stateCache.fingerprint === fingerprint && Date.now() - stateCache.at < ttl) return stateCache.body;
          return refreshState();
        };

        // 路由前缀用插件自己的命名空间（与 dsh-zh-thinking 的 `/zh-thinking/api` 同构），
        // 不和宿主的 `/api/*` 抢路径。客户端 bundle 与 HTML 控制台都打这个前缀。
        const routes = [
          {
            path: `${HTTP_PREFIX}/state`,
            handler: async (req, res) => {
              sendJsonResponse(res, 200, readState());
            },
          },
          {
            // 只读控制台：纯 HTML + 原生 fetch，同源读上面那个端点。
            // 不依赖 client bundle，也不依赖 ctx.slots 的未核实契约（见 lib/panel.js）。
            path: `${HTTP_PREFIX}/panel`,
            handler: async (req, res) => {
              sendHtmlResponse(res, 200, panelHTML({ title: "小智控制台", version: readVersion() }));
            },
          },
        ];

        ctx.effect(() => {
          const disposers = [];
          for (const route of routes) {
            const dispose = webServer.register({
              kind: "exact",
              path: route.path,
              handler: async (req, res) => {
                try {
                  if (!sameOriginRequest(req)) {
                    sendJsonResponse(res, 403, { ok: false, error: "cross-origin" });
                    return;
                  }
                  await route.handler(req, res);
                } catch (error) {
                  sendJsonResponse(res, 500, { ok: false, error: String(error?.message ?? error) });
                }
              },
            });
            if (typeof dispose === "function") disposers.push(dispose);
            ctx.logger?.info?.(`[dsh-autonomy] 已挂路由 ${route.path}`);
          }
          return () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
                // 卸载期的异常不该阻止其它路由清理。
              }
            }
          };
        }, "dsh-autonomy: HTTP routes");
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-autonomy] HTTP 路由挂载失败：${String(error)}`);
      }
    });
  } catch {
    /* 面板是可选能力，没有 webServer 就不挂 */
  }

  ctx.logger?.info?.(`[dsh-autonomy] 已启用，状态目录 ${stateRoot}`);
}

// 2026-11-29 删掉 `export { stateRootOfPlugin }` + `function stateRootOfPlugin() { return PACKAGE_ROOT; }`：
// 零调用，而且名字骗人 —— 它返回的是**包根**目录，不是状态目录。
// 一个没人调却名字错的导出，比没有更糟：下一个人会以为它给了状态目录。
export { apply as default };
