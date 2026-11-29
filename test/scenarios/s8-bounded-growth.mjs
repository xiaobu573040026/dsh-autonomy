/**
 * 场景 8：有界增长 + 单一真源。
 *
 * 这个场景不是"故意造的失败场景"，而是**审计产物**（第三次覆盖审计）。
 * 2026-11-29 用 `work/tmp/audit-coverage.mjs` 机械列出「写了但没人调」的函数，
 * 发现四件事：
 *   1. `withLock` 写好了却没人调 —— 「读全量 → 改 → 写回」三段没有任何互斥
 *   2. `consistency`（锚点冲突检测）import 了却零调用 —— 模块 5 只做了一半
 *   3. `recentFailures` 零调用 —— 失败率能看，但"上次它到底说了什么"看不到
 *   4. `COMPRESSION_POLICY` 零调用，而 `autonomy_context policy` 里硬编码了另一份
 *
 * 还发现两个真实运行问题：
 *   5. `.state` 无界增长（487 KB：gates 165 / hypotheses 137 / pending 135 KB）
 *   6. `bin/verify-host.mjs` 把 `tools.json` 的元信息当成了工具（version/builtAt/probe…）
 *
 * 前四条是「代码写了但没接线」，后两条是「接线了但会随运行时间腐化」。
 */

import fs from "node:fs";
import path from "node:path";

import { LAYOUT, appendJsonl, at, readJsonl, rotateJsonl } from "../../lib/core/store.js";
import { compactPending, loadPending, recordFailure, resolveHypothesis } from "../../lib/core/gate.js";
import { COMPRESSION_POLICY } from "../../lib/core/economics.js";
import { loadAnchors } from "../../lib/core/anchors.js";
import { OUTCOME } from "../../lib/core/judge.js";
import { callTool, check, checkContains, findTool, makeCtx, runStep, suite, tempState } from "./harness.mjs";

export async function run() {
  const t = suite("场景 8 有界增长与单一真源");

  // ---- 段 1：rotateJsonl 真的会轮转 ----
  {
    const dir = tempState("s8-rotate");
    const file = at(dir, LAYOUT.gates);
    for (let i = 0; i < 12; i += 1) appendJsonl(file, { seq: i, tool: "pwsh" });

    const before = readJsonl(file).rows.length;
    const result = rotateJsonl(file, { keep: 5 });

    check("轮转前 12 行", before === 12, `实际 ${before}`);

    // 关键不变式：归档 + 主文件 = 原始行数。少一条就是静默丢数据。
    const kept = readJsonl(file).rows;
    const archived = readJsonl(result.archivedTo).rows;
    check("主文件只留最近 keep 行", kept.length === 5, `实际 ${kept.length}`);
    check("归档里有前段", archived.length === 7, `实际 ${archived.length}`);
    check("归档 + 主文件 = 原始行数（一条都没丢）", kept.length + archived.length === 12);
    check("保留的是最近的行，不是最早的", kept[kept.length - 1]?.seq === 11 && kept[0]?.seq === 7, `首 ${kept[0]?.seq} 末 ${kept[kept.length - 1]?.seq}`);
    check("归档的是最早的行", archived[0]?.seq === 0 && archived[archived.length - 1]?.seq === 6);
    check("返回 rotated 条数", result.rotated === 7 && result.kept === 5);

    // 未达阈值时必须一动不动 —— 否则每次维护都在重写磁盘。
    const again = rotateJsonl(file, { keep: 5 });
    check("未达阈值不动作", again.rotated === 0 && readJsonl(file).rows.length === 5);
  }

  // ---- 段 2：compactPending 保留全部 open（这条最重要）----
  {
    const dir = tempState("s8-compact");
    const fakeExecution = { name: "pwsh", arguments: { command: "echo probe" }, callId: "c-1" };
    // 必须用**不同的词**而不是不同的数字：fingerprint 会把数字归一成 `#`，
    // 于是 "echo probe 0/1/2" 是同一个指纹、只会聚合成一条记录。
    // 第一版就是这么写的，结果 6 条塌成 1 条，关第二遍直接抛「不得重复关闭」。
    // 这个聚合行为是对的（同一次失败重复出现不该刷屏），错的是造数据的方式。
    const probes = ["echo alpha", "echo beta", "echo gamma", "echo delta", "echo epsilon", "echo zeta"];
    const ids = [];
    for (let i = 0; i < probes.length; i += 1) {
      const { record } = recordFailure(dir, {
        execution: { ...fakeExecution, callId: `c-${i}`, arguments: { command: probes[i] } },
        outcome: OUTCOME.ERROR,
        signals: ["exit:1"],
        text: `${probes[i]} failed`,
        sessionId: "s-1",
      });
      ids.push(record.id);
    }
    // 关掉其中 4 条，留 2 条 open
    for (const id of ids.slice(0, 4)) {
      resolveHypothesis(dir, id, "refuted", { evidence: "对照组用另一条命令成功，这条只是命令本身写错了" });
    }

    const before = readJsonl(at(dir, LAYOUT.pending)).rows;
    check("前置：6 条记录、2 条 open", before.length === 6 && before.filter((r) => r.status === "open").length === 2, `总 ${before.length}`);

    const result = compactPending(dir, { keepClosed: 1 });
    const after = readJsonl(at(dir, LAYOUT.pending)).rows;
    const stillOpen = after.filter((r) => r.status === "open");

    // 这是整个场景的核心断言：open 是闸门的判断依据，一条都不能被归档掉。
    // 静默丢一条 open = 闸门悄悄放行一次，这正是本插件存在理由的反面。
    check("open 一条都没丢", stillOpen.length === 2, `实际 ${stillOpen.length}`);
    check("只留最近 keepClosed 条已关闭", after.length === 3, `实际 ${after.length}`);
    check("返回归档条数", result.archived === 3, `实际 ${result.archived}`);
    check("归档文件里是被归档的已关闭条目", readJsonl(result.archivedTo).rows.length === 3);

    // 归档之后 loadPending 仍然看得见 open —— 归档不能把闸门弄瞎。
    const visible = loadPending(dir, { sessionId: "s-1" });
    check("归档后 loadPending 仍看到 2 条 open", visible.length === 2, `实际 ${visible.length}`);
  }

  // ---- 段 3：审计发现的三条「写了没接线」，现在必须真的能观察到 ----
  {
    const ctx = makeCtx();
    const state = tempState("s8-wired");
    const { apply } = await import("../../lib/index.js");
    await apply(ctx, { stateDir: state });

    const tools = [
      findTool(ctx, "autonomy_scan"),
      findTool(ctx, "autonomy_state"),
      findTool(ctx, "autonomy_context"),
    ];
    check("三个工具都注册了", tools.every(Boolean));

    // 3a. recentFailures 接线：autonomy_scan 带 tool 参数要看得到失败原文。
    await callTool(ctx, state, "pwsh", { command: "node build.mjs" }, { isError: true, content: [{ type: "text", text: "Error: missing manifest at build/manifest.json" }] });
    const scan = String(await tools[0].execute({ action: "status", tool: "pwsh" }));
    checkContains("autonomy_scan tool= 能列出失败原文", scan, "manifest.json");
    checkContains("并且说明这是失败原文而不是统计", scan, "原文");

    // 3b. COMPRESSION_POLICY 单一真源：工具输出的政策必须与常量逐条一致。
    //     之前是两处硬编码，改一处另一处必然过期（A-DSH25 同类）。
    //     注意 COMPRESSION_POLICY 是**已 join 的字符串**（economics.js:119-126 末尾 `.join("\n")`），
    //     第一版按数组调 `.filter` 直接抛 TypeError —— 又一次「凭印象用形状」。
    const policy = String(await tools[2].execute({ action: "policy" }));
    const policyLines = COMPRESSION_POLICY.split("\n").map((line) => line.trim()).filter(Boolean);
    const missing = policyLines.filter((line) => !policy.includes(line));
    check("政策文本与 COMPRESSION_POLICY 逐条一致", missing.length === 0, `共 ${policyLines.length} 行，缺失 ${missing.length} 条：${missing[0] ?? ""}`);

    // 3c. consistency 接线：两条同域锚点触发词重叠但事实不同，面板必须报冲突。
    await callTool(ctx, state, "pwsh", { command: "true" }, { isError: false, content: [{ type: "text", text: "ok" }] });
    const anchorTool = findTool(ctx, "autonomy_anchor");
    const first = String(await anchorTool.execute({
      action: "write",
      kind: "fact",
      domain: "xaga",
      title: "add_key 返回 EDQUOT 表示配额超限",
      fact: "add_key 返回 EDQUOT 是每个用户的内核 keyring 配额用满，不是 SELinux 拒绝。",
      triggers: ["add_key", "EDQUOT"],
      falsify: "如果换成另一个 UID 立刻成功，就说明是配额而不是策略。",
      links: [],
    }));
    checkContains("第一条锚点写入（允许无关联的首锚点）", first, "A-");
    const second = String(await anchorTool.execute({
      action: "write",
      kind: "trap",
      domain: "xaga",
      title: "add_key 返回 EDQUOT 是 SELinux 拒绝",
      fact: "有些机型上 add_key 的 EDQUOT 其实是 SELinux 策略拒绝的表现形式。",
      triggers: ["add_key", "EDQUOT"],
      falsify: "如果 dmesg 里没有 avc denied，这条就不成立。",
      links: ["A-001"],
      confidence: "probable",
    }));
    checkContains("第二条锚点写入", second, "A-002");

    const stateOut = String(await tools[1].execute({ action: "compact" }));
    checkContains("面板报出可能冲突的锚点", stateOut, "可能冲突");
    checkContains("冲突段点名两条锚点 id", stateOut, "A-001");
  }

  // ---- 段 4：verify-host 不再把 catalog 元信息当工具 ----
  {
    const state = tempState("s8-catalog");
    const catalog = {
      version: 1,
      builtAt: "2026-11-29T00:00:00.000Z",
      probe: { ok: false },
      knownNames: ["pwsh"],
      entries: { pwsh: { calls: 3, ok: 2, fail: 1, verdict: "flaky" } },
    };
    fs.writeFileSync(at(state, LAYOUT.tools), JSON.stringify(catalog, null, 2), "utf8");

    const { execFileSync } = await import("node:child_process");
    const script = path.join(path.dirname(path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")))), "bin", "verify-host.mjs");
    const out = execFileSync(process.execPath, [script, "--state", state, "--json"], { encoding: "utf8" });
    const report = JSON.parse(out);

    check("report.tools 只含 entries 里的工具", report.tools.length === 1 && report.tools[0].name === "pwsh", JSON.stringify(report.tools.map((x) => x.name)));
    const names = report.tools.map((x) => x.name);
    check("元信息 version/builtAt/probe 不再被当成工具", !names.some((n) => ["version", "builtAt", "probe", "entries", "knownNames"].includes(n)), names.join(","));
    check("工具的统计值被读出来", report.tools[0].calls === 3 && report.tools[0].verdict === "flaky", JSON.stringify(report.tools[0]));
  }

  // ---- 段 5：配置项真的按配置执行（四个键此前零测试）----
  // 审计发现 `stallAfter` / `allowFirstAnchorWithoutLinks` / `injectEnabled` / `audit`
  // 四个键从来没有被任何断言碰过 —— 也就是说「配置项」只是写在文档里的一句话。
  // 其中 `stallAfter` 还犯了和 `reportEvery` 同样的病：`Math.max(10, stallAfter)`
  // 把配置 5 静默抬到 10。面板写 5、行为是 10，就是撒谎（A-DSH34）。
  {
    const { tick } = await import("../../lib/core/driver.js");
    const { setObjective } = await import("../../lib/core/driver.js");

    const dir = tempState("s8-config");
    setObjective(dir, { title: "按配置精确执行", nextStep: "验证 stallAfter" });
    for (let i = 0; i < 3; i += 1) {
      tick(dir, { name: "read", arguments: { file_path: "a.txt" } }, { reportEvery: 25, stallAfter: 2 });
    }
    const third = tick(dir, { name: "read", arguments: { file_path: "a.txt" } }, { reportEvery: 25, stallAfter: 2 });
    check("stallAfter=2 时第 3 次只读就报停滞（不被静默抬到 10）", third.stalled === true, `readonlyStreak=${third.readonlyStreak} stalled=${third.stalled}`);

    const loose = tempState("s8-stall-default");
    setObjective(loose, { title: "默认阈值", nextStep: "验证默认" });
    let last = null;
    for (let i = 0; i < 3; i += 1) last = tick(loose, { name: "read", arguments: { file_path: "a.txt" } }, { reportEvery: 25 });
    check("默认 stallAfter=20 时 3 次只读不算停滞", last.stalled === false, `readonlyStreak=${last.readonlyStreak}`);

    // injectEnabled=false：闸门照旧工作，但一个字的提醒都不注入。
    const quietCtx = makeCtx();
    const quiet = tempState("s8-no-inject");
    const { apply: applyQuiet } = await import("../../lib/index.js");
    await applyQuiet(quietCtx, { stateDir: quiet, injectEnabled: false });
    await callTool(quietCtx, quiet, "pwsh", { command: "cat /proc/kallsyms" }, { isError: false, content: [{ type: "text", text: "0000000000000000" }] });
    // runStep 返回的是**decision 本身**（`{kind:"enter", messages}`），不是 `{decisions}`。
    // 第一版按 `{decisions}` 读，直接 TypeError —— 又一次凭印象用形状。
    const quietStep = await runStep(quietCtx, { step: 1 });
    check("injectEnabled=false 时不注入任何提醒", Array.isArray(quietStep?.messages) && quietStep.messages.length === 0, `messages=${JSON.stringify(quietStep?.messages ?? null)}`);
    check("但假设照样建（关的是提示，不是闸门）", loadPending(quiet, {}).length === 1);

    // audit=false：判定照做，只是不落 gates.jsonl。
    const muteCtx = makeCtx();
    const mute = tempState("s8-no-audit");
    const { apply: applyMute } = await import("../../lib/index.js");
    await applyMute(muteCtx, { stateDir: mute, audit: false });
    await callTool(muteCtx, mute, "pwsh", { command: "cat /proc/kallsyms" }, { isError: false, content: [{ type: "text", text: "0000000000000000" }] });
    const gatesMute = fs.existsSync(at(mute, LAYOUT.gates)) ? readJsonl(at(mute, LAYOUT.gates)).rows : [];
    check("audit=false 时不写 gates.jsonl", gatesMute.length === 0, `实际 ${gatesMute.length} 条`);

    // allowFirstAnchorWithoutLinks=false：首条锚点也必须有关联。
    const strictCtx = makeCtx();
    const strict = tempState("s8-strict-anchor");
    await applyQuiet(strictCtx, { stateDir: strict, allowFirstAnchorWithoutLinks: false });
    const strictAnchor = findTool(strictCtx, "autonomy_anchor");
    const rejected = String(await strictAnchor.execute({
      action: "write",
      kind: "fact",
      domain: "s8",
      title: "首锚点也必须有关联",
      fact: "关掉 allowFirstAnchorWithoutLinks 之后，哪怕库里一条锚点都没有，links 也必须给。",
      triggers: ["首锚点"],
      falsify: "如果这条被写进去了，说明开关没生效。",
      links: [],
    }));
    checkContains("allowFirstAnchorWithoutLinks=false 时首锚点无 links 被拒", rejected, "关联");
    check("被拒时确实没写进库里", loadAnchors(strict).length === 0);
  }

  return t.report();
}
