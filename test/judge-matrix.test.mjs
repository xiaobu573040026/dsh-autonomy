#!/usr/bin/env node
/**
 * judge-matrix.test.mjs —— judge.js 判定规则的真值表。
 *
 * 为什么要有这个文件：`classifyResult` 决定「这次调用要不要生成待证伪假设」，
 * 判错的两个方向都很贵 ——
 *   · 判成 OK：真正的失败溜过去，模型带着假结论继续（事故 1、3 的形态）
 *   · 判成非 OK：造出假假设，闸门收紧，把工具链演成不可用（真机上出过一次）
 * 所以每条规则的正例与**反例**都要有，且反例必须在那条规则**本该生效**的语境里跑
 * （A-DSH46：任何「不该发生 X」的断言都要配一条「同样的输入在该发生的地方确实发生了」）。
 *
 * 用法：node --test test/judge-matrix.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  OUTCOME,
  resultText,
  isAllZero,
  suspiciousWords,
  looksTruncated,
  isTextLike,
  canonicalToolName,
  isSelfReporting,
  isProbeMiss,
  classifyResult,
  extractExitCode,
  needsHypothesis,
  isIrreversible,
  gateLevel,
  pinReasons,
  compressible,
  shouldReportProgress,
} from "../lib/core/judge.js";

const sh = (command, name = "bash") => ({ name, arguments: { command } });
const pwsh = (command) => ({ name: "pwsh", arguments: { command } });
const ok = (text) => ({ isError: false, content: [{ type: "text", text }] });

test("isAllZero 的边界：8 个字符是门槛，7 个不算", () => {
  assert.equal(isAllZero("0"), false, "单个 0 太短，极可能是正常数据（如计数为 0）");
  assert.equal(isAllZero("0000000"), false, "7 个 0 仍太短");
  assert.equal(isAllZero("00000000"), true, "8 个 0 才是特征");
  assert.equal(isAllZero("0000 0000 0000"), true, "空白不计入长度");
  assert.equal(isAllZero("0x00000000"), true, "十六进制转储");
  assert.equal(isAllZero("\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000"), true, "NUL 字节填充");
  assert.equal(isAllZero("00000001"), false, "有一个非 0 就不是全 0");
  assert.equal(isAllZero(""), false);
});

test("suspiciousWords 只认带冒号的 Error:，裸 error 不算", () => {
  // 顺序按 FAILURE_WORDS 数组的声明顺序（unexpected token 在 error: 之前）
  assert.deepEqual(suspiciousWords("Error: Unexpected token in JSON"), ["Unexpected token", "Error:"]);
  assert.deepEqual(suspiciousWords("error"), [], "裸小写 error 是正常单词（日志级别、变量名）");
  assert.deepEqual(suspiciousWords("fatal: not a git repo"), ["fatal:"]);
  assert.deepEqual(suspiciousWords("Permission denied"), ["Permission denied"]);
  assert.deepEqual(suspiciousWords("all good"), []);
});

test("looksTruncated 的五个标记", () => {
  assert.equal(looksTruncated("[truncated 5000 chars]"), true);
  assert.equal(looksTruncated("output was truncated at 200KB"), true);
  assert.equal(looksTruncated("... (123 lines omitted)"), true);
  assert.equal(looksTruncated("[…]"), true);
  assert.equal(looksTruncated("</truncated>"), true);
  assert.equal(looksTruncated("正常输出，只是有点长"), false);
});

test("isTextLike：读取类白名单 + shell 查询形态双条件", () => {
  assert.equal(isTextLike({ name: "read" }), true, "read 的正文就是文件内容");
  assert.equal(isTextLike({ name: "grep" }), true);
  assert.equal(isTextLike(pwsh("Get-Content .state/pending.jsonl")), true, "Get-* 前缀");
  assert.equal(isTextLike(pwsh("Get-Content x.log > out.txt")), false, "带写入就不是纯查询");
  assert.equal(isTextLike(pwsh("node test/scenarios/run-all.mjs")), false, "node 不是查询前缀，按执行类处理");
  assert.equal(isTextLike(pwsh("")), false, "空命令不猜");
  assert.equal(isTextLike({ name: "write" }), false);
});

test("真缺陷回归：bash 的查询命令也要算数据（否则 cat 日志里的 Error: 会造假假设）", () => {
  // 这条断言是审查中发现的真缺陷：QUERY_LEAD 只有 PowerShell 前缀，
  // 而真宿主里排查问题最常用的恰恰是 `bash -lc "cat/head/tail/grep ..."`。
  // 被当执行类扫词 ⇒ 读到含 "Error:" 的日志就造一条假假设 ⇒ 闸门被自己的排查动作喂紧。
  for (const command of [
    "cat .state/pending.jsonl",
    "head -n 40 .state/gates.jsonl",
    "tail -n 20 work/tmp/verify.log",
    "grep -n error lib/index.js",
    "wc -l .state/pending.jsonl",
    "ls -la .state",
    "find lib -name '*.js'",
    "jq '.ok' .state/registration.json",
    "sed -n '1,20p' lib/index.js",
    "xxd -l 16 lib/panel.js",
  ]) {
    assert.equal(isTextLike(sh(command)), true, `应判为数据：${command}`);
  }
  // 写入型仍必须算执行类（别把「既能查也能写」的命令一律豁免）
  assert.equal(isTextLike(sh("cat a.log > b.log")), false, "带重定向是写入");
  assert.equal(isTextLike(sh("head -n 5 a.log && rm -rf x")), false, "带删除是写入");
});

test("isSelfReporting：测试/校验类命令自带权威判据（退出码）", () => {
  for (const command of [
    "npm run verify",
    "npm test",
    "node --test test/cli.test.mjs",
    "node test/scenarios/run-all.mjs",
    "node bin/verify-host.mjs",
    "node work/tmp/diag-s1.mjs",
    "pytest -q",
    "cargo check",
    "tsc --noEmit",
  ]) {
    assert.equal(isSelfReporting(sh(command)), true, command);
  }
  assert.equal(isSelfReporting(sh("node lib/index.js")), false, "普通脚本不是自报告（它没有权威判据）");
  assert.equal(isSelfReporting({ name: "read" }), false, "没有 command 字段就不是命令行");
});

test("isProbeMiss：只对数据类生效，写入类报「不存在」是真问题", () => {
  assert.equal(isProbeMiss({ name: "read" }, "ENOENT: no such file or directory", OUTCOME.ERROR), true);
  assert.equal(isProbeMiss({ name: "read" }, "文件不存在", OUTCOME.ERROR), true);
  assert.equal(isProbeMiss({ name: "read" }, "ENOENT", OUTCOME.OK), false, "成功的探测谈不上没命中");
  assert.equal(isProbeMiss({ name: "write" }, "ENOENT: no such file or directory", OUTCOME.ERROR), false);
});

test("classifyResult 的主判定顺序：isError > exit≠0 > 空 > 全 0 > 截断 > 词面 > OK", () => {
  const zero = classifyResult(pwsh("cat /proc/kallsyms"), ok("0000000000000000"));
  assert.equal(zero.outcome, OUTCOME.ALL_ZERO);
  assert.deepEqual(zero.signals, ["all-zero"]);

  // isError 优先级最高：哪怕正文全是 0，也要报 error 而不是 all-zero
  const errored = classifyResult(pwsh("x"), { isError: true, error: { info: { code: "ENOENT" } }, content: [] });
  assert.equal(errored.outcome, OUTCOME.ERROR);
  assert.deepEqual(errored.signals, ["isError:ENOENT"]);

  // 非 0 退出码 → ERROR（哪怕正文好看）
  const exit1 = classifyResult(pwsh("x"), { isError: false, meta: { exitCode: 1 }, content: [{ type: "text", text: "done" }] });
  assert.equal(exit1.outcome, OUTCOME.ERROR);
  assert.deepEqual(exit1.signals, ["exit:1"]);

  // 文本里的 [exit code: N] 也算
  const inline = classifyResult(pwsh("x"), ok("boom\n[exit code: 2]"));
  assert.equal(inline.outcome, OUTCOME.ERROR);
  assert.equal(inline.exitCode, 2);

  assert.equal(classifyResult(pwsh("x"), ok("   ")).outcome, OUTCOME.EMPTY);
  assert.equal(classifyResult(pwsh("x"), ok("[truncated 900kb]")).outcome, OUTCOME.TRUNCATED);
  assert.equal(classifyResult(pwsh("x"), ok("all good")).outcome, OUTCOME.OK);
  // 成功退出码 + 失败措辞 = 最危险的假成功
  const suspicious = classifyResult(pwsh("node build.mjs"), ok("Error: missing manifest"));
  assert.equal(suspicious.outcome, OUTCOME.SUSPICIOUS_CLEAN);
  assert.deepEqual(suspicious.signals, ["word:Error:", "word:missing manifest"].slice(0, 1));
});

test("真缺陷回归：error 字段存在但为 null 不应判 ERROR", () => {
  // `result?.error !== undefined` 会把 `{error: null}` 判成 error —— 而宿主完全
  // 可能在成功结果上带一个空的 error 槽。判错的后果是每条成功都建假设、闸门永久收紧。
  const r = classifyResult(pwsh("x"), { isError: false, error: null, content: [{ type: "text", text: "ok" }] });
  assert.equal(r.outcome, OUTCOME.OK, "error: null 是「没有错误」，不是错误");
});

test("真缺陷回归：meta.exitCode 是字符串时也要判出来", () => {
  // 宿主/序列化层把数字变成字符串很常见；`typeof code !== "number"` 会静默漏判，
  // 于是「exit 1 的命令」被判 OK。
  const r = classifyResult(pwsh("x"), { isError: false, meta: { exitCode: "1" }, content: [{ type: "text", text: "done" }] });
  assert.equal(r.outcome, OUTCOME.ERROR, "字符串 \"1\" 也是非零退出码");
  assert.deepEqual(r.signals, ["exit:1"]);
});

test("resultText 认两种宿主形状（content 与 value）", () => {
  assert.equal(resultText(ok("hello")).text, "hello");
  assert.equal(resultText({ isError: false, value: { content: [{ type: "text", text: "deep" }] } }).text, "deep");
  assert.equal(resultText({ isError: false, value: 0 }).text, "0", "标量 value 也要给文本");
  assert.equal(resultText({ isError: false, value: true }).text, "true");
  assert.equal(resultText({ isError: false }).text, "");
});

test("extractExitCode 只认标准标记", () => {
  assert.equal(extractExitCode("ok\n[exit code: 0]"), 0);
  assert.equal(extractExitCode("[exit code: -1]"), -1);
  assert.equal(extractExitCode("exit code: 3"), undefined, "没有方括号就不认（避免正文里随便一句话被当成退出码）");
});

test("extractExitCode 只认末尾那一个 —— 叙述里的旧退出码不是本条命令的（F15）", () => {
  // 真机原文：`autonomy.mjs resolve` 打印被关闭假设的原文，里面带旧的 `[exit code: 1]`，
  // 后面还跟着 `pending` 的正常输出。旧实现全文搜第一个命中 → 本条命令被判 exit:1。
  const narrative = [
    "已关闭 H-078：refuted",
    "证据：命令本体是 verify-host … 判定 stale-code-needs-restart 时按约定返回 1",
    "原始输出：TEXT=ffffffe766400000 [stderr] wsl: 检测到 localhost 代理配置 [exit code: 1]",
    "",
    "H-079  error  (pwsh)  出现 1 次",
    "  本次 pwsh 调用以 error 结束（信号：exit:1）",
  ].join("\n");
  assert.equal(extractExitCode(narrative), undefined, "叙述中间的旧退出码不能算本条命令的");

  // 对照：同一个标记真的在末尾时必须认出来 —— 否则上面的 undefined 可能只是「根本没匹配到」。
  const real = `${narrative}\n[exit code: 7]`;
  assert.equal(extractExitCode(real), 7, "末尾的真退出码必须被认出（负对照的负对照）");

  // 末尾有尾随空行也要穿透。
  assert.equal(extractExitCode("done\n[exit code: 3]\n\n"), 3);
});

test("needsHypothesis：只有 OK 免假设", () => {
  assert.equal(needsHypothesis(OUTCOME.OK), false);
  for (const outcome of [OUTCOME.ERROR, OUTCOME.EMPTY, OUTCOME.ALL_ZERO, OUTCOME.SUSPICIOUS_CLEAN, OUTCOME.TRUNCATED]) {
    assert.equal(needsHypothesis(outcome), true, outcome);
  }
});

test("isIrreversible 的正例与反例（正例要真拦，反例要真放）", () => {
  const shouldBlock = [
    "rm -rf /tmp/x",
    "rm -fr build",
    "del /s /q C:\\x",
    "format c:",
    "fastboot flash boot boot.img",
    "fastboot erase userdata",
    "dd if=payload.bin of=/dev/mem",
    "mkfs.ext4 /dev/sdz",
    "git push origin main --force",
    "git reset --hard HEAD~3",
    "shutdown -h now",
    "reg delete HKLM\\X /f",
    "Remove-Item -Recurse -Force C:\\x",
    "setprop ro.boot.verifiedbootstate green",
    "flock /dev/block/sda",
  ];
  for (const command of shouldBlock) {
    assert.equal(isIrreversible(sh(command)), true, `应判不可逆：${command}`);
  }
  const shouldPass = [
    // 2026-11-29 真机事故：这条被拦过，而它的用途正是「重新开始」
    "adb reboot",
    "adb -s QCIR494DONUWE6ZD reboot",
    "reboot",
    "ls -la",
    "cat /proc/kallsyms",
    "git push origin main",
    "git reset --soft HEAD~1",
    "rm x.txt",
    "rmdir empty",
    "fastboot devices",
    "fastboot reboot",
  ];
  for (const command of shouldPass) {
    assert.equal(isIrreversible(sh(command)), false, `不该判不可逆：${command}`);
  }
  // 参数在别的字段里也要扫到
  assert.equal(isIrreversible({ name: "run_code", arguments: { code: "os.system('rm -rf /')" } }), true);
  assert.equal(isIrreversible({ name: "x" }), false, "没有参数就是不判");
});

test("gateLevel 五条件矩阵", () => {
  const base = { execution: pwsh("ls"), outcome: OUTCOME.OK };
  assert.equal(gateLevel(base).level, "L0");
  assert.deepEqual(gateLevel(base).reasons, []);

  assert.equal(gateLevel({ ...base, selfClaimed: "L2" }).level, "L2");
  assert.deepEqual(gateLevel({ ...base, selfClaimed: "L2" }).reasons, ["self-claimed"]);
  assert.equal(gateLevel({ ...base, conflictsWithBelief: true }).level, "L2");
  assert.equal(gateLevel({ ...base, anomaly: true }).level, "L2");
  assert.deepEqual(gateLevel({ ...base, anomaly: true }).reasons, ["anomalously-clean"]);

  const irrev = gateLevel({ execution: pwsh("dd if=a of=/dev/mem"), outcome: OUTCOME.OK });
  assert.equal(irrev.level, "L2");
  assert.deepEqual(irrev.reasons, ["irreversible"]);

  const sus = gateLevel({ execution: pwsh("x"), outcome: OUTCOME.SUSPICIOUS_CLEAN });
  assert.equal(sus.level, "L2");
  assert.deepEqual(sus.reasons, ["suspicious-clean"]);

  const failed = gateLevel({ execution: pwsh("x"), outcome: OUTCOME.ERROR });
  assert.equal(failed.level, "L1");
  assert.deepEqual(failed.reasons, ["failed-run"]);

  // 批量：循环或多条命令 → L1
  const batch = gateLevel({ execution: pwsh("for i in 1..10 { echo $i }"), outcome: OUTCOME.OK });
  assert.equal(batch.level, "L1");
  assert.deepEqual(batch.reasons, ["batch"]);
  const multi = gateLevel({ execution: pwsh("a\nb\nc\nd"), outcome: OUTCOME.OK });
  assert.equal(multi.level, "L1");
  // 两条命令还不算批量（阈值是 > 2）
  assert.equal(gateLevel({ execution: pwsh("a\nb"), outcome: OUTCOME.OK }).level, "L0");
});

test("pinReasons 返回命中的原文片段（不是标签名），并带边界", () => {
  assert.ok(pinReasons("地址 0x1a2b3c").some((r) => /^0x/i.test(r)), "十六进制地址");
  assert.ok(pinReasons("errno ENOENT").some((r) => r === "ENOENT"), "errno 常量");
  assert.ok(pinReasons("paddr 0x4000").some((r) => /^0x/i.test(r)), "偏移（0x 后面至少 4 位才算地址）");
  assert.deepEqual(pinReasons("offset 0x40"), ["offset"], "0x40 只有 2 位，不算地址；offset 这个词本身算");
  assert.ok(pinReasons("这条约束必须成立").some((r) => r === "必须"), "中文约束词（注意不能带 \\b）");
  assert.deepEqual(pinReasons("一切正常"), [], "普通文本不该被判不可压");
  assert.ok(pinReasons("size: 4096").length > 0, "带标签数值");
  assert.deepEqual(pinReasons("ls 显示 4096 字节"), [], "裸 4 位数字不算（否则 KPI 被噪声稀释）");
});

test("compressible 与 shouldReportProgress 的边界", () => {
  // 注意 compressible 自己算 pinReasons，pins 参数不会覆盖它；outcome 必须显式给 OK，
  // 否则 undefined !== OK 会直接落到 failure-evidence 分支。
  assert.equal(compressible({ text: "ls 的输出", outcome: OUTCOME.OK, reversible: true }).compressible, true);
  assert.equal(compressible({ text: "地址 0x1a2b3c", outcome: OUTCOME.OK, reversible: true }).compressible, false);
  assert.equal(compressible({ text: "ls 的输出", outcome: OUTCOME.OK, reversible: false }).compressible, false);
  assert.equal(compressible({ text: "随便什么", outcome: OUTCOME.ERROR, reversible: true }).reason, "failure-evidence");
  assert.equal(shouldReportProgress(5, 5), true);
  assert.equal(shouldReportProgress(4, 5), false);
  assert.equal(shouldReportProgress(0, 5), false);
});

test("工具名归一化：带平台前缀的别名必须落到同一个规范名上", () => {
  // A-094：判据按字面量直比时，ops_bash 与 bash 算两个工具 —— 成功样本各记一份，
  // 「这个工具总是坏」的判定整体失效。归一化是这条判据能成立的前提，所以钉在这里，
  // 而不是只在 triage 的注释里提一嘴（第 50 轮变异体 canonical-name-raw 就是这么漏的）。
  assert.equal(canonicalToolName("ops_bash"), "bash");
  assert.equal(canonicalToolName("bash"), "bash");
  assert.equal(canonicalToolName("ops_inspect_local_file"), "read");
  assert.equal(canonicalToolName("ops_read_image"), "read");
  assert.equal(canonicalToolName("ops_grep"), "grep");
  assert.equal(canonicalToolName("ops_glob"), "glob");
  assert.equal(canonicalToolName("ops_pwsh"), "pwsh");
  // 反例：不认识的名字原样返回 —— 不许模糊匹配到某个「看起来像」的工具上
  assert.equal(canonicalToolName("some_new_tool"), "some_new_tool");
  assert.equal(canonicalToolName(""), "");
  assert.equal(canonicalToolName(null), "");
});
