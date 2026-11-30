/**
 * 时间展示的唯一出口（第 23 轮审查补，2026-11-30）。
 *
 * 事故现场：状态里所有时间都是 `new Date().toISOString()`（UTC），而展示层有两种写法混用 ——
 * 有的明确标了「（UTC）」（`report.js:208`、`uptime.js:128`），有的直接
 * `slice(0, 19).replace("T", " ")`（`selfaudit.js:361`、`pack.js:272`、`triage.js:290`、
 * `bin/autonomy.mjs:345`）。在 UTC+8 的机器上，后者把下午 15:31 写成「07:31」，
 * 跨日时还会差一天，而读者没有任何线索知道那是 UTC —— 同一份报告里两种口径并存，
 * 比全用错还难发现，因为「有标注的那几条」会让人以为全都标了。
 *
 * 约定（改这里之前先读）：
 *   1. **存储**一律 ISO-8601 UTC（`toISOString()`）。排序、比较、跨机器传递都靠它，
 *      不许为了「好看」把本地时间写进状态文件 —— 那会让同一份状态在不同时区的机器上
 *      排序不同（bi-temporal 那一课就是这么来的）。
 *   2. **给人看**一律走这里，输出本地时间；文案里要说明这是本地时间（见 `localZoneLabel`）。
 *   3. 需要机器可读就原样给 ISO 字符串，不要自己 `slice` —— 截断后的字符串既不是合法
 *      ISO，也丢掉了时区信息。
 */

/** 本机时区相对 UTC 的偏移文案，如 `本地时间 UTC+8`。时区未知时只说「本地时间」。 */
export function localZoneLabel(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  if (!Number.isFinite(offset) || offset === 0) {
    return offset === 0 ? "本地时间 UTC+0" : "本地时间";
  }
  const sign = offset > 0 ? "+" : "-";
  const abs = Math.abs(offset);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return `本地时间 UTC${sign}${hours}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""}`;
}

/**
 * 把 ISO 时间渲染成本地时间 `YYYY-MM-DD HH:mm`（`seconds` 为真则带秒）。
 *
 * 无法解析的值原样返回 —— 展示层不该因为一条坏时间戳就抛错或显示 `NaN`，
 * 但也不该把它悄悄换成当前时间（那是最坏的：读者以为时间有效）。
 */
export function fmtLocalTime(iso, { seconds = false, dateOnly = false } = {}) {
  if (iso === null || iso === undefined || iso === "") return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (dateOnly) return day;
  const clock = `${p(d.getHours())}:${p(d.getMinutes())}${seconds ? `:${p(d.getSeconds())}` : ""}`;
  return `${day} ${clock}`;
}

/**
 * 两个时间点之间的跨度，给人看的短文案。
 *
 * 为什么不用 `Math.round` 直接除：跨度是「多久以前」而不是「精确差值」，
 * 取整方向会影响「刚发生」和「一小时前」的边界，所以统一向下取整并把
 * 一分钟以内的写成「刚刚」—— 显示「0 分钟前」等于没说。
 */
export function fmtSpan(fromIso, toIso = new Date().toISOString()) {
  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "—";
  const ms = Math.max(0, to - from);
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
