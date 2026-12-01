// 第 34 轮守卫：账本格式语义必须自洽。
//
// 这个测试守住三条线：
//   ① 账本里出现的每个字段名，都必须在 docs/state-schema.md 里有登记；
//   ② 源码里不许再写「旧的多义字段名」（openCount / reasons / open）；
//   ③ 时间戳格式统一成 ISO 毫秒 UTC，临时文件不许留在永久目录里。
//
// 为什么要有它：第 34 轮审计发现 54 个字段零文档、`open` 一个词 5 种含义、
// `head()` 的截断预算被宿主 cwd 前缀吃掉 —— 这些都是「写下来没人看得懂」的病。
// 一次审计解决不了问题，得有断言守着，不然下一轮改代码又改回去了。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { sweepStaleTemps, writeAtomic } from "../lib/core/store.js";
import { stripHostCwdPrefix } from "../lib/core/redact.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC = path.join(ROOT, "docs", "state-schema.md");
const STATE = path.join(ROOT, ".state");
const TMP = path.join(ROOT, ".test-tmp", "state-schema");

const doc = fs.readFileSync(DOC, "utf8");

/** 字典收录的标识符：表格单元格里反引号包裹的纯标识符（值域词也算）。 */
function dictTokens() {
  const out = new Set();
  for (const line of doc.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    for (const m of line.matchAll(/`([A-Za-z][A-Za-z0-9]*)`/g)) out.add(m[1]);
  }
  return out;
}

/** 账本里真实出现过的字段名。 */
function stateKeys() {
  const keys = new Set();
  const files = [];
  if (!fs.existsSync(STATE)) return null;
  for (const name of fs.readdirSync(STATE)) {
    const full = path.join(STATE, name);
    if (fs.statSync(full).isFile() && name.endsWith(".jsonl")) files.push(full);
  }
  const anchorsDir = path.join(STATE, "anchors");
  if (fs.existsSync(anchorsDir)) {
    for (const name of fs.readdirSync(anchorsDir)) {
      if (name.endsWith(".jsonl")) files.push(path.join(anchorsDir, name));
    }
  }
  for (const name of ["index.json", "kpi.json", "steps.json", "tools.json", "registration.json"]) {
    const full = path.join(STATE, name);
    if (fs.existsSync(full)) files.push(full);
  }
  const eat = (obj) => {
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const k of Object.keys(obj)) keys.add(k);
    }
  };
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (file.endsWith(".jsonl")) {
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
          eat(JSON.parse(t));
        } catch {
          // 坏行是另一条测试的事（readJsonl 会报 skipped），这里不重复断言。
        }
      }
    } else {
      try {
        eat(JSON.parse(text));
      } catch {
        /* 坏 JSON 跳过 */
      }
    }
  }
  return keys;
}

test("语义字典存在，且六个账本小节都在", () => {
  for (const section of ["## 1.", "## 2.", "## 3.", "## 4.", "## 5.", "## 6.", "## 7."]) {
    assert.ok(doc.includes(section), `字典缺少小节 ${section}`);
  }
  assert.ok(doc.includes("ISO 毫秒 UTC"), "字典必须写明时间戳格式");
  assert.ok(!/TODO|待补|TBD/.test(doc), "字典里不许留占位（TODO/待补/TBD）");
});

test("账本里出现的每个字段名，字典里都必须登记", (t) => {
  const keys = stateKeys();
  if (!keys) {
    t.skip("仓库里没有 .state，跳过字段覆盖检查");
    return;
  }
  const tokens = dictTokens();
  const missing = [...keys].filter((k) => !tokens.has(k)).sort();
  assert.deepEqual(missing, [], `这些字段没写进 docs/state-schema.md：${missing.join(", ")}`);
});

test("源码里不许再写旧的多义字段名", () => {
  const files = ["lib/index.js", "lib/core/gate.js", "lib/core/economics.js", "lib/core/report.js"];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!src.includes("openCount"), `${rel} 还有 openCount（应改名 openHypotheses）`);
    assert.ok(
      !/\breasons\s*:/.test(src),
      `${rel} 还有对象键 reasons:（账本里判级理由叫 levelReasons；row.reasons 只许读不许写）`,
    );
  }
});

test("多义词表必须覆盖这五个曾经一词多义的字段", () => {
  for (const word of ["open", "openCount", "reasons", "status", "reason"]) {
    assert.ok(
      new RegExp(`\\| \`${word}\` \\|`).test(doc),
      `多义词表缺少 ${word}`,
    );
  }
});

test("账本里的时间戳一律 ISO 毫秒 UTC", (t) => {
  const keys = stateKeys();
  if (!keys) {
    t.skip("仓库里没有 .state，跳过时间戳格式检查");
    return;
  }
  const TIME_FIELDS = [
    "ts",
    "createdAt",
    "updatedAt",
    "lastSeen",
    "validFrom",
    "validUntil",
    "usedAt",
    "reopenedAt",
    "evidenceAt",
    "coveredAt",
  ];
  const ISO_MS_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  let checked = 0;
  const bad = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) {
        if (name === "kb") continue;
        walk(full);
        continue;
      }
      if (!name.endsWith(".jsonl")) continue;
      for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        let row;
        try {
          row = JSON.parse(t);
        } catch {
          continue;
        }
        if (!row || typeof row !== "object") continue;
        for (const field of TIME_FIELDS) {
          const value = row[field];
          if (typeof value !== "string" || !value) continue;
          checked += 1;
          if (!ISO_MS_UTC.test(value)) bad.push(`${name}.${field}=${value}`);
        }
      }
    }
  };
  walk(STATE);
  assert.deepEqual(bad.slice(0, 5), [], `时间戳格式不统一（应 ISO 毫秒 UTC）：${bad.slice(0, 5).join(", ")}`);
  assert.ok(checked > 0, "没有采到任何时间戳，说明 .state 读法坏了");
});

test("writeAtomic 写完不留临时文件，陈旧临时文件会被清掉", () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const file = path.join(TMP, "sample.json");
  writeAtomic(file, '{"ok":true}\n');
  assert.equal(fs.readFileSync(file, "utf8"), '{"ok":true}\n');
  const leftovers = fs.readdirSync(TMP).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], `写完还剩临时文件：${leftovers.join(", ")}`);

  // 造一个「上次进程被杀」留下的陈旧临时文件（mtime 改成 20 分钟前）。
  const stale = `${file}.999.${Date.now()}.tmp`;
  fs.writeFileSync(stale, "半截数据");
  const old = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  sweepStaleTemps(file);
  assert.equal(fs.existsSync(stale), false, "陈旧临时文件没被清掉");
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("宿主 cwd 前缀不再挤掉命令开头", () => {
  const prefix = '[cwd: resolvedFrom="C:\\Users\\X"; cwdSource="workingDirectory"] ';
  const stripped = stripHostCwdPrefix(`${prefix}git status --short`);
  assert.ok(stripped.startsWith("git status"), `前缀没剥干净：${stripped}`);
  assert.ok(!stripped.includes("cwdSource"), `前缀还在：${stripped}`);
  // 没有前缀时原样返回。
  assert.equal(stripHostCwdPrefix("git status"), "git status");
});
