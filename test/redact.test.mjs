#!/usr/bin/env node
/**
 * redact.test.mjs —— 第 33 轮：凭据不许躺在永久账本里。
 *
 * 为什么这是守卫而不是功能：账本是**永久文件**。
 *   闸门把失败命令的原文写进 gates.jsonl / pending.jsonl，
 *   证据账本把命令输出摘要写进 evidence-ledger.jsonl。
 *   第 33 轮实测：我在发布脚本里用 `https://x-access-token:<TOKEN>@github.com/...`
 *   注入凭据，于是 GitHub token **明文**落进了这三个文件（14 处）。
 *   `.state` 不进发布包（所以没上传 GitHub），但它在本机磁盘上一直躺着 ——
 *   一个能被读到的 token 就是仓库的完全控制权。
 *
 * 判据：**账本要记「发生了什么」，不是「用了哪个秘密」。**
 *   抹成 `https://x-access-token:***@github.com` 之后，
 *   「哪个仓库、哪一刻、用了 token 注入 URL」全都还在。
 *
 * 本文件同时守着另一半：**代码不许被误伤**。
 *   `const token = process.env.GITHUB_TOKEN` 这种片段在账本里很常见，
 *   抹掉它等于把证据变成不可读 —— 宁可漏抹一个秘密，也不能把证据毁成乱码。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { redact, redactValue, hasSecret } from "../lib/core/redact.js";
import { appendJsonl, writeAtomic } from "../lib/core/store.js";

const FAKE_TOKEN = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const FAKE_LOCAL = "k3Qm7Zp9Rt2Wx5Yb1Nc4Vd6Hf8Js0Lg";

test("GitHub token 明文：URL 注入形态、裸 token、PAT 三种都要抹", () => {
  const url = `https://x-access-token:${FAKE_TOKEN}@github.com/xiaobu573040026/dsh-autonomy.git`;
  const out = redact(url);
  assert.ok(!out.includes(FAKE_TOKEN), `token 还在：${out}`);
  assert.ok(out.includes("https://x-access-token:***@github.com/xiaobu573040026/dsh-autonomy.git"),
    `仓库路径不该被抹掉（那是证据）：${out}`);
  assert.ok(!redact(FAKE_TOKEN).includes(FAKE_TOKEN), "裸 token 没抹掉");
  assert.ok(!redact(`github_pat_${"A".repeat(30)}`).includes("A".repeat(30)), "github_pat 没抹掉");
});

test("本地控制台的访问令牌（?token=…）要抹", () => {
  const out = redact(`dsh web: http://127.0.0.1:3081/?token=${FAKE_LOCAL}`);
  assert.ok(!out.includes(FAKE_LOCAL), `本地令牌还在：${out}`);
  assert.ok(out.includes("http://127.0.0.1:3081/?token=***"), `端口与路径不该被抹：${out}`);
});

test("Authorization 头、私钥、key=value 三种形态都要抹", () => {
  assert.ok(!redact(`Authorization: Bearer ${FAKE_LOCAL}`).includes(FAKE_LOCAL), "Bearer 没抹掉");
  const key = redact("-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----");
  assert.ok(!key.includes("MIIEow"), "私钥内容没抹掉");
  const kv = redact(`password=${FAKE_LOCAL}`);
  assert.ok(!kv.includes(FAKE_LOCAL), `key=value 没抹掉：${kv}`);
});

test("代码不许被误伤：process.env / require(…) 里的 token 字样原样保留", () => {
  const samples = [
    'const token = process.env.GITHUB_TOKEN;',
    'const token = require("fs").readFileSync("../../tools/.secrets/token.json", "utf8");',
    'const TOKEN = JSON.parse(fs.readFileSync(path, "utf8")).token',
    "secret_len=43",
    "TOKEN=$(node -e \"console.log(x)\")",
  ];
  for (const sample of samples) {
    assert.equal(redact(sample), sample, `被误伤了：${sample}`);
  }
});

test("脱敏是幂等的：已经抹过的文本再抹一遍不能变样", () => {
  const once = redact(`https://x-access-token:${FAKE_TOKEN}@github.com/x.git password=${FAKE_LOCAL}`);
  assert.equal(redact(once), once, "第二次抹出了不同结果");
});

test("hasSecret 判得准：抹过的说不含、没抹的要说含（连着调不会漂）", () => {
  const dirty = `https://x-access-token:${FAKE_TOKEN}@github.com/x.git`;
  assert.equal(hasSecret(dirty), true, "没认出脏文本");
  assert.equal(hasSecret(redact(dirty)), false, "抹完还说脏");
  // 连续调用：带 g 标志的正则 test() 会推进 lastIndex —— 这里就是要防住那种漂移。
  assert.equal(hasSecret(dirty), true, "第二次判定漂了");
  assert.equal(hasSecret(dirty), true, "第三次判定漂了");
});

test("落盘层真的挡住了：appendJsonl 与 writeAtomic 写出去的文件里没有明文", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autonomy-redact-"));
  try {
    const jsonl = path.join(dir, "gate.jsonl");
    appendJsonl(jsonl, {
      tool: "ops_bash",
      command: `git push "https://x-access-token:${FAKE_TOKEN}@github.com/x/y.git" HEAD:main`,
      head: `dsh web: http://127.0.0.1:3081/?token=${FAKE_LOCAL}`,
      outcome: "ok",
    });
    const text = fs.readFileSync(jsonl, "utf8");
    assert.ok(!text.includes(FAKE_TOKEN), "appendJsonl 把 token 写出去了");
    assert.ok(!text.includes(FAKE_LOCAL), "appendJsonl 把本地令牌写出去了");
    assert.ok(text.includes("https://x-access-token:***@github.com/x/y.git"), "仓库路径被抹掉了");
    assert.doesNotThrow(() => JSON.parse(text.trim()), "脱敏后 JSON 坏了");

    const whole = path.join(dir, "anchors.jsonl");
    writeAtomic(whole, `${JSON.stringify({ body: `token=${FAKE_LOCAL}` })}\n`);
    const body = fs.readFileSync(whole, "utf8");
    assert.ok(!body.includes(FAKE_LOCAL), "writeAtomic 把凭据写出去了");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("redactValue 递归脱敏对象里的字符串，键名不动", () => {
  const value = redactValue({
    command: `push https://u:${FAKE_TOKEN}@github.com/a/b.git`,
    pins: ["exit code"],
    nested: { note: `?token=${FAKE_LOCAL}`, count: 3, flag: true },
    list: [`https://u:${FAKE_TOKEN}@github.com/a/b.git`],
  });
  assert.ok(!value.command.includes(FAKE_TOKEN), "command 没脱敏");
  assert.ok(!value.nested.note.includes(FAKE_LOCAL), "嵌套字符串没脱敏");
  assert.ok(!value.list[0].includes(FAKE_TOKEN), "数组里的字符串没脱敏");
  assert.deepEqual(value.pins, ["exit code"], "不该动的数组被动了");
  assert.equal(value.nested.count, 3, "数字不该动");
  assert.equal(value.nested.flag, true, "布尔不该动");
});

test("落盘只有一个出口：lib/ 里除 store.js 外不许直接写文件，CLI 导出必须脱敏", () => {
  const ROOT = path.resolve(import.meta.dirname, "..");
  // ① lib/ 下除 store.js 外不许有直接写文件的点。
  //    收口的意思是「所有落盘都从 store.js 出去」—— 只要有人绕过它，
  //    脱敏就等于没做：账本干净了，导出文件里照样躺着明文。
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) {
        if (path.basename(full) === "store.js") continue;
        const src = fs.readFileSync(full, "utf8");
        if (/fs\.(writeFileSync|appendFileSync|createWriteStream|writeSync)\(/.test(src)) {
          offenders.push(path.relative(ROOT, full));
        }
      }
    }
  };
  walk(path.join(ROOT, "lib"));
  assert.deepEqual(offenders, [], `这些文件绕过了 store.js 的落盘收口：${offenders.join(", ")}`);

  // ② CLI 的导出文件也要脱敏 —— 导出的内容来自锚点/账本，里面可能有明文。
  const cli = fs.readFileSync(path.join(ROOT, "bin", "autonomy.mjs"), "utf8");
  assert.ok(!/fs\.writeFileSync\(absolute, text, "utf8"\)/.test(cli), "CLI 导出没有脱敏（text）");
  assert.ok(!/fs\.writeFileSync\(absolute, out\.text, "utf8"\)/.test(cli), "CLI 导出没有脱敏（out.text）");
  assert.ok(cli.includes("redact(text)") && cli.includes("redact(out.text)"), "CLI 导出没走 redact");
});
