// 第 23 轮审查：时间戳在「存储」与「展示」两端被当成同一件事了吗？
//
// 事故现场（2026-11-30 23:1x）：状态里所有时间都是 `toISOString()`（UTC），而展示层有
// 两种写法混用 —— 有的明确标「（UTC）」，有的直接 `slice(0, 19).replace("T", " ")`。
// 本机 UTC+8，后者把下午 15:31 写成「07:31」，跨日还会差一天，而读者没有任何线索。
// 同一份报告里两种口径并存比全用错更难发现：标了的那几条会让人以为全都标了。
//
// 这组测试锁两件事：① `lib/core/time.js` 的行为 ② 源码里不许再出现「假本地截断」。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fmtLocalTime, fmtSpan, localZoneLabel } from "../lib/core/time.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");

test("fmtLocalTime 输出本地时间，而不是把 UTC 原样截断", () => {
  const iso = "2026-11-30T07:31:00.000Z";
  const shown = fmtLocalTime(iso, { seconds: true });
  // 不写死 "15:31"：断言"等于把同一时刻按本地时区渲染的结果"，
  // 这样在 UTC+0 的机器上也成立，测的是行为而不是我这台机器的时区。
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  const expected = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  assert.equal(shown, expected);
  if (d.getTimezoneOffset() !== 0) {
    assert.notEqual(shown.slice(11, 16), "07:31", "本机不是 UTC+0 时，绝不能显示成 UTC 的 07:31");
  }
});

test("fmtLocalTime：坏值原样返回，绝不悄悄换成当前时间", () => {
  assert.equal(fmtLocalTime(null), "—");
  assert.equal(fmtLocalTime(undefined), "—");
  assert.equal(fmtLocalTime(""), "—");
  assert.equal(fmtLocalTime("不是时间"), "不是时间");
  const now = fmtLocalTime(new Date().toISOString());
  assert.notEqual(fmtLocalTime("2026-13-45T99:99:99Z"), now, "解析失败不能显示成现在");
});

test("fmtLocalTime：dateOnly 只给日期", () => {
  assert.match(fmtLocalTime("2026-11-30T07:31:00.000Z", { dateOnly: true }), /^\d{4}-\d{2}-\d{2}$/);
});

test("fmtSpan：一分钟以内说「刚刚」，不显示「0 分钟前」", () => {
  const now = "2026-11-30T12:00:00.000Z";
  assert.equal(fmtSpan("2026-11-30T11:59:30.000Z", now), "刚刚");
  assert.equal(fmtSpan("2026-11-30T11:40:00.000Z", now), "20 分钟前");
  assert.equal(fmtSpan("2026-11-30T09:00:00.000Z", now), "3 小时前");
  assert.equal(fmtSpan("2026-11-28T12:00:00.000Z", now), "2 天前");
  assert.equal(fmtSpan("坏值", now), "—");
});

test("localZoneLabel 说得出本机偏移，且带 UTC 字样", () => {
  const label = localZoneLabel();
  assert.match(label, /^本地时间( UTC[+-]\d+(:\d{2})?)?$/);
});

test("源码里不许再有「假本地截断」：时间只能从 lib/core/time.js 出（第 23 轮）", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".state") continue;
        walk(full);
        continue;
      }
      if (!/\.(js|mjs)$/.test(entry.name)) continue;
      if (full.endsWith(path.join("core", "time.js"))) continue; // 定义处豁免
      const src = fs.readFileSync(full, "utf8");
      const lines = src.split("\n");
      lines.forEach((line, i) => {
        // 只看真正的时间截断：slice(0,16/19) 后面跟着 replace("T", " ")，
        // 或者 slice 前面是明显的时间字段名。普通字符串截断不在此列。
        const isTimeSlice = /\.slice\(0,\s*1[69]\)\s*\.replace\("T"/.test(line);
        const isFieldSlice = /(?:ts|At|lastSuccess|firstAt|lastAt)['")]?\s*\)?\.slice\(0,\s*1[69]\)/.test(line);
        if (isTimeSlice || isFieldSlice) {
          offenders.push(`${path.relative(PKG_ROOT, full)}:${i + 1}  ${line.trim()}`);
        }
      });
    }
  };
  walk(path.join(PKG_ROOT, "lib"));
  walk(path.join(PKG_ROOT, "bin"));
  assert.deepEqual(offenders, [], `这些地方又把 UTC 当本地显示了，改用 fmtLocalTime：\n${offenders.join("\n")}`);
});
