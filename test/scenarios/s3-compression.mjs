/**
 * 场景 3：压缩把核心约束压丢。
 *
 * 复刻 xaga 事故：`__rb_erase_augmented` 的两笔 store 存在**顺序约束**，
 * 上下文压缩时被当成冗长反汇编压掉，后面重复撞了两次只读页崩溃。
 *
 * 插件的立场：它不删上下文（那是压缩器的活），它做的是
 *  1. 判定一条结果能不能被压（含数值/偏移/约束/失败原因的一律不能）；
 *  2. 把「不能压」写成一份可被压缩器读到的清单（PINNED.md + systemPrompt 段）；
 *  3. 检查模型有没有把不可压的东西真的落成锚点 —— 没落就是保真度漏洞，点名。
 * KPI 因此是**结论保真度**，不是 token 用量。
 */

import { apply } from "../../lib/index.js";
import { LAYOUT, at, readJsonl } from "../../lib/core/store.js";
import { computeKpi, decideCompression, loadKpi } from "../../lib/core/economics.js";
import { callTool, check, checkContains, exec, makeCtx, suite, tempState } from "./harness.mjs";
import fs from "node:fs";

const RBTREE_CONSTRAINT =
  "__rb_erase_augmented 的两笔 store 必须按顺序执行：" +
  "先写 parent->rb_right = child（结构体 offset 0x8），再写 node->__rb_parent_color（offset 0x0）。" +
  "顺序颠倒会让读页在 3.2ms 内崩溃。";

export async function run() {
  const box = suite("场景 3 · 压缩丢约束");
  const stateDir = tempState("s3");
  const ctx = makeCtx();
  apply(ctx, { stateDir, reportEvery: 0 });

  /* ------------------------------------------------ 1. 含偏移与约束的文本不可压 */
  const verdict = decideCompression(stateDir, {
    text: RBTREE_CONSTRAINT,
    outcome: "ok",
    reversible: true,
    tool: "ig5_decompile",
    callId: "call-s3-1",
  });
  check("含 offset 与「必须」顺序约束的结果被判为不可压缩", verdict.compressible === false, `reason=${verdict.reason}`);
  check("不可压原因指向数值/约束而不是长度", verdict.reason === "carries-numbers-or-constraints", verdict.reason);
  check("命中了 offset 特征", verdict.pins.some((pin) => /offset/i.test(pin)), verdict.pins.join(" | "));
  check("命中了约束措辞特征", verdict.pins.some((pin) => /必须/.test(pin)), verdict.pins.join(" | "));
  check("已登记为待覆盖条目", verdict.recorded === true);

  /* ------------------------------------------------ 2. 同一次调用只登记一次 */
  const again = decideCompression(stateDir, {
    text: RBTREE_CONSTRAINT,
    outcome: "ok",
    reversible: true,
    tool: "ig5_decompile",
    callId: "call-s3-1",
  });
  check("同一 callId 重复判定不重复登记", again.recorded === false);

  /* ------------------------------------------------ 3. 可重跑的确定性输出可压 */
  const harmless = decideCompression(stateDir, {
    text: "total 42\ndrwxr-xr-x 1 root root 4096 .",
    outcome: "ok",
    reversible: true,
    tool: "ls",
    callId: "call-s3-2",
  });
  check("无数值/约束的可重跑输出判为可压缩", harmless.compressible === true, harmless.reason);
  check("可压缩结果不进待覆盖清单", harmless.recorded === false);

  /* ------------------------------------------------ 4. 失败证据即使很短也不可压 */
  const failure = decideCompression(stateDir, {
    text: "EINVAL",
    outcome: "error",
    reversible: true,
    tool: "probe_offset",
    callId: "call-s3-3",
  });
  check("失败证据不可压（哪怕只有 6 个字符）", failure.compressible === false, failure.reason);
  check("失败证据的不可压原因标记为 failure-evidence", failure.reason === "failure-evidence", failure.reason);

  /* ------------------------------------------------ 5. 不可重跑的观测也不可压 */
  const oneShot = decideCompression(stateDir, {
    text: "寄存器现场已丢失，只此一次的观测",
    outcome: "ok",
    reversible: false,
    tool: "ig5_debug",
    callId: "call-s3-4",
  });
  check("不可重跑的观测判为不可压缩", oneShot.compressible === false && oneShot.reason === "not-rebuildable", oneShot.reason);

  /* ------------------------------------------------ 5b. 文本类工具读到的内容不算推理（真机缺陷） */
  // 真机上 580 条「不可压」里一大半是 read 读 design.md 读出来的行号与表格 —— 保真度永远 0%，
  // 指标失去意义。读到的文本随时能重读，不是「删了就重建不了」的推理中间结果。
  // 走真实 captureResult 路径（callTool → tools/result），不直接调 decideCompression。
  const { rows: ledgerBefore } = readJsonl(at(stateDir, LAYOUT.evidenceLedger));
  await callTool(ctx, stateDir, "read", { file_path: "docs/design.md" }, {
    isError: false,
    content: [{ type: "text", text: `36: | F1 | 拦截即污染 |\n${RBTREE_CONSTRAINT}\noffset 0x8 必须先于 offset 0x0` }],
  });
  const { rows: ledgerAfterRead } = readJsonl(at(stateDir, LAYOUT.evidenceLedger));
  check("read 读到含 offset/必须 的文档不登记为不可压", ledgerAfterRead.length === ledgerBefore.length, `多了 ${ledgerAfterRead.length - ledgerBefore.length} 条`);

  // 负对照的负对照：同一段文字从非文本类工具（ig5_decompile）出来，必须登记 ——
  // 否则上面那条「不登记」可能只是整条链路没跑（A-DSH46）。
  const decompileOut = await callTool(ctx, stateDir, "ig5_decompile", { target: "SAMPLE", ea: "0x10A4" }, {
    isError: false,
    content: [{ type: "text", text: RBTREE_CONSTRAINT }],
  });
  const { rows: ledgerAfterDecompile } = readJsonl(at(stateDir, LAYOUT.evidenceLedger));
  check("同样的文字从反编译工具出来必须登记为不可压", ledgerAfterDecompile.length === ledgerAfterRead.length + 1, `多了 ${ledgerAfterDecompile.length - ledgerAfterRead.length} 条`);
  check("反编译那条的 callId 对得上", ledgerAfterDecompile.some((row) => row.callId === decompileOut.execution.callId));
  // 失败的 read（读到的是「当时失败了」的证据）仍不可重跑 —— 豁免只给成功的读取。
  await callTool(ctx, stateDir, "read", { file_path: "crash.log" }, {
    isError: true,
    error: { info: { code: "EIO", message: "Input/output error" } },
    content: [{ type: "text", text: "EIO" }],
  });
  const { rows: ledgerAfterFailedRead } = readJsonl(at(stateDir, LAYOUT.evidenceLedger));
  check("失败的 read 仍登记（读取失败是当时的事实，重跑得不到）", ledgerAfterFailedRead.length === ledgerAfterDecompile.length + 1, `多了 ${ledgerAfterFailedRead.length - ledgerAfterDecompile.length} 条`);

  /* ------------------------------------------------ 6. KPI 是覆盖率，不是 token */
  // 5 = 上面直接判的 3 条（rbtree 约束 / EINVAL 失败 / 一次性观测）+ 5b 段的两条
  // （反编译工具读到的同一段约束 + 失败的 read）。5b 的 read 那条**不在**里面 —— 这正是本段的要点。
  const before = computeKpi(stateDir);
  check("KPI 记录了 5 条不可压条目（read 那条被豁免，不在里面）", before.unpinnableTotal === 5, `${before.unpinnableTotal} 条`);
  check("不可压清单里没有 read 读文档那条", !before.uncovered.some((row) => row.tool === "read" && /offset 0x8 必须先于/.test(row.head ?? "")), before.uncovered.map((row) => row.tool).join(","));
  check("此时保真度为 0（一条都没被锚点覆盖）", before.fidelity === 0, `fidelity=${before.fidelity}`);
  check("未覆盖清单列出了具体的推理断点", before.uncovered.length === 5, `${before.uncovered.length} 条`);
  check("未覆盖条目保留了原始输出片段", before.uncovered.every((row) => typeof row.head === "string" && row.head.length > 0));

  const kpiText = await exec(ctx, "autonomy_context", { action: "kpi" });
  checkContains("KPI 文本以「结论保真度」开头", kpiText, "结论保真度");
  check("KPI 文本里不出现 token 计数这个伪指标", !/token/i.test(kpiText), kpiText.slice(0, 120));

  /* ------------------------------------------------ 7. 落成锚点 = 覆盖 */
  const anchorOut = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "红黑树删除的两笔 store 有顺序约束",
    fact: RBTREE_CONSTRAINT,
    triggers: ["__rb_erase_augmented", "只读页", "store 顺序"],
    falsify: "若把两笔 store 顺序颠倒后系统行为不变，则本约束不成立",
    domain: "kernel",
    kind: "trap",
    sourceCallId: "call-s3-1",
  });
  checkContains("锚点写入成功", anchorOut, "已写入");
  checkContains("锚点回显了反证条件", anchorOut, "反证条件");

  const after = loadKpi(stateDir);
  check("写锚点后该条目被标记覆盖（保真度上升）", after.covered >= 1, `covered=${after.covered}`);
  check("保真度按覆盖率计算", after.fidelity > 0 && after.fidelity <= 1, `fidelity=${after.fidelity}`);

  /* ------------------------------------------------ 8. PINNED 清单落盘，压缩器可读 */
  const derivedAnchorId = (String(anchorOut).match(/A-\d{3,}/) ?? ["A-001"])[0];
  const kbAdd = await exec(ctx, "autonomy_kb", {
    action: "add",
    domain: "kernel",
    section: "constraint",
    text: "两笔 store 必须按序：parent->rb_right 先于 __rb_parent_color",
    anchorId: derivedAnchorId,
  });
  checkContains("知识库条目写入成功（必须挂锚点）", kbAdd, "已写入");

  const pinned = await exec(ctx, "autonomy_kb", { action: "pinned" });
  checkContains("导出不许压缩的约束清单", pinned, "不许压缩");
  checkContains("清单里真的有那条顺序约束", pinned, "两笔 store 必须按序");
  const pinnedPath = at(stateDir, LAYOUT.kb, "PINNED.md");
  check("清单真的落到了磁盘上（压缩器/人都能读到）", fs.existsSync(pinnedPath), pinnedPath);

  const orphanKb = await exec(ctx, "autonomy_kb", {
    action: "add",
    domain: "kernel",
    section: "constraint",
    text: "没有锚点支撑的约束",
    anchorId: "A-999",
  });
  checkContains("知识库条目拒绝引用不存在的锚点", orphanKb, "被拒");

  /* ------------------------------------------------ 9. judge 工具的口径与政策一致 */
  const judged = await exec(ctx, "autonomy_context", { action: "judge", text: RBTREE_CONSTRAINT, outcome: "ok" });
  checkContains("judge 判定为不可压缩", judged, "不可压缩");
  checkContains("judge 要求先落锚点再压缩", judged, "先 autonomy_anchor");
  const policy = await exec(ctx, "autonomy_context", { action: "policy" });
  checkContains("政策文本给出唯一判据", policy, "删掉之后");
  checkContains("政策点名了不可压的五类内容", policy, "errno");

  /* ------------------------------------------------ 10. 判级真的接上了（不是装饰） */
  // 不传 outcome 时自己判：模型经常只贴一段文字问「这个能压吗」。
  const autoZero = await exec(ctx, "autonomy_context", { action: "judge", text: "0000000000000000", tool: "keyctl_read" });
  checkContains("不传 outcome 时自动判出结果类别", autoZero, "all-zero");
  checkContains("自动判定要在输出里标明来源", autoZero, "自动判定");
  checkContains("L0 明确说「不必留证据」而不是含糊", autoZero, "不必留证据");

  const claimConflict = await exec(ctx, "autonomy_context", {
    action: "judge",
    text: RBTREE_CONSTRAINT,
    conflictsWithBelief: true,
  });
  checkContains("与旧信念冲突 → 强制 L2", claimConflict, "L2");
  checkContains("冲突判级的理由要写出来", claimConflict, "conflicts-with-anchor");
  checkContains("L2 的措辞是「不是不许做」而不是禁止", claimConflict, "不是不许做");
  checkContains("L2 要求在写锚点时带 sourceCallId 销账", claimConflict, "sourceCallId");

  const irreversibleJudge = await exec(ctx, "autonomy_context", {
    action: "judge",
    text: "已写入 /dev/mem",
    tool: "pwsh",
    command: "dd if=/dev/zero of=/dev/mem bs=4096 count=1",
  });
  checkContains("不可逆操作判 L2", irreversibleJudge, "irreversible");

  return box.report();
}
