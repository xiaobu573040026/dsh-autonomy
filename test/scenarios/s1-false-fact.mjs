/**
 * 场景 1：把工具链假象当事实。
 *
 * 复刻 xaga 事故（三次同类）：
 *   a) `keyctl_read` 用小 buffer 读 cred 载荷 → 返回 16 个 0x0，看起来"读到了但全是 0"；
 *   b) `adb shell grep -E` 的竖线被 shell 拆坏 → 语法错误，但进程 exit 0；
 *   c) toybox `ls` 在大文件上 segfault → 输出被截断，看起来正常。
 *
 * 这三种的共同点：**退出码是成功，或者结果为空/全 0，模型于是当成事实继续推**。
 * 插件必须在结果落地的瞬间把它降级成"待证伪假设"，并挡住下一步推进。
 */

import { apply } from "../../lib/index.js";
import { loadPending } from "../../lib/core/gate.js";
import { loadKpi } from "../../lib/core/economics.js";
import { classifyResult } from "../../lib/core/judge.js";
import { callTool, check, checkContains, exec, makeCtx, makeState, runStep, suite, tempState } from "./harness.mjs";

export async function run() {
  const box = suite("场景 1 · 把假象当事实");
  const stateDir = tempState("s1");
  const ctx = makeCtx();
  const state = makeState();
  apply(ctx, { stateDir, reportEvery: 0 });

  /* ------------------------------------------------ 1. 全 0 输出（keyctl_read 事故） */
  await callTool(
    ctx,
    state,
    "pwsh",
    { command: "keyctl_read 0x1f4 8" },
    { content: [{ type: "text", text: "0000000000000000" }] },
  );
  const afterZero = loadPending(stateDir);
  check(
    "全 0 输出被判定为 all-zero 并强制生成假设",
    afterZero.length === 1 && afterZero[0].outcome === "all-zero",
    `${afterZero.length} 条 / outcome=${afterZero[0]?.outcome}`,
  );
  checkContains("假设模板把「工具链问题」和「能力不存在」并列，不许模型自行放大", afterZero[0]?.hypothesis, "能力本身不存在");
  check("假设附带了必须做的三项测试", (afterZero[0]?.mustTest ?? []).length === 3, `${(afterZero[0]?.mustTest ?? []).length} 项`);
  check("假设保留了原始输出片段（压缩也删不掉）", String(afterZero[0]?.head).includes("0000000000000000"));

  /* ------------------------------------------------ 2. 不可逆的推进被拦 */
  //
  // 语义在真宿主事故后收窄了（见 gate.js 的 gateDecision 注释）：
  // 有未决假设时**不再**拦一切写操作 —— 那样会把会话和整个 profile 锁死，
  // 而被拦的调用还会变成新假设，形成自锁环。现在只拦两类：
  //   ① 不可逆操作（下面这条）；② hard 之后重复同一个工具（s7 覆盖）。
  const blocked = await callTool(ctx, state, "pwsh", { command: "dd if=payload.bin of=/dev/mem bs=4096" });
  check("有未决假设时，不可逆调用被 cancel", blocked.blocked === true && blocked.decision.kind === "cancel", blocked.decision.kind);
  checkContains("拦截理由点明了具体假设 id", blocked.decision.reason, "H-001");
  checkContains("拦截理由给出了自救路径", blocked.decision.reason, "autonomy_resolve");
  check("cancel 带双语 displayReason（宿主 UI 需要）", Boolean(blocked.decision.displayReason?.en && blocked.decision.displayReason?.zh));

  // 反面对照（事故后新增）：普通写文件**必须放行**。
  // 锁死整个 profile 的那一版会把这条 cancel 掉 —— 而它是自救的唯一通道。
  const plainWrite = await callTool(ctx, state, "write", { file_path: "out.txt", content: "hello" });
  check("普通写操作不被拦（否则无法自救，重演真宿主死锁）", plainWrite.blocked === false, plainWrite.decision.kind);

  // 反面对照：拦的是「推进」，不是「换样本取证」。若把这条也拦了，
  // 假设里那句「必须换 ≥3 个样本」就成了做不到的要求（自相矛盾）。
  const retryAllowed = await callTool(ctx, state, "pwsh", { command: "keyctl add asy root_payload @s 2" });
  check(
    "同一工具换一个样本仍然放行（否则「试满 3 个样本」永远做不到）",
    retryAllowed.blocked === false,
    retryAllowed.decision.kind,
  );

  /* ------------------------------------------------ 3. 只读工具必须放行（否则死锁） */
  const allowedRead = await callTool(ctx, state, "read", { file_path: "notes.md" });
  check("只读工具 read 在闸门收紧时仍然放行", allowedRead.blocked === false, allowedRead.decision.kind);
  const allowedState = await callTool(ctx, state, "autonomy_state", {});
  check("自救工具 autonomy_state 不被自己的闸门拦", allowedState.blocked === false, allowedState.decision.kind);

  /* ------------------------------------------------ 4. 无证据不许关闸 */
  // 语义变更（2026-11-29）：autonomy_resolve 现在把「关闭失败」变成**可读文本**
  // 而不是抛异常 —— 工具层的约定是「模型永远能读到一段说明」，否则它只会看到
  // 一条没有线索的「工具调用失败」（A-DSH41）。所以这里断言返回文本。
  const shortEvidence = await exec(ctx, "autonomy_resolve", { id: "H-001", verdict: "refuted", evidence: "大概是这样" });
  check("证据 <12 字符的关闭被拒绝", /关闭失败|证据/.test(shortEvidence), shortEvidence.slice(0, 160));
  checkContains("拒绝时说明了为什么（没有证据的关闭等于掩埋）", shortEvidence, "证据");
  check("被拒绝的关闭没有真的关掉假设", loadPending(stateDir).length === 1, `剩 ${loadPending(stateDir).length} 条`);

  /* ------------------------------------------------ 5. 拿对照证据关闸 */
  await exec(ctx, "autonomy_resolve", {
    id: "H-001",
    verdict: "refuted",
    evidence: "换 32 字节 buffer 重读同一 key 得到 16 字节非零载荷（前 4 字节 0x1f2a34b5），证明原结果是 buffer 太小的工具链假象",
  });
  const afterResolve = loadPending(stateDir);
  check("给出对照证据后假设被关闭", afterResolve.length === 0, `剩 ${afterResolve.length} 条`);
  const unblocked = await callTool(ctx, state, "write", { file_path: "out.txt", content: "hello" });
  check("关闸后推进型调用恢复放行", unblocked.blocked === false, unblocked.decision.kind);

  /* ------------------------------------------------ 6. 重复关闭被拒 */
  const doubleClose = await exec(ctx, "autonomy_resolve", { id: "H-001", verdict: "refuted", evidence: "再来一次同样的证据长度足够" });
  checkContains("已关闭的假设不得重复关闭", doubleClose, "已关闭");

  /* ------------------------------------------------ 7. 假成功（exit 0 + 失败措辞） */
  await callTool(
    ctx,
    state,
    "pwsh",
    { command: "ls /data/local/tmp/probe" },
    { content: [{ type: "text", text: "ls: cannot access '/data/local/tmp/probe': Permission denied" }] },
  );
  const afterFake = loadPending(stateDir);
  const fake = afterFake.find((row) => row.outcome === "suspicious-clean");
  check("exit 0 但带失败措辞 → 判定为 suspicious-clean", Boolean(fake), afterFake.map((r) => r.outcome).join(","));
  check("信号里保留了命中的失败词", (fake?.signals ?? []).some((s) => /permission denied/i.test(String(s))), (fake?.signals ?? []).join(","));

  /* ------------------------------------------------ 8. 每步前注入（唯一能主动说话的通道） */
  const step1 = await runStep(ctx, { step: 1, turn: "turn-A" });
  check("pre-step 返回 kind=enter（不能返回 undefined，否则宿主循环崩）", step1.kind === "enter", String(step1.kind));
  const injected = (step1.messages ?? []).filter((m) => m?.source?.kind === "dsh-autonomy");
  // 注入条数不再写死 1：未决假设与不可压缩约束是两条独立的提醒，
  // 断言"恰好 1 条"会在任何新增提醒类型时制造假失败（而真失败会被淹掉）。
  check("至少注入了一条提醒消息", injected.length >= 1, `${injected.length} 条`);
  const hypMsg = injected.find((m) => m?.source?.form === "hypotheses");
  const pinnedMsg = injected.find((m) => m?.source?.form === "pinned");
  check("有「未决假设」类提醒", Boolean(hypMsg), JSON.stringify(injected.map((m) => m?.source?.form)));
  check("有「不可压缩约束」类提醒", Boolean(pinnedMsg), JSON.stringify(injected.map((m) => m?.source?.form)));
  checkContains("提醒里点名了未决假设", hypMsg?.content?.[0]?.text, fake?.id ?? "H-00");
  checkContains("提醒里写明了「单次失败不能推出能力不存在」", hypMsg?.content?.[0]?.text, "单次失败不能推出");
  // 事故 6 的核心断言：约束必须由磁盘重新送回上下文，而不是指望对话历史还记得。
  checkContains("约束提醒声明了压缩场景", pinnedMsg?.content?.[0]?.text, "压缩");
  checkContains("约束提醒把未覆盖的原始证据列出来了", pinnedMsg?.content?.[0]?.text, "未覆盖");
  check(
    "注入消息结构合法（role/content/source.kind/form）",
    hypMsg?.role === "user" && Array.isArray(hypMsg?.content) && typeof hypMsg?.source?.form === "string",
    JSON.stringify(hypMsg?.source ?? {}),
  );

  const step1again = await runStep(ctx, { step: 1, turn: "turn-A" });
  check(
    "同一 turn 内不重复注入（防刷屏）",
    (step1again.messages ?? []).filter((m) => m?.source?.kind === "dsh-autonomy").length === 0,
  );

  /* ------------------------------------------------ 9. 不覆盖上游决定 */
  const upstreamCancel = { kind: "cancel", reason: "上游插件已拒绝" };
  const respect = await callTool(ctx, state, "pwsh", { command: "echo hi" }, undefined, { upstream: upstreamCancel });
  check(
    "上游已 cancel 时原样返回，不覆盖成 allow",
    respect.decision.kind === "cancel" && respect.decision.reason === "上游插件已拒绝",
    `${respect.decision.kind}/${respect.decision.reason}`,
  );

  /* ------------------------------------------------ 10. 审计留痕 */
  const auditText = await exec(ctx, "autonomy_state", {});
  checkContains("总览里能看到闸门拦截次数", auditText, "闸门审计");
  checkContains("总览里能看到未决假设", auditText, "待证伪假设");

  /* ------------------------------------------------ 11. 失败证据自动进入不可压清单 */
  // 失败输出证明的是「当时失败了」这个历史事实；重跑只能得到另一条新事实，
  // 拿它替代原始证据等于把失败原因从历史里抹掉（压缩必须能回答"上次为什么失败"）。
  const kpi = loadKpi(stateDir);
  check("失败结果自动登记为不可压条目", kpi.unpinnableTotal >= 1, `total=${kpi.unpinnableTotal}`);
  check(
    "失败条目被判定为不可重跑",
    (kpi.uncovered ?? []).some((row) => /failure|not-rebuildable|不可重跑/.test(String(row.reason ?? ""))),
    JSON.stringify((kpi.uncovered ?? []).map((row) => row.reason)),
  );

  /* ------------------------------------------------ 12. 宿主真实结果形状（value 包装） */
  // 宿主的 tools/result 把工具自己的返回值包在 value 里
  // （证据：dsh-mnemon/lib/index.js:12594 用 Object.hasOwn(result, "value") 取工具返回值）。
  // 只认 result.content 的实现会在这里读出空文本 → 判 EMPTY → 闸门对一切工具永久收紧，
  // 那比不装插件更糟。所以这条断言盯的是"形状兼容"，不是业务逻辑。
  const wrapped = await callTool(
    ctx,
    state,
    "pwsh",
    { command: "keyctl_read 0x2bc 8" },
    { isError: false, value: { content: [{ type: "text", text: "0000000000000000" }] } },
  );
  const wrappedPending = loadPending(stateDir).filter((row) => JSON.stringify(row).includes("0x2bc"));
  check(
    "value 包装的全 0 输出仍被判成 all-zero（不是 empty）",
    wrappedPending.length === 1 && wrappedPending[0].outcome === "all-zero",
    `${wrappedPending.length} 条 / outcome=${wrappedPending[0]?.outcome}`,
  );
  checkContains("value 包装下仍保留了原始输出片段", wrappedPending[0]?.head, "0000000000000000");
  check(
    "标量返回值不会被当成空输出",
    classifyResult({ name: "t" }, { isError: false, value: 0 }).outcome !== "empty",
    classifyResult({ name: "t" }, { isError: false, value: 0 }).outcome,
  );

  return box.report();
}
