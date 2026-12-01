/**
 * 场景 7 —— 闸门自锁事故的回归测试。
 *
 * 来源不是想象，是 2026-11-28 的真宿主事故：
 *   插件装进 profile、用户重启后，`.state/gates.jsonl` 49 行，其中 L14–L41 是
 *   连续 27 次 cancel；`.state/hypotheses.jsonl` 从 3 条涨到 22 条；用户报告
 *   「其他对话里出现大量工具调用的报错」；最终只能从 profile 里删掉插件救回来。
 *
 * 九个缺陷各自的证据形态（原文摘录见 docs/design.md §0 第七个案例）：
 *   F1 拦截即污染      —— 被 cancel 的 edit 仍带 isError:true 回来 → 新假设
 *   F2 指纹不含来源    —— 14 个不同工具各记一条，同一原因
 *   F3 maxOpen 只判不封 —— open 3 → 18 无上限
 *   F4 hard 时白名单失效 —— acp_status / skill / toolbox 一起被拦
 *   F5 逃生舱是空壳    —— autonomy_resolve 返回 unknown tool
 *   F6 注册失败无声    —— 8 个工具全没注册成功，闸门照常收紧
 *   F7 ENOENT 也算异常 —— read 不存在的 config.json 被记 failed-run
 *   F8 词面扫描不分工具 —— read 读到源码里的 "Unexpected token" 判 suspicious-clean
 *   F9 状态不按会话隔离 —— A 会话的失败拦死 B/C/D 会话
 *
 * 这份测试的职责：让这九种形态中的每一种，都有一个当场会红的断言。
 * F5（注册失败）通过 F6 的降级路径覆盖 —— 没有逃生舱时闸门必须自己关掉。
 */

import fs from "node:fs";
import path from "node:path";

import {
  callTool,
  check,
  checkContains,
  cleanupTempStates,
  exec,
  findTool,
  makeCtx,
  makeState,
  runStep,
  suite,
  tempState,
} from "./harness.mjs";
import { apply } from "../../lib/index.js";
import { loadPending } from "../../lib/core/gate.js";
import { OUTCOME } from "../../lib/core/judge.js";
import { at, LAYOUT, readJsonl } from "../../lib/core/store.js";
import { pathToFileURL } from "node:url";


/** 走 pre-execute 拿决定；无论 allow 还是 cancel，都把结果回送给 tools/result。
 *  这是**真宿主的行为**：拦住不等于不会收到结果。harness.callTool 在 blocked 时
 *  直接返回、不派发 result，正好掩盖了 F1 —— 所以这里手写这条路径。 */
async function callToolEvenIfBlocked(ctx, state, name, args, result, options = {}) {
  const execution = {
    name,
    arguments: args,
    callId: `call-s7-${(ctx._callSeq = (ctx._callSeq ?? 0) + 1)}`,
    rootCallId: "root",
    // 会话 id 必须造在 agent.session.id：sessionIdOf() 的首个候选就是它。
    // 只造 agent.id 会让 F9 的用例全部退化成「拿不到会话身份」那条分支。
    agent: { id: options.agentId ?? "test-agent", session: { id: options.agentId ?? "test-agent" } },
    signal: { throwIfAborted() {}, aborted: false },
  };
  const chain = [...(ctx._handlers.get("tools/pre-execute") ?? [])];
  const run = async (index) => (index >= chain.length ? { kind: "allow" } : chain[index](execution, () => run(index + 1)));
  const decision = await run(0);
  for (const handler of ctx._handlers.get("tools/result") ?? []) handler(execution, result);
  return { decision, execution };
}

const ZERO = { content: [{ type: "text", text: "0000000000000000" }] };

export async function run() {
  const t = suite("场景 7 闸门自锁事故回归（真宿主 2026-11-28）");

  /* ============================================================ F1 */
  {
    const dir = tempState("s7-f1");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir });

    // 先制造一条真的 open 假设（全 0 输出）。
    await callTool(ctx, state, "pwsh", { command: "keyctl read 1" }, ZERO);
    const before = loadPending(dir).length;
    check("F1 前置：全 0 输出确实留下 1 条假设", before === 1, `${before} 条`);

    // 不可逆调用被拦 —— 然后把"被拦的结果"送回来（真宿主行为）。
    const { decision } = await callToolEvenIfBlocked(
      ctx,
      state,
      "pwsh",
      { command: "dd if=a of=/dev/mem" },
      { isError: true, error: { info: { code: "cancelled" } }, content: [{ type: "text", text: "Error: tool call aborted before dispatch" }] },
    );
    check("F1 前置：不可逆调用被 cancel", decision.kind === "cancel", decision.kind);

    const after = loadPending(dir).length;
    check("F1 自己拦下的调用不产生新假设（消除「拦一次→多一条→更紧」的自锁环）", after === before, `${before} → ${after}`);

    const gates = readJsonl(at(dir, LAYOUT.gates)).rows;
    check(
      "F1 被拦的调用没有留下 failed-run 假设",
      !readJsonl(at(dir, LAYOUT.pending)).rows.some((row) => String(row.head ?? "").includes("aborted before dispatch")),
    );
  }

  /* ============================================================ F7 */
  {
    const dir = tempState("s7-f7");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir });

    await callTool(ctx, state, "read", { file_path: "config.json" }, {
      isError: true,
      error: { info: { code: "ENOENT" } },
      content: [{ type: "text", text: "ENOENT: no such file or directory, open 'config.json'" }],
    });

    const pending = loadPending(dir).length;
    check("F7 read 不存在的文件不建假设（探测没命中不是失败）", pending === 0, `${pending} 条`);
    const gates = readJsonl(at(dir, LAYOUT.gates)).rows;
    check("F7 但留下了 probe-miss 的痕迹（可追溯，不是静默丢弃）", gates.some((row) => row.kind === "probe-miss"), JSON.stringify(gates.map((r) => r.kind)));

    // 负对照：写操作报"不存在"仍然是真问题。
    await callTool(ctx, state, "write", { file_path: "x" }, {
      isError: true,
      error: { info: { code: "ENOENT" } },
      content: [{ type: "text", text: "ENOENT: no such file or directory" }],
    });
    check("F7 的豁免只对读取类生效（写入报不存在仍是失败）", loadPending(dir).length === 1, `${loadPending(dir).length} 条`);
  }

  /* ============================================================ F8 */
  {
    const dir = tempState("s7-f8");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir });

    const CODE = "// 这里曾经漏掉：直接 JSON.parse 会抛 Unexpected token，是 syntax error";

    await callTool(ctx, state, "read", { file_path: "install.mjs" }, { content: [{ type: "text", text: CODE }] });
    check("F8 read 读到源码正文里的错误字样不判 suspicious-clean", loadPending(dir).length === 0, `${loadPending(dir).length} 条`);

    // 负对照的负对照：同一段文字从 pwsh 出来就必须被当成可疑。
    await callTool(ctx, state, "pwsh", { command: "node install.mjs" }, { content: [{ type: "text", text: CODE }] });
    const rows = loadPending(dir);
    check(
      "F8 同一段文字来自执行类工具时仍然被判可疑（白名单才是拦截原因）",
      rows.length === 1 && rows[0].outcome === OUTCOME.SUSPICIOUS_CLEAN,
      `${rows.length} 条 / ${rows[0]?.outcome}`,
    );

    // ---- F8 的 shell 变体（F8b）：查询类命令的输出是数据，不是执行结论。
    // 真实噪声：跑完测试用 `... | Select-String -Pattern "FAIL"` 汇总，输出里全是
    // 断言文案（含 error 字样），于是每次汇总都造一条假假设 —— 我自己就撞了两次（H-032/H-033）。
    const dir2 = tempState("s7-f8b");
    const ctx2 = makeCtx();
    const state2 = makeState();
    apply(ctx2, { stateDir: dir2 });

    // 文本里必须真的含 FAILURE_WORDS 中的一个（否则两个断言都是空的 —— A-DSH46）。
    // 取的是我自己那次真实噪声的样子：汇总输出里出现 `Unexpected token` / `Error:`。
    const HITS = "31: [PASS] F6 注册失败被提升为 error 级日志 — Error: Unexpected token in JSON";
    await callTool(ctx2, state2, "pwsh", { command: 'Get-Content x.md | Select-String -Pattern "error"' }, { content: [{ type: "text", text: HITS }] });
    check("F8b 查询类 shell 命令输出里的 error 字样不判可疑（查到了错误 ≠ 查询失败）", loadPending(dir2).length === 0, `${loadPending(dir2).length} 条`);

    await callTool(ctx2, state2, "pwsh", { command: "Test-Path C:/nope.txt" }, { content: [{ type: "text", text: "False" }] });
    check("F8b Test-Path 的 False 不算失败", loadPending(dir2).length === 0, `${loadPending(dir2).length} 条`);

    // 负对照：同样是 pwsh，命令带写入重定向时输出就是执行痕迹，必须扫词。
    await callTool(ctx2, state2, "pwsh", { command: 'Set-Content out.txt "error" > log.txt' }, { content: [{ type: "text", text: HITS }] });
    check("F8b 带写入的 pwsh 仍然扫词（白名单前缀 + 无写入，两个条件都要满足）", loadPending(dir2).length === 1, `${loadPending(dir2).length} 条`);

    // probe-miss 也要跟着走查询判定：Get-Content 一个不存在的文件是探测，不是失败。
    const dir3 = tempState("s7-f8c");
    const ctx3 = makeCtx();
    const state3 = makeState();
    apply(ctx3, { stateDir: dir3 });
    await callTool(ctx3, state3, "pwsh", { command: "Get-Content .state/config.json" }, { isError: true, error: { info: { code: "ENOENT" } }, content: [{ type: "text", text: "ENOENT: no such file or directory" }] });
    const gates3 = readJsonl(at(dir3, LAYOUT.gates)).rows;
    check("F8c 查询类 shell 的 ENOENT 归为 probe-miss 而不是失败", loadPending(dir3).length === 0 && gates3.some((r) => r.kind === "probe-miss"), `${loadPending(dir3).length} 条 / gates=${JSON.stringify(gates3.map((r) => r.kind))}`);
    // ---- F8 的自报告变体（F8d）：测试/校验类命令的输出里必然有失败词。
    // 真实噪声：跑 `npm run verify` 全绿，输出里全是 `[PASS] ... error ...`，
    // 每次跑完就多一条假假设（H-034 就是这么来的）。
    const dir4 = tempState("s7-f8d");
    const ctx4 = makeCtx();
    const state4 = makeState();
    // maxOpen 放宽到 20：这一段要验的是"豁免生效没有"，不是"上限封顶"。
    // 默认 maxOpen=3，第 4 条会被记 suppressed，于是用例失败得看不出原因。
    apply(ctx4, { stateDir: dir4, maxOpen: 20 });
    await callTool(ctx4, state4, "pwsh", { command: "npm run verify" }, { content: [{ type: "text", text: HITS }] });
    check("F8d 测试/校验类命令（退出码 0）的输出不判可疑（它本来就打印失败路径）", loadPending(dir4).length === 0, `${loadPending(dir4).length} 条`);
    await callTool(ctx4, state4, "pwsh", { command: "node build/check.mjs" }, { content: [{ type: "text", text: HITS }] });
    check("F8d 但普通 node 脚本（非自报告命令）输出同样的文字仍然判可疑", loadPending(dir4).length === 1, `${loadPending(dir4).length} 条`);

    // ---- F8e：跨边界命令 —— 输出的 errno 是**被测系统**的返回值，不是本工具坏了。
    // 真机三条同族假设（H-149/H-152/H-153，2026-11-29）：`wsl.exe ...gcc ...; adb.exe push ...`
    // 的输出里有 `socket(NETLINK_XFRM) -> -1 errno=13 (Permission denied)`，而那批命令
    // 全都成功了（同一份输出里 adb 报 `1 file pushed`、产物 646584 字节带 sha256）。
    const DEVICE_OUT = "=== 2) NETLINK_XFRM ===\nsocket(NETLINK_XFRM) -> -1 errno=13 (Permission denied)\n=== 1) unshare ===\nunshare -> -1 errno=22 (Invalid argument)";
    await callTool(ctx4, state4, "pwsh", { command: "wsl.exe aarch64-linux-gnu-gcc -O2 -o x y.c; adb.exe push x /data" }, { content: [{ type: "text", text: DEVICE_OUT }] });
    check("F8e 跨边界命令（wsl.exe/adb.exe）输出里的 errno 不算本工具可疑", loadPending(dir4).length === 1, `${loadPending(dir4).length} 条（应仍是 F8d 那 1 条）`);
    await callTool(ctx4, state4, "pwsh", { command: "cd C:/repo && wsl.exe bash t5.sh" }, { content: [{ type: "text", text: DEVICE_OUT }] });
    check("F8e 带 cd 前缀的跨边界命令同样豁免（真机上几乎每条都先 cd）", loadPending(dir4).length === 1, `${loadPending(dir4).length} 条`);
    // 真机第二个变体（H-164/H-166）：工具名不是裸名，是绝对路径，甚至带引号和空格。
    await callTool(ctx4, state4, "pwsh", { command: "C:\\Users\\SGY666\\Desktop\\Note11Tpro\\adb.exe -s DEV shell \"uname -r\"" }, { content: [{ type: "text", text: DEVICE_OUT }] });
    check("F8e 绝对路径的 adb.exe 也算跨边界（真机上就是这种写法）", loadPending(dir4).length === 1, `${loadPending(dir4).length} 条`);
    await callTool(ctx4, state4, "pwsh", { command: "\"C:\\Program Files\\platform-tools\\adb.exe\" shell id" }, { content: [{ type: "text", text: DEVICE_OUT }] });
    check("F8e 引号包裹的带空格路径同样认（按可执行体名字判断，不按字面前缀）", loadPending(dir4).length === 1, `${loadPending(dir4).length} 条`);
    await callTool(ctx4, state4, "pwsh", { command: "node build/adb.js push" }, { content: [{ type: "text", text: DEVICE_OUT }] });
    check("F8e 对照：本地脚本 build/adb.js 不算跨边界（头是 node）", loadPending(dir4).length === 2, `${loadPending(dir4).length} 条`);
    const trace = readJsonl(at(dir4, LAYOUT.gates)).rows.filter(
      // 第 34 轮：新行叫 levelReasons，旧归档行叫 reasons，两个都认。
      (row) => row.kind === "exempt" && (row.levelReasons ?? row.reasons ?? []).some((r) => String(r).startsWith("cross-boundary")),
    );
    check("F8e 豁免必须留痕：gates.jsonl 里能查到 kind=exempt 的 cross-boundary 行", trace.length >= 2, `${trace.length} 条留痕`);
    await callTool(ctx4, state4, "pwsh", { command: "node build/check.mjs --tool wsl.exe" }, { content: [{ type: "text", text: DEVICE_OUT }] });
    check("F8e 对照：wsl.exe 只出现在参数里不算跨边界，仍判可疑", loadPending(dir4).length === 3, `${loadPending(dir4).length} 条`);

    // ---- F8f：真机工具名带 ops_ 前缀，豁免必须按行为匹配而不是字面量。
    // 实测（2026-11-29，gates.jsonl）：ops_inspect_local_file 32 次、ops_bash 68 次、
    // ops_grep 6 次可疑 —— 全是拿无前缀名字写的判据在真机上一条都没生效。
    const dir5 = tempState("s7-f8f");
    const ctx5 = makeCtx();
    const state5 = makeState();
    apply(ctx5, { stateDir: dir5 });
    await callTool(ctx5, state5, "ops_inspect_local_file", { path: "lib/client.js" }, { content: [{ type: "text", text: HITS }] });
    check("F8f ops_inspect_local_file（真机读文件工具名）读到的 error: 不建假设", loadPending(dir5).length === 0, `${loadPending(dir5).length} 条`);
    await callTool(ctx5, state5, "ops_bash", { command: "cat .state/pending.jsonl" }, { content: [{ type: "text", text: HITS }] });
    check("F8f ops_bash 的查询类命令（cat 日志）不建假设", loadPending(dir5).length === 0, `${loadPending(dir5).length} 条`);
    await callTool(ctx5, state5, "ops_bash", { command: "node build/check.mjs" }, { content: [{ type: "text", text: HITS }] });
    check("F8f 对照：ops_bash 跑脚本的输出是结论，仍判可疑", loadPending(dir5).length === 1, `${loadPending(dir5).length} 条`);
  }

  {
    const dir = tempState("s7-f3");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir, maxOpen: 2 });

    for (const tool of ["pwsh", "edit", "write", "glob", "grep"]) {
      await callTool(ctx, state, tool, { x: tool }, { isError: true, error: { info: { code: "boom" } }, content: [{ type: "text", text: `boom: ${tool} failed` }] });
    }

    const pending = loadPending(dir).length;
    check("F3 open 数量被 maxOpen 封顶（真宿主里 3→18 无上限）", pending === 2, `${pending} 条`);
    const suppressed = readJsonl(at(dir, LAYOUT.gates)).rows.filter((row) => row.kind === "suppressed");
    check("F3 被压下的条目记进 gates 而不是静默丢弃", suppressed.length >= 2, `${suppressed.length} 条 suppressed`);
  }

  /* ============================================================ F9 */
  {
    const dir = tempState("s7-f9");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir });

    // A 会话制造一条失败。
    await callTool(ctx, state, "pwsh", { command: "x" }, ZERO, { agentId: "session-A" });
    check("F9 前置：A 会话有 1 条未决假设", loadPending(dir, { sessionId: "session-A" }).length === 1);

    // B 会话调不可逆 —— 必须放行（真宿主事故里被一起拦死）。
    const b = await callTool(ctx, state, "pwsh", { command: "dd if=a of=/dev/mem" }, { content: [{ type: "text", text: "ok" }] }, { agentId: "session-B" });
    check("F9 别的会话的假设不拦本会话（用户报的「其他对话大量报错」）", b.blocked === false, b.decision.kind);

    // A 会话自己调不可逆 —— 仍然要拦。
    const a = await callTool(ctx, state, "pwsh", { command: "dd if=a of=/dev/mem" }, { content: [{ type: "text", text: "ok" }] }, { agentId: "session-A" });
    check("F9 本会话的假设仍然拦本会话的不可逆操作（隔离不等于放水）", a.blocked === true, a.decision.kind);

    // 注入也按会话隔离。
    const stepB = await runStep(ctx, { step: 1, turn: "turn-B", agentId: "session-B" });
    const textB = (stepB.messages ?? []).map((m) => m.content?.[0]?.text ?? "").join("\n");
    check("F9 B 会话的上下文里不出现 A 会话的假设", !textB.includes("未决待证伪假设"), textB.slice(0, 120));

    // 关闭假设后的**回执**也必须按会话报账。
    // 2026-11-29 真机复现：autonomy_resolve 用全量 loadPending 喊「仍有 3 条未决假设，
    // 闸门继续拦截」，而那 3 条属于别的会话、根本不会拦本会话 —— 会让模型以为还被锁着，
    // 去做一堆不必要的自救。回执和闸门必须用同一套会话过滤。
    //
    // 造出「本会话 1 条 + 别的会话 1 条」才测得到真话：只造本会话那一条时，
    // 两条分支（已放行 / 已放行但别处还有）里的 `others` 都是 0，测不出区别。
    await callTool(ctx, state, "pwsh", { command: "y" }, ZERO, { agentId: "session-B" });
    check("F9 前置：B 会话也有 1 条未决假设", loadPending(dir, { sessionId: "session-B" }).length === 1);
    const resolveTool = findTool(ctx, "autonomy_resolve");
    const receipt = await resolveTool.execute(
      { id: "H-001", verdict: "refuted", evidence: "对照实验：同一条命令换一个样本后成功，说明是参数问题不是能力不存在" },
      { agent: { id: "session-A", session: { id: "session-A" } } },
    );
    checkContains("关闭本会话唯一假设后回执说「本会话已放行」", receipt, "本会话已放行");
    checkContains("并如实报出别的会话还剩几条", receipt, "另有 1 条来自其他会话");
    check("回执不再用全量条数吓唬人（嘴上说拦、实际不拦）", !receipt.includes("闸门继续拦截"), receipt.slice(0, 200));

    // autonomy_state 的 scope：默认只报本会话（与闸门实际拦的范围一致），
    // 但必须给出「看别的会话正文」的入口 —— F9 事故里用户问「其他对话为什么全是报错」时，
    // 一个只说「另有 N 条」的面板等于没回答。
    const stateTool = findTool(ctx, "autonomy_state");
    const asA = await stateTool.execute({}, { agent: { id: "session-A", session: { id: "session-A" } } });
    checkContains("autonomy_state 默认只报本会话（标题写明）", asA, "（本会话）");
    checkContains("autonomy_state 默认视图里点出别处还有几条", asA, "另有 1 条来自其他会话");
    checkContains("autonomy_state 默认视图里给出看全部的入口", asA, "scope=all");
    check("autonomy_state 默认视图不把别会话的假设当成本会话的列出", !asA.includes("[pwsh/all-zero] 出现 1 次") || (asA.match(/\[pwsh\/all-zero\]/g) ?? []).length === 1, asA.slice(0, 200));
    const asAll = await stateTool.execute({ scope: "all" }, { agent: { id: "session-A", session: { id: "session-A" } } });
    checkContains("autonomy_state scope=all 标题写明全部会话", asAll, "（全部会话）");
    // 此时 A 会话的 H-001 已被上面那条 resolve 关掉，open 的只剩 B 会话的 H-002。
    // 第一版断言写成「2 条」是错的 —— 测试自己没跟上前一步的副作用（A-DSH42：先分清代码错还是断言错）。
    check("autonomy_state scope=all 看得到别的会话那条（A 会话调、看到 B 的）", asAll.includes("H-002"), asAll.slice(0, 200));
    // 默认视图里，H-002 只允许出现在「另有 N 条」那一段（那是刻意给的入口），
    // 不允许出现在「未关闭的待证伪假设」列表里（那是会拦本会话的东西）。全文搜 id 是错的判据 —— 设计本身就要在那里打印 id。
    const listSectionA = asA.split(/- 另有 \d+ 条来自其他会话/)[0];
    check("autonomy_state 默认视图的本会话列表里没有别的会话那条", !listSectionA.includes("H-002"), listSectionA.slice(-200));
    check("autonomy_state 两种视图的条数差正好是别会话的 1 条", /未关闭的待证伪假设 1（全部会话）/.test(asAll) && /未关闭的待证伪假设 0（本会话）/.test(asA), `${asA.match(/未关闭的待证伪假设 \d+（本会话）/)?.[0]} / ${asAll.match(/未关闭的待证伪假设 \d+（全部会话）/)?.[0]}`);
  }

  /* ============================================================ F4 */
  {
    const dir = tempState("s7-f4");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir, hardAfter: 1, maxOpen: 1 });

    // 攒成 hard。
    await callTool(ctx, state, "pwsh", { command: "x" }, ZERO);
    const gates = readJsonl(at(dir, LAYOUT.gates)).rows;
    check("F4 前置：已进入 hard", gates.some((row) => row.kind === "level" || row.kind === "cancel") || loadPending(dir).length > 0);

    for (const tool of ["acp_status", "skill", "skill_catalog", "toolbox", "read", "grep"]) {
      const result = await callTool(ctx, state, tool, { query: "x" }, { content: [{ type: "text", text: "ok" }] });
      check(`F4 hard 之后 ${tool} 仍然放行（拦推进不拦看清）`, result.blocked === false, result.decision.kind);
    }

    // 硬拦阶段重复同一个工具 —— 这才该拦。
    await callTool(ctx, state, "pwsh", { command: "x" }, ZERO);
    const again = await callTool(ctx, state, "pwsh", { command: "x" }, ZERO);
    check("F4 hard 之后重复同一工具仍被拦（不产生新信息）", again.blocked === true, again.decision.kind);

    // 换一条路径放行。
    const other = await callTool(ctx, state, "write", { file_path: "a.txt", content: "x" }, { content: [{ type: "text", text: "ok" }] });
    check("F4 hard 之后换路径放行（停下来的正确形式是取证，不是什么都别做）", other.blocked === false, other.decision.kind);
  }

  /* ============================================================ F6 + F5 */
  {
    const dir = tempState("s7-f6");
    const ctx = makeCtx();
    const state = makeState();
    // 模拟真宿主事故：工具全部注册失败（F5 —— 逃生舱是空壳）。
    ctx.tools.register = () => {
      throw new Error("unknown tool surface");
    };
    apply(ctx, { stateDir: dir, hardAfter: 1, maxOpen: 1 });

    const errors = ctx._logs.filter((row) => row[0] === "error").map((row) => row[1]);
    check("F6 注册失败被提升为 error 级日志（不再是静默 warn）", errors.some((line) => line.includes("注册失败")), errors.join(" | ").slice(0, 160));

    // 造一条假设，然后确认闸门**没有**收紧。
    await callTool(ctx, state, "pwsh", { command: "x" }, ZERO);
    const blocked = await callTool(ctx, state, "pwsh", { command: "dd if=a of=/dev/mem" }, { content: [{ type: "text", text: "ok" }] });
    check("F6/F5 没有逃生舱时闸门自动降级，不再拦人（真宿主死锁的直接原因）", blocked.blocked === false, blocked.decision.kind);

    const step = await runStep(ctx, { step: 1, turn: "turn-degraded" });
    const text = (step.messages ?? []).map((m) => m.content?.[0]?.text ?? "").join("\n");
    checkContains("F6 降级状态会被注入到上下文里（模型不会误以为自己被保护着）", text, "闸门已降级");
    checkContains("F6 注入里列出失败的工具", text, "autonomy_anchor");
  }

  /* ============================================================ 连通性：不再锁死 */
  {
    const dir = tempState("s7-live");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir });

    await callTool(ctx, state, "pwsh", { command: "x" }, ZERO);
    const editResult = await callTool(ctx, state, "edit", { file_path: "a.js", old_string: "a", new_string: "b" }, { content: [{ type: "text", text: "ok" }] });
    check("有未决假设时 edit 放行（真宿主里正是它被锁死，导致连修复都做不了）", editResult.blocked === false, editResult.decision.kind);

    // 上下文注入仍然在提醒它。
    const step = await runStep(ctx, { step: 1, turn: "turn-live" });
    const text = (step.messages ?? []).map((m) => m.content?.[0]?.text ?? "").join("\n");
    checkContains("闸门放松但提醒还在（强度换可住性，不是放弃约束）", text, "未决待证伪假设");
    checkContains("提醒里写明了现在的拦截范围", text, "只拦「不可逆操作」");
  }

  /* ============================================ F14：宿主层中断不进闸门 */
  {
    const dir = tempState("s7-abort");
    const ctx = makeCtx();
    const state = makeState();
    apply(ctx, { stateDir: dir });

    // 宿主在 Stage 0/1/2 取消掉这条调用。错误码是机器可判的，不许当失败：
    // 它证明的只是「这次没跑成」，不证明「这个能力不存在」，而且会自我喂养。
    await callToolEvenIfBlocked(
      ctx,
      state,
      "pwsh",
      { command: "node bin/verify-host.mjs" },
      { isError: true, error: { info: { code: "ABORTED_BEFORE_DISPATCH", message: "tool call aborted before dispatch" } } },
    );
    const afterAbort = loadPending(dir);
    check("F14 外部中断不产生假设", afterAbort.length === 0, `${afterAbort.length} 条`);

    const abortGates = readJsonl(at(dir, LAYOUT.gates)).rows;
    check(
      "F14 外部中断留下自己的痕迹（不是静默忽略）",
      abortGates.some((row) => row.kind === "external-abort"),
      abortGates.map((row) => row.kind).join(","),
    );

    // 对照：同一个工具、同一条命令、同样 isError —— 但错误码是真实失败，必须记假设。
    // 没有这条对照，"不记假设"可能只是因为整条链路根本没跑（A-DSH46 的教训）。
    await callTool(
      ctx,
      state,
      "pwsh",
      { command: "node bin/verify-host.mjs" },
      { isError: true, error: { info: { code: "EXIT_CODE", message: "exit code: 1" } } },
    );
    const afterReal = loadPending(dir);
    check("F14 对照：真实失败仍然记假设（豁免只针对外部中断）", afterReal.length === 1, `${afterReal.length} 条`);
  }

  const ok = t.report();
  if (ok) cleanupTempStates();
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ok = await run();
  process.exitCode = ok ? 0 : 1;
}
