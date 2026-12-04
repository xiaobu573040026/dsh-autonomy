/**
 * 判定层：纯函数，不碰文件系统、不碰宿主 ctx。
 *
 * 这里的每条规则都对应 xaga 项目里的一个**真实事故**，注释写清是哪一次，
 * 免得后人把规则当风格偏好删掉。
 */

/** 结果分类。 */
export const OUTCOME = Object.freeze({
  OK: "ok",
  ERROR: "error",
  EMPTY: "empty",
  ALL_ZERO: "all-zero",
  SUSPICIOUS_CLEAN: "suspicious-clean",
  TRUNCATED: "truncated",
});

/**
 * 把工具结果里的文本块拼成一个字符串，保留长度信息。
 *
 * 为什么要探 `result.value`：宿主的 `tools/result` 事件里，工具自己的返回值挂在
 * `value` 上（证据：`dsh-mnemon/lib/index.js:12594` 用 `Object.hasOwn(result, "value")`
 * 取工具返回值；同文件 9438 行校验 `typeof result.result?.isError === "boolean"`）。
 * 只认 `result.content` 的话，遇到 `{isError:false, value:{content:[...]}}` 这种形状会
 * 读出空文本 → 每条结果都被判成 EMPTY → 闸门对一切工具永久收紧，比不装插件更糟。
 * 所以两条路都探：先看当前层，当前层没文本再下沉一层。
 */
export function resultText(result) {
  if (result === undefined || result === null) return { text: "", blocks: 0, bytes: 0 };
  if (typeof result === "string") return { text: result, blocks: 1, bytes: result.length };

  const direct = textOfShape(result);
  if (direct.blocks > 0 || direct.text) return direct;

  // 下沉一层：宿主把工具返回值包在 value 里。
  if (result.value !== undefined && result.value !== null && result.value !== result) {
    const inner = resultText(result.value);
    if (inner.blocks > 0 || inner.text) return inner;
  }
  // 标量返回值（例如 `0`、`true`）：当成文本，别让它冒充"空输出"。
  if (typeof result.value === "number" || typeof result.value === "boolean") {
    const text = String(result.value);
    return { text, blocks: 1, bytes: text.length };
  }
  return direct;
}

/** 认两种形状：`{content:[{type,text}]}` 与 `{text}`。 */
function textOfShape(result) {
  const content = result.content;
  if (!Array.isArray(content)) {
    const text = typeof result.text === "string" ? result.text : "";
    return { text, blocks: text ? 1 : 0, bytes: text.length };
  }
  let text = "";
  let bytes = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") {
      if (typeof block === "string") {
        text += block;
        bytes += block.length;
      }
      continue;
    }
    if (typeof block.text === "string") {
      text += block.text;
      bytes += block.text.length;
    } else if (block.type === "image") {
      bytes += 1;
    }
  }
  return { text, blocks: content.length, bytes };
}

/** 全 0 / 全 0x00 / 全是 "0" 的内容 —— keyctl_read 小 buffer 事故的签名。 */
export function isAllZero(text) {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 8) return false;
  return /^[0]+$/.test(compact) || /^(0x)?0+(0x0+)*$/i.test(compact) || /^(\u0000)+$/.test(compact);
}

/**
 * "干净得可疑"的签名。
 * 事故：adb shell 把 `grep -E` 的竖线拆坏 → 命令语法错误但 exit 0；
 *       toybox ls 在大文件上 segfault → 输出被截断但看起来正常。
 * 判据：文本里出现典型的工具链失败措辞，而进程本身没报错。
 */
const FAILURE_WORDS = [
  /no such file or directory/i,
  /permission denied/i,
  /operation not permitted/i,
  /command not found/i,
  /not a directory/i,
  /cannot allocate memory/i,
  /segmentation fault/i,
  /core dumped/i,
  /bus error/i,
  /illegal instruction/i,
  /syntax error/i,
  /unexpected token/i,
  /unterminated/i,
  /error:/i,
  /fatal:/i,
  /killed/i,
];

export function suspiciousWords(text) {
  const hits = [];
  for (const pattern of FAILURE_WORDS) {
    const match = pattern.exec(text);
    if (match) hits.push(match[0]);
  }
  return hits;
}

/**
 * 是否被截断。宿主会在超长输出上给 "… truncated" / "[exit code: N]" 之类标记，
 * 各工具不同，所以只认几个通用信号，宁可漏判也不误判。
 */
const TRUNCATION_MARKERS = [
  /\[truncated/i,
  /output was truncated/i,
  /\.\.\.\s*\(\s*\d+\s*lines?\s*omitted/i,
  /\[…\]/,
  /<\/truncated>/i,
];

export function looksTruncated(text) {
  for (const pattern of TRUNCATION_MARKERS) if (pattern.test(text)) return true;
  return false;
}

/**
 * 纯读取类工具：它们的输出正文**就是内容本身**，不是执行痕迹。
 *
 * F8：真宿主事故里 `read` 读到一段源码注释（正文里写着「会抛 Unexpected token」），
 * 被 `FAILURE_WORDS` 判成 suspicious-clean（事故 3 的原形态：把工具链假象当事实，
 * 只不过这次假象是插件自己造的）。读文件读到 "syntax error" 这四个字，
 * 说明文件里写了这四个字，不说明任何东西失败了。
 *
 * 判据用白名单而不是黑名单：未知工具一律照旧扫词（宁可误报，也不让真正的假成功溜过去）。
 */
/**
 * 真机工具名 → 判据里的规范名。
 *
 * 为什么必须有这张表（2026-11-29 从 `.state/gates.jsonl` 实测，不是猜的）：
 * 宿主的工具名叫 `ops_inspect_local_file` / `ops_grep` / `ops_bash`，而本文件的豁免表
 * 原先写的是 `read` / `grep` / `pwsh` / `bash` —— 两套名字对不上，于是**真机上豁免一条都没生效**：
 *   ops_inspect_local_file  suspicious-clean 32 次（读文件正文含 error: 就记成「工具坏了」）
 *   ops_bash                suspicious-clean 68 次（cat/grep 日志看到 Error: 同理）
 *   ops_grep                suspicious-clean  6 次
 * 合计 106 条系统性误报 —— 这就是「假设只进不出」的真正来源：不是分诊不够，
 * 是源头在按字面量比名字，而名字是宿主给的（AGENTS.md 第二十原则：单次失败不推出能力不存在，
 * 反过来，**单次成功也不证明判据正确** —— 判据必须按行为匹配，不能按字面量）。
 */
const TOOL_ALIASES = new Map([
  ["ops_inspect_local_file", "read"],
  ["ops_read_image", "read"],
  ["ops_grep", "grep"],
  ["ops_glob", "glob"],
  ["ops_bash", "bash"],
  ["ops_pwsh", "pwsh"],
]);

/**
 * @param {string} name 宿主给的原始工具名
 * @returns {string} 判据里使用的规范名（查不到就原样返回，宁可误报）
 */
export function canonicalToolName(name) {
  const raw = String(name ?? "");
  if (TOOL_ALIASES.has(raw)) return TOOL_ALIASES.get(raw);
  // 兜底：`ops_` 前缀 + 已知规范名（`ops_skill` → `skill`）也认，避免每加一个
  // 平台前缀就要改一次表。仍然只认表里有的规范名，不做模糊匹配。
  if (raw.startsWith("ops_")) {
    const bare = raw.slice(4);
    if (TEXT_ONLY_TOOLS.has(bare) || bare === "bash" || bare === "pwsh" || bare === "shell") return bare;
  }
  return raw;
}

const TEXT_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "read_reference",
  "web_fetch",
  "web_search",
  "research",
  "route_task",
  "case_status",
  "list_agents",
  "job_output",
  "session_search",
  "skill",
  "skill_catalog",
  "toolbox",
  "acp_status",
  "mnemon_recall",
  "mnemon_document_search",
]);

/**
 * 查询类 shell 命令：输出是**数据**，不是执行结论。
 *
 * 与 F8 同构，但发生在 shell 上：`Select-String -Path x.md -Pattern error`
 * 命中三行 `error` 是它**正常工作**的样子；把它判成 suspicious-clean 等于
 * 「你查到了错误，所以这次查询失败了」。真实噪声来源：跑完测试后用
 * `pwsh ... | Select-String -Pattern "FAIL"` 汇总结果，输出里全是测试断言的
 * 文案（含 error 字样），于是每次汇总都造一条假假设。
 *
 * 判据是**白名单前缀 + 不含写入**：白名单外一律按执行类处理（宁可误报）。
 * 为什么不用「不含写入就是查询」：`node test.mjs` 不含写入，但它的输出是结论，
 * 必须扫词。查询与执行的差别在动词，不在副作用。
 */
const QUERY_LEAD = /^\s*(?:Get-[A-Za-z]+|Select-[A-Za-z]+|Test-Path|Resolve-Path|Split-Path|Join-Path|Where-Object|Measure-Object|Format-[A-Za-z]+|ConvertFrom-[A-Za-z]+|ConvertTo-Json|Sort-Object|Group-Object|Compare-Object|Out-String|Write-Output|Get-Command)\b/;
const WRITE_HINT = /(>|>>|\bSet-Content\b|\bAdd-Content\b|\bOut-File\b|\bNew-Item\b|\bRemove-Item\b|\bMove-Item\b|\bCopy-Item\b|\bRename-Item\b)/;

/**
 * POSIX shell 的查询前缀。
 *
 * 为什么必须有这一套：`QUERY_LEAD` 是 PowerShell 的前缀（`Get-*` / `Select-*`），
 * 而真宿主里排查问题时最常用的是 `bash -lc "cat/head/tail/grep ..."`。
 * 审查时实测：`isTextLike({name:"bash", arguments:{command:"cat .state/pending.jsonl"}})`
 * 返回 **false** —— 于是「读日志」被当执行类扫词，读到日志里的 `Error:` 就造一条假假设。
 * 真宿主里我每天要 `cat`/`head` 十几次 jsonl 排查，这条缺陷等于自己给自己喂闸门燃料。
 */
const SHELL_QUERY_LEAD = /^\s*(?:cat|tac|head|tail|grep|egrep|fgrep|rg|ls|ll|find|wc|stat|file|du|df|ps|pgrep|uname|id|whoami|pwd|which|command|type|env|printenv|jq|sed|awk|gawk|xxd|od|hexdump|strings|md5sum|sha1sum|sha256sum|diff|cmp|tree|free|uptime|lsof|ss|netstat|cut|sort|uniq|tr|column|realpath|readlink|basename|dirname|date|cal|less|more|nl|expand|fold|paste|comm|join|split|cksum)\b/;

/**
 * POSIX shell 里"看起来像查询、其实是写入"的写法。
 * `sed -i` / `find -delete` / `find -exec` / `tee` / `perl -i` 都能改文件。
 */
const SHELL_WRITE_HINT = /(?:\s-[a-zA-Z]*i\b|--in-place|\s-delete\b|\s-exec\b|\btee\b|\bsed\s-s\b|\b(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|truncate|install|ln|kill|pkill|dd)\b)/;

/**
 * 跨边界命令：命令只是把请求转给另一个系统，输出是**被观测系统**的数据。
 *
 * 真机样本（2026-11-29，H-149 / H-152 / H-153 三条全是这个形状）：
 *   `wsl.exe aarch64-linux-gnu-gcc -O2 -static -o /mnt/c/.../unshare_test ...; adb.exe -s ... push ...`
 *   `wsl.exe bash /mnt/c/.../work/tmp/t5.sh`
 * 输出里是设备上的 `socket(NETLINK_XFRM) -> -1 errno=13 (Permission denied)`、
 * `unshare -> -1 errno=22 (Invalid argument)` —— 这是**被测内核的返回值**，而命令
 * 本身完全成功（同一批输出里 adb 报 `1 file pushed, 0 skipped`、编译产物 646584 字节带 sha256）。
 * 把它们判成 suspicious-clean，等于说「你成功测出了设备拒绝这个系统调用，所以这个工具坏了」。
 *
 * 第二个真机变体（2026-11-29 21:2x，H-164/H-166）：命令以**绝对路径**开头 ——
 * `C:\Users\...\Note11Tpro\adb.exe -s SOGAGAHM6LDMWO45 shell "..."`。
 * 只认 `^adb` 等于又漏一次，所以前缀允一个"绝对路径 + 分隔符"（也认引号包裹的带空格路径）。
 * 仍然不认相对路径（`node build/adb.js` 这种是本地脚本），也不认名字出现在参数里的情形。
 *
 * 判据同样是**白名单前缀**（宁可漏报）：只有明确列出的跨系统桥才算。不做
 * 「输出里有 errno 就豁免」这类宽匹配 —— 那会把真正在本机失败的编译错误一起放过。
 * 副作用不归这里管：`adb push` 仍然是写操作，由写保护与闸门另判。
 */
const CROSS_BOUNDARY_NAMES = new Set(["wsl", "adb", "fastboot", "edl", "ssh", "scp", "sftp", "telnet"]);

/** 复合形态：名字不是第一个 token，但语义仍是"把请求交给另一个系统"。 */
const CROSS_BOUNDARY_COMPOUND = /^\s*(?:(?:docker|podman)\s+(?:exec|run|compose)|kubectl\s+exec|vagrant\s+ssh)\b/i;

/** 剥掉开头的 `cd xxx &&` / `cd xxx ;` 段落 —— 真机上几乎每条命令都先 cd。 */
function stripCdPrefix(text) {
  let out = String(text ?? "").trim();
  for (let i = 0; i < 8; i += 1) {
    const match = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/i.exec(out);
    if (!match) break;
    out = out.slice(match[0].length);
  }
  return out;
}

/** 取命令的第一个 token，认得引号包裹（`"C:\Program Files\…\adb.exe"` 是一个 token）。 */
function firstToken(text) {
  const s = String(text ?? "").trim();
  for (const quote of ['"', "'"]) {
    if (s.startsWith(quote)) {
      const end = s.indexOf(quote, 1);
      if (end > 0) return s.slice(1, end);
    }
  }
  return s.split(/[\s;&|]+/)[0] ?? "";
}

/**
 * 命令真正在执行哪个程序：剥引号、取路径最后一段、去 `.exe`、转小写。
 *
 * 为什么不能只用正则前缀（2026-11-29 真机两次打脸）：
 *   ① `wsl.exe …` / `adb.exe …` —— 裸名，第一版只认这个；
 *   ② `C:\Users\…\adb.exe -s … shell "…"` —— 绝对路径，第一版漏了；
 *   ③ `"C:\Program Files\platform-tools\adb.exe" shell id` —— 引号包裹的带空格路径，
 *      正则又漏了。三次都是同一个判断（"这条命令是不是把活交给别的系统"）在按字面量猜，
 *      而字面量有无数种写法。改成**先归一化成可执行体名字，再做集合判断**。
 * 好处顺带修掉一个假阳性：`node build/adb.js` 现在 head=`node`，不会被误判成 adb。
 */
function executableHead(text) {
  const token = firstToken(text).replace(/["']/g, "");
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.toLowerCase().replace(/\.exe$/, "");
}

export function isCrossBoundary(execution) {
  const name = canonicalToolName(execution?.name);
  if (name !== "pwsh" && name !== "bash" && name !== "shell") return false;
  const text = stripCdPrefix(commandText(execution));
  if (!text) return false;
  if (CROSS_BOUNDARY_COMPOUND.test(text)) return true;
  return CROSS_BOUNDARY_NAMES.has(executableHead(text));
}

function commandText(execution) {
  const args = execution?.arguments ?? {};
  return String(args.command ?? args.script ?? args.code ?? "").trim();
}

/** 这条调用的输出能否当「数据」看待（不扫失败词、允许 probe-miss）。 */
export function isTextLike(execution) {
  const name = canonicalToolName(execution?.name);
  if (TEXT_ONLY_TOOLS.has(name)) return true;
  // shell 只在命令是查询形态时才算数据。`pwsh -Command "..."` 与 `bash -lc "..."` 都取 command 字段。
  if (name === "pwsh" || name === "bash" || name === "shell") {
    const text = commandText(execution);
    if (!text) return false;
    // 判断「有没有写入动作」时必须先剥掉引号内的内容：
    // `grep -n "rm -rf" lib` 是在**搜索**这个字符串，`rm` 只是参数，一个字节都不会删。
    // 不剥引号的话 `\brm\b` 会命中参数里的字样，于是排查命令被判成写入型。
    // 真机上踩过：想 grep 一下文档里怎么写危险命令，结果先被自己的判据判成执行类。
    const unquoted = text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
    if (WRITE_HINT.test(unquoted)) return false;
    // pwsh 走 PowerShell 前缀表；bash/sh 走 POSIX 前缀表，并额外排除 -i/-exec/-delete/tee 这类写入写法。
    if (name === "pwsh") return QUERY_LEAD.test(text);
    if (SHELL_WRITE_HINT.test(unquoted)) return false;
    return SHELL_QUERY_LEAD.test(text);
  }
  return false;
}

/**
 * 自报告式命令：测试 / 校验 / 类型检查。
 *
 * 它们的输出里**必然**出现失败词 —— 因为被测的就是失败路径。
 * `npm run verify` 全绿时的输出仍然会打印「[PASS] F6 注册失败被提升为 error 级日志」，
 * 甚至打印被测的报错原文。按词面判可疑，等于「测试跑过了所以测试可疑」。
 *
 * 关键区别：这类命令**自带权威判据**，就是退出码。退出码非 0 时早就被判 ERROR 了，
 * 走不到词面扫描这一步；所以「退出码 0 + 自报告命令」时，输出文本只是叙述，不携带新信息。
 *
 * 2026-11-29 补 `node bin/` 与 `node work/tmp/`：本项目自己的脚本用非零退出码表达
 * 「我发现了异常」（`bin/verify-host.mjs` 在 stale-code-needs-restart 时就 exit 1，
 * 那是它的结论，不是它的失败）。这类脚本的输出同样满是被测的失败原文，
 * 按词面判可疑等于「诊断脚本说了真话所以诊断脚本可疑」。
 */
const SELF_REPORTING = /\b(npm\s+(run\s+)?(test|verify|lint|check|build)\b|node\s+--test\b|node\s+test[\/\\]|node\s+bin[\/\\]|node\s+work[\/\\]tmp[\/\\]|pytest\b|go\s+test\b|cargo\s+(test|check|clippy)\b|tsc\b|eslint\b|jest\b|vitest\b)/;

export function isSelfReporting(execution) {
  const text = commandText(execution);
  if (!text) return false;
  return SELF_REPORTING.test(text);
}

/**
 * 「探测没有命中」不是失败（F7）。
 *
 * 真宿主事故：`read .state/config.json`（此文件当时不存在）被记成 failed-run，
 * 而它恰恰是「配置没写进去」这条结论的证据。把 ENOENT 当失败，
 * 会让所有「先探一下有没有」的正常动作都变成闸门燃料。
 *
 * 只对纯读取类生效：写入型/执行型报「不存在」，那是真问题。
 */
const PROBE_MISS = [/ENOENT/i, /no such file/i, /not found/i, /does not exist/i, /不存在/, /找不到/];

/**
 * @param {{name?:string, arguments?:object}} execution 整个 execution（要判 shell 命令形态）
 */
export function isProbeMiss(execution, text, outcome) {
  if (outcome === OUTCOME.OK) return false;
  if (!isTextLike(execution)) return false;
  return PROBE_MISS.some((pattern) => pattern.test(String(text ?? "")));
}

/**
 * 主判定。
 * @param {{name?:string, arguments?:object}} execution
 * @param {any} result 宿主传给 tools/result 的结果对象
 * @returns {{outcome:string, signals:string[], text:string, bytes:number, exitCode:number|undefined}}
 */
export function classifyResult(execution, result) {
  const { text, bytes } = resultText(result);
  // `error: null` 表示「没有错误」，`!== undefined` 会把一个空槽判成失败。
  // 真机上每条成功结果都带 `error: null` 的话，等于每条都建假设、闸门永久收紧。
  const isError = result?.isError === true || result?.error != null;
  // 退出码有两个来源：宿主的 meta.exitCode（可能被序列化成字符串 "1"）与正文里的
  // `[exit code: N]`。先归一化成数字再判 —— `typeof code !== "number"` 会静默漏判
  // 字符串形式的非零退出码，于是 `exit 1` 的命令被判 OK。
  const rawExit = result?.meta?.exitCode ?? extractExitCode(text);
  const exitCode = rawExit === undefined || rawExit === null || rawExit === "" ? undefined : Number(rawExit);
  const code = result?.error?.info?.code ?? exitCode;
  const signals = [];

  if (isError) {
    signals.push(`isError:${result?.error?.info?.code ?? "unknown"}`);
    return { outcome: OUTCOME.ERROR, signals, text, bytes, exitCode };
  }
  if (typeof code === "number" && code !== 0) {
    signals.push(`exit:${code}`);
    return { outcome: OUTCOME.ERROR, signals, text, bytes, exitCode: code };
  }
  if (!text.trim()) {
    signals.push("empty-text");
    return { outcome: OUTCOME.EMPTY, signals, text, bytes, exitCode };
  }
  if (isAllZero(text)) {
    signals.push("all-zero");
    return { outcome: OUTCOME.ALL_ZERO, signals, text, bytes, exitCode };
  }
  if (looksTruncated(text)) {
    signals.push("truncated");
    return { outcome: OUTCOME.TRUNCATED, signals, text, bytes, exitCode };
  }
  // 三类豁免：读取类（输出是文件内容）、自报告命令（退出码即结论）、
  // 跨边界命令（输出是被观测系统的数据）。三者都不该按「本工具失败」记账。
  // 跨边界仍然留痕：gates.jsonl 里能看见「这次词面扫描被豁免了」，不是静默放过。
  const crossBoundary = isCrossBoundary(execution);
  const exempted = isTextLike(execution) || isSelfReporting(execution) || crossBoundary;
  const words = exempted ? [] : suspiciousWords(text);
  if (crossBoundary) {
    // 只在**确实豁免掉了可疑词**时留痕：没豁免任何东西的命令不留，免得把
    // gates.jsonl 撑成每条跨边界命令一行。
    const skipped = suspiciousWords(text);
    if (skipped.length > 0) signals.push(`cross-boundary:${skipped.join("+")}`);
  }
  if (words.length > 0) {
    // 成功退出码 + 失败措辞 = 最危险的一类"假成功"。
    signals.push(...words.map((w) => `word:${w}`));
    return { outcome: OUTCOME.SUSPICIOUS_CLEAN, signals, text, bytes, exitCode };
  }
  return { outcome: OUTCOME.OK, signals, text, bytes, exitCode };
}

/**
 * 从 pwsh/bash 输出里抠 exit code（"[exit code: 3]" 是 DSH 的标准标记）。
 *
 * 只认**末尾**那一个（宿主把它追加在最后一行）。2026-11-29 真机事故（F15）：
 * `node bin/autonomy.mjs resolve …; node bin/autonomy.mjs pending` 的输出里
 * 打印着被关闭假设的**原文**（含旧的 `[exit code: 1]`），旧实现全文搜第一个命中，
 * 于是「关闭假设」这个动作自己被判成 exit:1 → 又建一条新假设 → 关闭它 → 再建……
 * 闸门在自己的排泄物上自养。叙述里的退出码不是本条命令的退出码。
 *
 * 对 `meta.exitCode` 的优先级不变（classifyResult 里 `??` 已经保证）。
 */
export function extractExitCode(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const match = /\[exit code:\s*(-?\d+)\]\s*$/i.exec(line);
    return match ? Number(match[1]) : undefined;
  }
  return undefined;
}

/** 失败类结果是否强制生成待证伪假设 —— 除 OK 之外全部强制。 */
export function needsHypothesis(outcome) {
  return outcome !== OUTCOME.OK;
}

/**
 * 验证分级。
 *
 * L0 免验证：纯读、可重跑、成本 < 10 秒、无副作用
 * L1 抽样：重复批量
 * L2 强制：不可逆 / 结论用于下一步 / 与旧信念冲突 / 异常地好 / 要写进交付物
 *
 * 插件能自动判的是"不可逆"和"异常地好"两类；其余靠模型自报（工具参数里的
 * claim 字段），插件再对自报做审计 —— 自报不填不阻断，但会进 gates.jsonl。
 */
const IRREVERSIBLE_PATTERNS = [
  // 参数是字母组合，顺序不固定：`rm -rf` / `rm -fr` / `rm -R` / `rm -rfv` 都是递归删除。
  // 第一版写的是 `/\brm\s+-rf?\b/`，只认 `-r` 与 `-rf`，把最常见的 `rm -fr` 漏掉了 ——
  // 真宿主里 `rm -fr build` 会被判「可恢复」，这是审查时用真值表抓出来的。
  /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/,
  /\bdel\s+\/[sqf]/i,
  /\bformat\s+[a-z]:/i,
  /\bfastboot\s+(flash|erase|format)\b/i,
  /\bdd\s+if=/i,
  /\bmkfs\b/i,
  /\bgit\s+push\s+.*--force\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bshutdown\b/i,
  // 2026-11-29 移除 `\breboot\b`：设备重启是**可恢复**的 —— `adb reboot` 之后设备还在、
  // 数据还在、能再进去，它恰恰是恢复干净状态的常规手段。把它算不可逆会让每一次设备
  // 调试都被闸门拦住，闸门就成了阻碍而不是保护。
  // 真机证据：一条 `adb reboot` 被拦，理由写着「不可逆」，而那条命令的用途正是重新开始。
  // 不可逆的定义要是「做完就回不来」，不是「听起来吓人」。
  /\breg\s+delete\b/i,
  /\bRemove-Item\b.*-Recurse/i,
  /\bsetprop\s+.*(verifiedboot|selinux)/i,
  /\bflock\b.*\/dev\/block/i,
];

/**
 * 从一次调用里取出"它到底要执行什么"的摘要文本（判级与审计共用）。
 *
 * 和下面的内部 `commandText` 是两件事，别合并：
 *   - `commandText`（内部，3 个字段）：判"这条命令是查询还是写入"、"是不是跨边界"。
 *     它**故意**只看 command/script/code —— 把 path 也算进去会让 `read` 的文件名
 *     影响"这是不是一条可执行命令"，判据就糊了。
 *   - `commandDigest`（导出，7 个字段 + 截断）：判"这是不是不可逆操作"、以及落进
 *     L2 审计行。判不可逆要看得宽（`dd` 可能整条塞在 `input` 里），审计要留得住证据。
 *
 * 为什么审计行必须带命令原文：2026-11-29 自检发现真实库里有 3 条 L2 记录**只有工具名
 * 和 callId、没有命令**——事后既没法复核、也没法补证据，那笔欠账永远清不掉。
 */
export function commandDigest(execution, limit = 400) {
  const args = execution?.arguments;
  if (!args || typeof args !== "object") return "";
  const text = [args.command, args.cmd, args.code, args.path, args.file_path, args.script, args.input]
    .filter((value) => typeof value === "string")
    .join("\n");
  // 截断而不是丢弃：审计行要能看出"是哪一类操作"，不需要完整脚本。
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function isIrreversible(execution) {
  const haystack = commandDigest(execution, Infinity);
  if (!haystack) return false;
  // 「提到」不等于「执行」。排查时最常做的事就是 `grep -n "rm -rf" scripts/`、
  // `grep "dd if=" install.sh` —— 这类命令的**参数里**必然出现不可逆字样，
  // 而它自己一个字节都不改。真机上实测过被自己拦：想 grep 一下文档里怎么写危险命令，
  // 结果闸门说这次调用不可逆。
  //
  // 判据要同时满足三条才豁免：
  //   ① 整条命令是查询形态（isTextLike 为真：以 cat/grep/head/jq… 开头且无写入写法）
  //   ② 不含命令连接符（; && || |）—— 有连接符就可能是「先查再删」
  //   ③ 不含换行 —— 多行脚本是执行，不是查询
  if (!/[;&|\n]/.test(haystack) && isTextLike(execution)) return false;
  return IRREVERSIBLE_PATTERNS.some((pattern) => pattern.test(haystack));
}

/**
 * 闸门等级。
 * @param {{execution:object, outcome:string, conflictsWithBelief?:boolean, selfClaimed?:string, anomaly?:boolean}} input
 */
export function gateLevel(input) {
  const { execution, outcome } = input;
  if (input.selfClaimed === "L2") return { level: "L2", reasons: ["self-claimed"] };
  if (input.conflictsWithBelief) return { level: "L2", reasons: ["conflicts-with-anchor"] };
  if (input.anomaly) return { level: "L2", reasons: ["anomalously-clean"] };
  if (isIrreversible(execution)) return { level: "L2", reasons: ["irreversible"] };
  if (outcome === OUTCOME.SUSPICIOUS_CLEAN) return { level: "L2", reasons: ["suspicious-clean"] };
  if (outcome === OUTCOME.ERROR) return { level: "L1", reasons: ["failed-run"] };
  if (isBatch(execution)) return { level: "L1", reasons: ["batch"] };
  return { level: "L0", reasons: [] };
}

const BATCH_TOOLS = new Set(["pwsh", "bash", "run_code", "shell", "exec"]);

function isBatch(execution) {
  const name = String(execution?.name ?? "");
  if (!BATCH_TOOLS.has(name)) return false;
  const args = execution?.arguments;
  const command = typeof args?.command === "string" ? args.command : typeof args?.code === "string" ? args.code : "";
  // 循环 / 通配 / 多条命令 → 视为批量
  return /\b(for|foreach|while|ForEach-Object|\*)\b/.test(command) || command.split(/[\n;]/).filter(Boolean).length > 2;
}

/**
 * 上下文经济学：这条结果能不能被压缩掉。
 *
 * KPI 是"结论保真度"，不是 token 用量。判据是"删了之后还能不能重建这条推理"：
 * - 可重建（命令本身在上下文里、输出是确定性的）→ 可压
 * - 含数值 / 约束 / 失败原因 / 不可重跑的观测 → 必须 pin
 *
 * 事故：__rb_erase_augmented 的两笔 store 约束被压缩器当"冗长日志"压掉，
 * 后面重复撞了两次只读页崩溃。
 */
const PIN_PATTERNS = [
  /0x[0-9a-f]{4,}/i,
  /\b(E[A-Z]{2,}|EDQUOT|EINVAL|ENOSPC|ENOMEM|EPERM|EACCES|EOPNOTSUPP|EAGAIN)\b/,
  /\b(errno|exit code|segfault|panic|oops|BUG:)\b/i,
  /\b(offset|vaddr|paddr|phys|slab|cred|timer_list|rt_waiter)\b/i,
  // 注意：**不能用 `\b必须\b`**。JS 的 `\b` 以 `\w`（[A-Za-z0-9_]）为界，
  // 中文字符两边都是"非单词"，所以「必须」在中文句子里永远匹配不到边界。
  // 这条曾经让整个中文约束分支静默失效 —— 实测踩到，记在这里。
  /(\bconstraint\b|\binvariant\b|\bmust\b|禁止|不得|必须)/i,
  /\b\d+(\.\d+)?\s*(ms|us|ns|s|bytes?|KB|MB|GB)\b/i,
  // 带标签的数值（length: 4096 / addr=0x4000）。**不**用裸 `\d{4,}`：
  // ls/du/gzip 的输出里每个字节数都是 4 位数，裸规则会把 KPI 稀释成噪声，
  // 保真度指标本身失去意义 —— 宁可漏判一个裸数字，不要制造一条假的"不可压"。
  /\b(addr|address|offset|length|len|size|count|index|handle|id)\s*[:=]\s*\d/i,
];

export function pinReasons(text) {
  const hits = new Set();
  for (const pattern of PIN_PATTERNS) {
    const match = pattern.exec(text);
    if (match) hits.add(match[0].slice(0, 40));
  }
  return [...hits];
}

/**
 * 「通用词 pin」：能说明这条结果不该压，但**不能**说明它已被锚点重建。
 *
 * 两个用途必须分开 —— 这是 2026-11-30 第十一轮审查的结论。
 * 判定「该不该压」时宽是安全的：含「必须 / exit code / offset」的结果确实可能
 * 带着约束，宁可多留一条。
 * 判定「已覆盖」时宽是危险的：写一条锚点，只要正文里有「必须」，就会跟账本里
 * 几百条产生交集，把从没被重建过的条目一次性标成已覆盖。
 * 实测：3538 条账本里 454 条「已覆盖」，其中 201 条只靠这类词命中；fidelity
 * 因此从真实的 0.071 虚报成 0.128。
 *
 * 所以同一个集合不能当两把尺子用：pinReasons() 照旧宽，覆盖判定另用一把
 * （discriminatingPins）。
 */
export const GENERIC_PINS = new Set([
  "必须",
  "禁止",
  "不得",
  "constraint",
  "invariant",
  "must",
  "exit code",
  "errno",
  "panic",
  "oops",
  "segfault",
  "BUG:",
  "offset",
  "vaddr",
  "paddr",
  "phys",
  "slab",
  "cred",
  "timer_list",
  "rt_waiter",
]);

/**
 * 已知的 errno 名（含 socket 层最常见的那几个）。
 *
 * 存在的理由：全大写缩写（EXIT / EOF / ELF）是简称，指向不了具体观测；而 ENOENT / EACCES
 * 指向的是一次具体的失败成因，是真凭据。第 50 轮首版用 `^[A-Z]{2,6}$` 一刀切把 ENOENT 也杀了，
 * 现有守卫 `test/coverage.test.mjs` 立刻抓到 —— 所以这张表必须有，且宁可长不可含糊。
 */
export const KNOWN_ERRNO = new Set([
  "EPERM", "ENOENT", "ESRCH", "EINTR", "EIO", "ENXIO", "E2BIG", "ENOEXEC", "EBADF", "ECHILD",
  "EAGAIN", "ENOMEM", "EACCES", "EFAULT", "EBUSY", "EEXIST", "EXDEV", "ENODEV", "ENOTDIR", "EISDIR",
  "EINVAL", "ENFILE", "EMFILE", "ENOTTY", "ETXTBSY", "EFBIG", "ENOSPC", "ESPIPE", "EROFS", "EMLINK",
  "EPIPE", "ERANGE", "ENOSYS", "ENOTEMPTY", "ELOOP", "EADDRINUSE", "EADDRNOTAVAIL", "ENETUNREACH",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "EPROTO", "ENAMETOOLONG", "EOVERFLOW",
]);

/**
 * 这个 pin 有没有辨识度：能不能一提到它，就大致指向具体哪条观测。
 * 大小写都不认，中文通用词直判。
 */
export function isDiscriminatingPin(pin) {
  const text = String(pin ?? "").trim();
  if (!text) return false;
  if (GENERIC_PINS.has(text)) return false;
  if (GENERIC_PINS.has(text.toLowerCase())) return false;
  // 纯大写字母缩写不是判别量值（第 50 轮实测：EXIT / EOF / ELF / END / ERR / EVAL
  // 这六个词在 639 条未覆盖的 ok 行里出现 125 次，把它们当「删了就重建不了」
  // 的凭据，等于说「这段文本里出现过 EXIT 三个字母」。判别量值必须是能指向一次
  // 具体观测的数字型 token：地址、偏移、计数、体积。
  // 全大写缩写（EXIT / EOF / ELF）是简称不是量值 —— 但 **errno 是例外**：
  // ENOENT(EACCES/EISDIR…) 指向一次具体的失败成因，是真凭据。
  // 第 50 轮首版用 ^[A-Z]{2,6}$ 一刀切，把 ENOENT 也杀了，
  // 现有守卫立刻抓到（「errno 应当留下」）—— 缩写与错误码必须分开认。
  if (KNOWN_ERRNO.has(text)) return true;
  if (/^[A-Z]{2,6}$/.test(text)) return false;
  return true;
}

/** 只留下有辨识度的 pin。空数组表示「这条记录拿不出可核对的凭据」。 */
export function discriminatingPins(pins) {
  return [...new Set((pins ?? []).filter((pin) => isDiscriminatingPin(pin)))];
}

/**
 * 失败证据的结构化类别 —— 「一类错误一条锚点」的重建单位。
 *
 * 动机（第 50 轮实测，4010 条账本）：866 条失败证据按**文本**签名聚成 730 类，
 * 要覆盖 80% 需要 437 条锚点 —— 等于逐条写，不现实也不该做。
 * 但按**错误码**分只有 16 类、覆盖 58%，补齐常见工具错误后可到 80%+。
 * 所以重建的单位应当是「一类错误」，而不是「一行输出」。
 *
 * 顺序即优先级：更具体的错误码排在更宽的模式前面（SSRF 比 exit code 具体，
 * 否则「SSRF 失败」会因为同一行里还有 exit code 而被归成exit-nonzero）。
 * 返回 null 表示没认出结构化错误码，这类行仍按单条欠账处理。
 */
export const FAILURE_CLASSES = Object.freeze([
  ["ssrf-blocked", /SSRF blocked/i],
  ["control-preempted", /CONTROL_PREEMPTED|USER_CONTROL/],
  ["sandbox-denied", /sandbox|拒绝访问|Access is denied/i],
  ["edit-not-found", /old_string was not found|FS_EDIT_NOT_FOUND/i],
  ["tool-timeout", /tool call (?:timed out|aborted)|已超时/i],
  ["unknown-tool", /unknown tool|UNKNOWN_TOOL|is not a function|not a function/i],
  ["fetch-failed", /fetch failed|Failed to fetch/i],
  // 参数校验类：一个类别装下「调用形状不对」的所有形态。
  // 第 50 轮实测：cordis_inspect_query 传 input 为字符串时报 `rejected input: "input" must be an object`，
  // 36 条全落在未分类里 —— 它们成因相同（参数形状错），修法也相同（换成对象/补必填字段），
  // 拆成十几个类别只会让覆盖表变成同义词清单。
  ["mcp-arg", /Either loc or label must be provided|rejected input|must be an object|missing required|unknown field|参数校验|is not allowed/i],
  ["mcp-error", /Error calling tool|MCP error|mcp__\w+.*Error/i],
  ["syntax-error", /SyntaxError|SyntaxWarning|Traceback \(most recent call last\)|Expected '.*', got/i],
  ["assertion", /AssertionError|ℹ fail [1-9]|✖ .*failing|not ok \d+/],
  ["git-error", /fatal: |error: pathspec|not a git repository|LF will be replaced by CRLF/i],
  ["curl-error", /curl: \(\d+\)|Failed to connect|Could not resolve host/i],
  ["npm-error", /npm (?:ERR!|error)|ELIFECYCLE/i],
  ["json-parse", /JSON\.parse|Unexpected token|Unexpected end of JSON/i],
  ["eisdir", /\bEISDIR\b/],
  ["enoent", /\bENOENT\b/],
  ["eacces", /\bEACCES\b|operation not permitted/i],
  ["eexist", /\bEEXIST\b/],
  ["ls-cannot-access", /cannot access|No such file or directory|ENOTDIR/i],
  ["not-found-cmd", /command not found|is not recognized/i],
  ["vscode-help", /Usage: vscode-cli|DiagnosticSeverity enum/i],
  ["suspicious-source-line", /^(?:const|let|var|function|class|import|export)\s/],
  ["exit-nonzero", /\[exit code: [1-9]\d*\]/],
]);

/** 错误类别名的全集（供「拼错的名字不许静默生效」这类校验用）。 */
export const FAILURE_CLASS_NAMES = Object.freeze(FAILURE_CLASSES.map(([name]) => name));

/** 从一段文本认出结构化错误类别名；认不出返回 null。 */
export function classifyFailure(text) {
  const value = String(text ?? "");
  if (!value) return null;
  for (const [name, pattern] of FAILURE_CLASSES) if (pattern.test(value)) return name;
  return null;
}

/**
 * 「不可重跑」信号：这些内容出现即说明「重跑同一条命令得不到同样的值」。
 *
 * 与 pins 的区别：pins 回答「这段文本里有什么像数字的东西」，这里回答
 * 「这段文本里有没有一次性的量值」。前者宽、后者严，缺一不可 ——
 * 第 50 轮实测：按 pins 判不可压让分母涨到 4000 条，其中 2198 条的理由只是
 * 「含 exit code / 5s / count=6」，而这些全是重跑即得的确定性输出。
 */
export const UNREBUILDABLE_SIGNALS = Object.freeze([
  ["iso-timestamp", /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/],
  ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ["git-sha", /\b[0-9a-f]{40}\b/],
  ["hex-address", /\b0x[0-9a-f]{6,}\b/i],
  ["elapsed-ms", /\b\d+(?:\.\d+)?\s*ms\b/],
  ["pid", /\bpid[:\s=]*\d{2,}\b/i],
]);

/** 这段文本命中了哪些「不可重跑」信号（类别名数组，按表序）。 */
export function unrebuildableSignals(text) {
  const value = String(text ?? "");
  if (!value) return [];
  return UNREBUILDABLE_SIGNALS.filter(([, pattern]) => pattern.test(value)).map(([name]) => name);
}

/**
 * 约束措辞 —— 出现即说明这段文本是**推理的约束**，不是可重跑的输出。
 *
 * 判「能不能压」与判「锚点能不能认领」是两件事，用两张表：
 * `GENERIC_PINS` 是认领用的宽剔除表（offset / 必须 在里面，防止空锚点凭空认领），
 * 而这里判的是文本本身有没有承载顺序/不变量 —— 那些词恰恰是强信号。
 */
export const CONSTRAINT_PINS =
  /必须|顺序(?:颠倒|不对|错|约束)|不可逆|否则|约束|不变量|禁止|不许|只能|先.{0,12}再|offset|偏移/;

/**
 * 只有「实测耗时」这一种一次性信号，且没有别的不可重跑信号。
 *
 * 单次耗时值没有决策价值：重跑一次就得到新值，而有意义的中位数已经由
 * `tools.json` 的 `durations` 记录（第 46 轮）。把它算进「不可压」会让分母
 * 被测试输出灌满 —— 实测 296 条，占全部不可重跑信号的 50%。
 */
export function isLatencyOnly(text) {
  const signals = unrebuildableSignals(text);
  return signals.length === 1 && signals[0] === "elapsed-ms";
}

/**
 * @param {{text:string, outcome:string, reversible:boolean, textLike?:boolean}} input
 * reversible: 这条结果能否靠重跑同一条命令重建
 * textLike:   这条结果是不是「读出来的文本」（read / grep / 查询类 shell）。
 *              成功读到的文本永远可重建 —— 文件还在原处，随时能重读。它里面的
 *              行号、表格、地址都不是「推理的中间结果」，把它们算进不可压会让
 *              KPI 的分母被文档灌满（真机实测 580 条不可压里一大半是 read 读
 *              design.md 读出来的行），保真度永远是 0%，指标就失去了意义。
 *              注意顺序：**失败优先** —— 读取失败的证据（「当时没读到」）重跑
 *              得不到，仍然不可压。豁免只给成功的读取。
 *
 * 判据顺序（第 50 轮定稿，每一级都有实测依据）：
 *   1. 失败 → 不可压（失败证据重跑得不到），并带上 errorClass 供「按类重建」
 *   2. 成功读到的文本 → 可压（文件还在）
 *   3. 只有实测耗时 → 可压（中位数已记在 tools.json）
 *   4. 有**判别性**的 pin → 不可压（真的一次性量值：偏移、错误码、sha）
 *   5. reversible === false → 不可压
 *   6. 其余 → 可压
 *
 * 第 4 步是第 50 轮的关键改动：原来是 `pins.length > 0`（任何数字都算），
 * 结果 2198 条「不可压」的理由只是「含 exit code / 5s / count=6」。
 * 用 discriminatingPins 与 textLike 豁免同一个论证：宽尺子当「该不该留」的
 * 建议可以，当「删了就重建不了」的判决不行。
 */
export function compressible(input) {
  const text = String(input.text ?? "");
  const pins = pinReasons(text);
  if (input.outcome !== OUTCOME.OK) {
    return { compressible: false, reason: "failure-evidence", pins, errorClass: classifyFailure(text) };
  }
  if (input.textLike === true) return { compressible: true, reason: "rebuildable-text", pins };
  // 约束措辞排在耗时豁免之前（第 50 轮场景 3 抓到）：一段文本里只要出现
  // 「必须 / 顺序 / 否则 / 约束 / offset」这类词，它就是一条推理约束 ——
  // 哪怕同时只有一个 3.2ms 的耗时数字，也不能拿「耗时没价值」当借口压掉。
  // 注意 offset / 必须 在 GENERIC_PINS 里（那是锚点认领用的宽剔除表），
  // 两张表的语义不同：判「能不能压」时它们是强信号，判「锚点能不能认领」时才是弱信号。
  if (CONSTRAINT_PINS.test(text)) {
    return { compressible: false, reason: "carries-numbers-or-constraints", pins, signals: unrebuildableSignals(text) };
  }
  if (input.reversible !== false && isLatencyOnly(text)) {
    return { compressible: true, reason: "rebuildable-latency", pins };
  }
  if (discriminatingPins(pins).length > 0) {
    return { compressible: false, reason: "carries-numbers-or-constraints", pins, signals: unrebuildableSignals(text) };
  }
  if (input.reversible === false) return { compressible: false, reason: "not-rebuildable", pins };
  return { compressible: true, reason: "rebuildable-output", pins };
}

/**
 * 锚点关联评分。
 *
 * 不用向量（本机没有 embedding 端点保证），用可解释的三因子：
 *   triggerOverlap  — 触发词重叠（权重最高，这是将来想起它的入口）
 *   domainMatch     — 同域
 *   tokenOverlap    — 概念词集合 Jaccard
 *
 * 刻意不做纯关键词匹配：要求至少两个因子同时非零才算"有关联"，
 * 否则每条锚点都会跟所有其它锚点微弱相关，等于没有关联。
 */
export function associationScore(a, b) {
  const ta = new Set((a.triggers ?? []).map(norm));
  const tb = new Set((b.triggers ?? []).map(norm));
  const sharedTriggers = [...ta].filter((t) => tb.has(t));
  const triggerOverlap = ta.size && tb.size ? sharedTriggers.length / Math.min(ta.size, tb.size) : 0;

  const domainMatch = a.domain && b.domain && a.domain === b.domain ? 1 : 0;

  const ka = keywords(`${a.fact ?? ""} ${a.title ?? ""}`);
  const kb = keywords(`${b.fact ?? ""} ${b.title ?? ""}`);
  const inter = [...ka].filter((k) => kb.has(k));
  const union = new Set([...ka, ...kb]);
  const tokenOverlap = union.size ? inter.length / union.size : 0;

  const signals = [];
  if (triggerOverlap > 0) signals.push("trigger");
  if (domainMatch) signals.push("domain");
  if (tokenOverlap >= 0.15) signals.push("token");

  const score = 0.55 * triggerOverlap + 0.25 * domainMatch + 0.2 * tokenOverlap;
  return { score: Number(score.toFixed(4)), signals, related: signals.length >= 2, sharedTriggers };
}

function norm(value) {
  return String(value ?? "").trim().toLowerCase();
}

const STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "not", "但是", "我们", "这个", "一个",
  "的", "了", "是", "在", "有", "和", "就", "不", "也", "这", "那", "可以", "没有",
]);

function keywords(text) {
  const tokens = String(text)
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff_]+/)
    .filter((token) => token.length >= 2 && !STOP.has(token));
  return new Set(tokens);
}

/** 进度节拍：每 N 步该报一次进度。 */
export function shouldReportProgress(step, everyN) {
  if (!Number.isFinite(step) || step <= 0) return false;
  const n = Math.max(1, Math.trunc(everyN));
  return step % n === 0;
}
