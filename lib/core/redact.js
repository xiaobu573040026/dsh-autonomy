/**
 * redact.js —— 往永久账本里写之前，先把凭据从文本里抹掉。
 *
 * 为什么需要它（第 33 轮实测，2026-12-01）：
 *   闸门把失败命令的**原文**写进 `gates.jsonl` / `pending.jsonl`，
 *   证据账本把命令输出摘要（`head`）写进 `evidence-ledger.jsonl`。
 *   我自己在发布脚本里用 `https://x-access-token:<TOKEN>@github.com/...` 注入凭据，
 *   于是 **GitHub token 明文**就落进了这三个永久文件（实测 14 处：pending 3、gates 2、
 *   evidence-ledger 9）。`.state` 不进发布包（所以没上传 GitHub），
 *   但它在本机磁盘上一直躺着 —— 一个能被读到的 token 就等于仓库的完全控制权。
 *
 * 判据：**账本要记的是「发生了什么」，不是「用了哪个秘密」。**
 *   把 `https://x-access-token:ghp_xxx@github.com` 抹成
 *   `https://x-access-token:***@github.com`，证据照样成立
 *   （看得出用了 token 注入 URL、哪个仓库、什么时刻），而秘密消失了。
 *
 * 误伤的边界（重要）：只抹「看起来像真凭据」的值。
 *   `const token = process.env.GITHUB_TOKEN`、`const token = require("fs")…`
 *   这类**代码**里出现的 token 字样必须原样保留 —— 账本里存代码片段是常事，
 *   把它们抹掉会把证据变成不可读。所以 key=value 那条规则要求：
 *   值里不能有空格、点、括号、引号（排除 `process.env.X`、函数调用、模板串），
 *   而且长度至少 12 —— 短值不一定是秘密，长代码一定是代码。
 *
 * 第二件事（第 34 轮实测，2026-12-02）：**宿主注入的工作目录前缀**也要剥掉。
 *   宿主把 `[cwd: resolvedFrom="C:\Users\SGY666\Desktop\Note11Tpro"; cwdSource="workingDirectory"] `
 *   拼在每条命令摘要的最前面 —— 实测这段固定 91 字符，而 `head()` 只截
 *   200/400/500/800 字符，被切掉的正是命令开头（evidence-ledger 83% 的记录带前缀、
 *   77% 顶到 500 上限）。前缀每次都一样、换机器就没意义，是纯噪音。
 *   剥掉之后同样的预算能多装 91 字符真内容。
 *   判据：**账本要记的是「这一步做了什么」，不是「宿主当时站在哪个目录」。**
 */

/** 私钥整块（多行）：整体替换。 */
const PRIVATE_KEY = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
/** Authorization: Bearer xxx / Basic xxx。 */
const AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g;
/** URL 里的 user:pass@ —— 只抹密码那一段，保留用户名（用户名也是证据）。 */
const URL_CREDENTIAL = /(https?:\/\/[^\s\/@:"\\]{1,64}):[^\s\/@"\\]{4,}@/g;
/** GitHub 各类 token（gho_/ghp_/ghu_/ghs_/ghr_、github_pat_）。 */
const GITHUB_TOKEN = /\bgh[pousr]_[A-Za-z0-9]{16,}/g;
const GITHUB_PAT = /\bgithub_pat_[A-Za-z0-9_]{16,}/g;
/** query 里的 token/key/secret：本地 Web 控制台的访问令牌长这样。 */
const QUERY_SECRET = /([?&](?:token|access_token|auth|api[_-]?key|key|secret|password)=)[^\s&"'\\)]{6,}/gi;
/** key=value 形态：值必须像真凭据（见文件头「误伤的边界」）。 */
const KEY_VALUE_SECRET =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|auth[_-]?token|access[_-]?token)\b(\s*[:=]\s*)(["']?)([^\s"'.,;()\[\]{}$@\/]{12,})\3/gi;

export const REDACTED = "***";

/**
 * 宿主注入的工作目录前缀。
 *
 * 历史形态不止一种（第 50 轮实测，4010 条账本里 1716 条被污染、占 43%）：
 *   [cwd: resolvedFrom="C:\..."; cwdSource="workingDirectory"]      ← 有引号（当前）
 *   [cwd: resolvedFrom=C:\...; cwdSource=workingDirectory.]         ← 无引号 + 句点
 * 旧正则只认第一种，于是第二种形态在账本里一直留着 91 字符的前缀，
 * 把 head 的真正内容挤出了 500 字符的窗口 —— 账本因此变得不可读，
 * 也读不出「这条欠账到底是什么」。
 *
 * 因此改判据：只要以 `[cwd:` 开头，就剥到**第一个** `]` 为止（`\s*` 连带后面空白）。
 * 路径里出现 `]` 的概率极低；万一出现，多剥一段也远好过留一条读不出内容的前缀。
 */
const HOST_CWD_PREFIX = /^\[cwd:[^\]]*\]\s*/;

/**
 * 剥掉宿主注入的工作目录前缀。
 *
 * 只剥**开头一次**（宿主就加在那儿）；文本中间的同类片段是命令原文的一部分，
 * 留着才算现场。返回新字符串，不改原对象。
 * @param {unknown} text
 * @returns {string}
 */
export function stripHostCwdPrefix(text) {
  if (typeof text !== "string" || text.length === 0) return typeof text === "string" ? text : "";
  return text.replace(HOST_CWD_PREFIX, "");
}

/**
 * 把一段文本里的凭据抹掉。返回新字符串，不改原对象。
 * @param {unknown} text
 * @returns {string}
 */
export function redact(text) {
  if (typeof text !== "string" || text.length === 0) return typeof text === "string" ? text : "";
  return text
    .replace(PRIVATE_KEY, "-----BEGIN $1PRIVATE KEY----- *** -----END $1PRIVATE KEY-----")
    .replace(AUTH_HEADER, "$1 " + REDACTED)
    .replace(URL_CREDENTIAL, "$1:" + REDACTED + "@")
    .replace(GITHUB_PAT, "github_pat_" + REDACTED)
    .replace(GITHUB_TOKEN, "gh*_" + REDACTED)
    .replace(QUERY_SECRET, "$1" + REDACTED)
    .replace(KEY_VALUE_SECRET, "$1$2$3" + REDACTED + "$3");
}

/**
 * 递归脱敏一个 JSON 值（对象/数组/字符串）。
 * 只动**值**，不动键名 —— 键名是判据的一部分（`coveredBy`、`command` 都有意义）。
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactValue(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactValue(item);
    return out;
  }
  return value;
}

/**
 * 判断一段文本里是否还有「没被抹掉的凭据」。
 * 清理历史账本时用它来确认：抹完之后到底还剩多少。
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasSecret(text) {
  if (typeof text !== "string" || text.length === 0) return false;
  // 用 search 而不是 test：带 g 标志的正则 test() 会推进 lastIndex，
  // 同一个正则连着调两次，第二次的结论就是错的（这是 JS 里最容易漏的一种状态泄漏）。
  return (
    text.search(PRIVATE_KEY) >= 0 ||
    text.search(AUTH_HEADER) >= 0 ||
    text.search(URL_CREDENTIAL) >= 0 ||
    text.search(GITHUB_PAT) >= 0 ||
    text.search(GITHUB_TOKEN) >= 0 ||
    text.search(QUERY_SECRET) >= 0 ||
    text.search(KEY_VALUE_SECRET) >= 0
  );
}
