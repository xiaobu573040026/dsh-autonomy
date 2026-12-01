/**
 * 场景 6：L2 级操作做完就跟没做过一样。
 *
 * `gateLevel()` 从第一版就写好了 L0/L1/L2 的判定，但它**从来没有调用点** ——
 * 和 `autonomy_goal` / `webServer` 是同一类病：函数存在、断言为零、等于没写
 * （A-DSH35）。判出等级只解决"知道这件事很重"，还缺一环：
 * "重的事做完必须能说清凭什么"。
 *
 * L2 的五个条件（AGENTS.md 第九原则）：不可逆 / 结论要用于下一步 /
 * 与旧信念冲突 / 异常地好 / 要写进交付物。它们都不该被**阻止** ——
 * 该做，只是做完要留证据 ID。所以这里不测"拦住了没"，测"欠账有没有被记住、
 * 有没有被摆到眼前、补上之后会不会销账"。
 */

import fs from "node:fs";
import path from "node:path";

import { apply } from "../../lib/index.js";
import { LAYOUT, at, readJsonl } from "../../lib/core/store.js";
import { markEvidence, unresolvedL2 } from "../../lib/core/gate.js";
import { callTool, check, checkContains, exec, makeCtx, makeState, runStep, suite, tempState } from "./harness.mjs";

export async function run() {
  const box = suite("场景 6 · L2 证据链");
  const stateDir = tempState("s6");
  const ctx = makeCtx();
  const state = makeState();
  apply(ctx, { stateDir, reportEvery: 0 });

  /* ------------------------------------------- 1. 不可逆操作被判 L2 并欠账 */
  // dd if=... of=/dev/mem 是不可逆的典型：写错了就回不去。
  // 此时没有未决假设，闸门不该拦它 —— 该做；但做完要有账。
  const risky = await callTool(
    ctx,
    state,
    "pwsh",
    { command: "dd if=payload.bin of=/dev/mem bs=4096" },
    { content: [{ type: "text", text: "1+0 records in" }] },
  );
  check("没有未决假设时不可逆操作不被拦（该做的事不该被挡）", risky.blocked === false);
  const callId = risky.execution?.callId;
  check("拿到了 callId（证据链的关联键）", typeof callId === "string" && callId.length > 0, String(callId));

  const gates = readJsonl(at(stateDir, LAYOUT.gates)).rows;
  const level = gates.find((row) => row.kind === "level" && row.callId === callId);
  check("这次调用留了判级记录", Boolean(level));
  check("判级为 L2", level?.level === "L2", String(level?.level));
  // 第 34 轮：账本字段叫 levelReasons；旧归档行仍叫 reasons，两个都认。
  check(
    "判级原因点名不可逆",
    (level?.levelReasons ?? level?.reasons ?? []).includes("irreversible"),
    JSON.stringify(level?.levelReasons ?? level?.reasons ?? []),
  );
  check("证据栏初始为空（欠账状态）", level?.evidenceRef === null, String(level?.evidenceRef));

  /* ------------------------------------------- 2. 欠账必须能被查出来 */
  const open = unresolvedL2(stateDir);
  check("unresolvedL2 报出这条欠账", open.length === 1, `${open.length} 条`);
  check("欠账里带着 callId 与工具名", open[0]?.callId === callId && open[0]?.tool === "pwsh", `${open[0]?.callId}/${open[0]?.tool}`);

  /* ------------------------------------------- 3. 面板与注入都要摆到眼前 */
  const panel = await exec(ctx, "autonomy_state", {});
  checkContains("面板列出 L2 待补证据", panel, "L2 级操作待补证据");
  checkContains("面板提示补法", panel, "sourceCallId");

  const injected = await runStep(ctx, { step: 1, turn: "turn-l2" });
  const forms = (injected.messages ?? []).map((message) => message.source?.form ?? message.source?.kind);
  check("pre-step 注入了 l2-evidence 提醒", forms.includes("l2-evidence"), JSON.stringify(forms));
  const l2Text = (injected.messages ?? []).find((m) => m.source?.form === "l2-evidence")?.content?.[0]?.text ?? "";
  checkContains("注入文案说明 L2 不是不许做", l2Text, "不是「不许做」");
  checkContains("注入文案给出两条补法", l2Text, "autonomy_resolve");

  /* ------------------------------------------- 4. 补上证据就销账 */
  await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "不可逆写入前必须先取一块可回滚的基线",
    fact: "不可逆操作（dd / fastboot flash）执行前必须有可回滚基线，否则失败无法复原",
    triggers: ["不可逆", "回滚", "dd"],
    falsify: "若存在不需要基线的不可逆操作，本条作废",
    domain: "autonomy",
    kind: "trap",
  });

  const credited = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "dd 写 /dev/mem 前已验证 payload 长度",
    fact: "写 /dev/mem 之前先用 stat 核对 payload 长度与目标区间一致，避免越界写坏相邻内存",
    triggers: ["dd", "payload 长度", "越界"],
    links: ["A-001"],
    falsify: "若长度不一致也不会越界，本条作废",
    domain: "autonomy",
    kind: "decision",
    sourceCallId: callId,
  });
  checkContains("带 sourceCallId 写锚点会回显销账", credited, "补上证据 ID");

  const after = unresolvedL2(stateDir);
  check("销账后不再报欠账", after.length === 0, `${after.length} 条`);
  const panelAfter = await exec(ctx, "autonomy_state", {});
  check("面板不再显示该段", !String(panelAfter).includes("L2 级操作待补证据"));

  /* ------------------------------------------- 5. 销账是幂等的 */
  const again = markEvidence(stateDir, callId, "A-999");
  check("同一 callId 再补一次不再改动（幂等）", again === null, String(again));

  /* ------------------------------------------- 6. L0 的操作不留账 */
  const plain = await callTool(ctx, state, "read", { file_path: "README.md" }, { content: [{ type: "text", text: "# hi" }] });
  const gatesNow = readJsonl(at(stateDir, LAYOUT.gates)).rows.filter((row) => row.kind === "level");
  check("普通读操作不产生 L2 账（不是每次都记账）", gatesNow.every((row) => row.callId !== plain.execution?.callId));
  check("L0 不写 level 记录", gatesNow.length === 1, `${gatesNow.length} 条`);

  /* ------------------------------------------- 7. 坏行不影响欠账统计 */
  fs.appendFileSync(at(stateDir, LAYOUT.gates), "{ this is not json }\n", "utf8");
  const survived = unresolvedL2(stateDir);
  check("gates.jsonl 有坏行时统计仍然工作（坏行跳过）", Array.isArray(survived), `${survived.length} 条`);

  // 顺带确认路径没跑到项目外：所有测试状态目录都在 .test-tmp 下
  check("临时状态目录位于包内（AGENTS.md 第二十四条）", path.resolve(stateDir).includes(`${path.sep}.test-tmp${path.sep}`), stateDir);

  return box.report();
}
